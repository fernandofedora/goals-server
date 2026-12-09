import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { Debt, DebtPayment } from '../models/index.js';
import { isIsoDate } from '../utils/savingsProgress.js';
import { debtProgress, paymentTotals } from '../utils/debtProgress.js';

const router = express.Router();
router.use(authMiddleware);

const DIRECTIONS = ['owed_to_me', 'i_owe'];
const STATUSES = ['active', 'archived'];
// DECIMAL(10,2) holds up to 99,999,999.99.
const MAX_AMOUNT = 99999999.99;
const EPS = 0.005;

const today = () => new Date().toISOString().slice(0, 10);

const INVALID = { message: 'Datos inválidos' };
const NOT_FOUND = { message: 'Deuda no encontrada' };
const PAYMENT_NOT_FOUND = { message: 'Abono no encontrado' };
const OVERPAID = { message: 'El abono supera el saldo pendiente' };
const BELOW_PAID = { message: 'El monto no puede ser menor que lo ya pagado' };

/** A money value rounded to cents, or null when it is not a valid amount. */
function parseMoney(value, { allowZero = false } = {}) {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n > MAX_AMOUNT) return null;
  if (allowZero ? n < 0 : n <= 0) return null;
  return Math.round(n * 100) / 100;
}

/** Optional short text: trimmed, '' → null, too long → error. */
function parseText(value, max) {
  if (value === undefined) return { value: undefined };
  if (value === null) return { value: null };
  if (typeof value !== 'string') return { error: true };
  const s = value.trim();
  if (s.length > max) return { error: true };
  return { value: s || null };
}

/**
 * Validates a debt body. On update, `current` supplies the values of the
 * fields that were not sent.
 */
function parseDebt(body, current = null) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 255) return null;

  const direction = body.direction ?? current?.direction;
  if (!DIRECTIONS.includes(direction)) return null;

  const principalAmount = parseMoney(body.principalAmount);
  if (principalAmount === null) return null;

  let initialPaid = Number(current?.initialPaid ?? 0);
  if (body.initialPaid !== undefined) {
    initialPaid =
      body.initialPaid === '' || body.initialPaid === null
        ? 0
        : parseMoney(body.initialPaid, { allowZero: true });
    if (initialPaid === null) return null;
  }
  if (initialPaid > principalAmount + EPS) return null;

  let startDate = current?.startDate ?? today();
  if (body.startDate !== undefined && body.startDate !== null && body.startDate !== '') {
    if (!isIsoDate(body.startDate)) return null;
    startDate = body.startDate;
  }

  let dueDate = current?.dueDate ?? null;
  if (body.dueDate !== undefined) {
    if (body.dueDate === null || body.dueDate === '') dueDate = null;
    else if (isIsoDate(body.dueDate)) dueDate = body.dueDate;
    else return null;
  }
  if (dueDate && dueDate < startDate) return null;

  const counterparty = parseText(body.counterpartyName, 255);
  const note = parseText(body.note, 500);
  if (counterparty.error || note.error) return null;

  const fields = { name, direction, principalAmount, initialPaid, startDate, dueDate };
  if (counterparty.value !== undefined) fields.counterpartyName = counterparty.value;
  if (note.value !== undefined) fields.note = note.value;

  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) return null;
    fields.status = body.status;
  }
  return fields;
}

function serializeDebt(debt, paymentsTotal) {
  const plain = debt.toJSON();
  delete plain.id;
  delete plain.UserId;
  return { ...plain, progress: debtProgress(plain, paymentsTotal) };
}

function serializePayment(payment) {
  const { id, amount, date, note, createdAt } = payment.toJSON();
  return { id, amount, date, note, createdAt };
}

const findOwnDebt = (req) =>
  Debt.findOne({ where: { publicId: req.params.publicId, UserId: req.userId } });

/** Payments recorded on a debt, optionally leaving one out (when editing it). */
async function paidByPayments(debtId, exceptPaymentId = null) {
  const totals = await paymentTotals([debtId]);
  let total = totals.get(debtId) || 0;
  if (exceptPaymentId) {
    const p = await DebtPayment.findByPk(exceptPaymentId);
    if (p) total -= Number(p.amount);
  }
  return total;
}

const remainingOf = (debt, paymentsTotal) =>
  Number(debt.principalAmount) - Number(debt.initialPaid || 0) - paymentsTotal;

// Listar deudas del usuario (opcional ?direction=owed_to_me|i_owe)
router.get('/', async (req, res) => {
  const where = { UserId: req.userId };
  if (req.query.direction !== undefined) {
    if (!DIRECTIONS.includes(req.query.direction))
      return res.status(400).json(INVALID);
    where.direction = req.query.direction;
  }
  const debts = await Debt.findAll({ where, order: [['updatedAt', 'DESC']] });
  const totals = await paymentTotals(debts.map((d) => d.id));
  res.json(debts.map((d) => serializeDebt(d, totals.get(d.id) || 0)));
});

// Crear deuda
router.post('/', async (req, res) => {
  const fields = parseDebt(req.body);
  if (!fields) return res.status(400).json(INVALID);
  const debt = await Debt.create({ ...fields, UserId: req.userId });
  res.status(201).json(serializeDebt(debt, 0));
});

// Detalle de deuda
router.get('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  res.json(serializeDebt(debt, await paidByPayments(debt.id)));
});

// Actualizar deuda
router.put('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const fields = parseDebt(req.body, debt);
  if (!fields) return res.status(400).json(INVALID);
  const payments = await paidByPayments(debt.id);
  if (fields.principalAmount + EPS < fields.initialPaid + payments)
    return res.status(400).json(BELOW_PAID);
  await debt.update(fields);
  res.json(serializeDebt(debt, payments));
});

// Eliminar deuda (sus abonos se borran en cascada)
router.delete('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  await DebtPayment.destroy({ where: { debtId: debt.id } });
  await debt.destroy();
  res.json({ success: true });
});

// Resumen: progreso + historial de abonos
router.get('/:publicId/summary', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const payments = await DebtPayment.findAll({
    where: { debtId: debt.id },
    order: [['date', 'DESC'], ['id', 'DESC']],
  });
  const total = payments.reduce((s, p) => s + Number(p.amount), 0);
  res.json({
    ...serializeDebt(debt, total).progress,
    initialPaid: debt.initialPaid,
    payments: payments.map(serializePayment),
  });
});

function parsePayment(body) {
  const amount = parseMoney(body.amount);
  if (amount === null || !isIsoDate(body.date)) return null;
  const note = parseText(body.note, 255);
  if (note.error) return null;
  return { amount, date: body.date, note: note.value ?? null };
}

// Registrar abono
router.post('/:publicId/payments', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const fields = parsePayment(req.body);
  if (!fields) return res.status(400).json(INVALID);
  if (fields.amount > remainingOf(debt, await paidByPayments(debt.id)) + EPS)
    return res.status(400).json(OVERPAID);
  const payment = await DebtPayment.create({
    ...fields,
    debtId: debt.id,
    UserId: req.userId,
  });
  res.status(201).json(serializePayment(payment));
});

const findOwnPayment = (req) =>
  DebtPayment.findOne({
    where: { id: req.params.id, UserId: req.userId },
    include: [{ model: Debt, where: { UserId: req.userId } }],
  });

// Actualizar abono
router.put('/payments/:id', async (req, res) => {
  const payment = await findOwnPayment(req);
  if (!payment) return res.status(404).json(PAYMENT_NOT_FOUND);
  const fields = parsePayment(req.body);
  if (!fields) return res.status(400).json(INVALID);
  const others = await paidByPayments(payment.debtId, payment.id);
  if (fields.amount > remainingOf(payment.Debt, others) + EPS)
    return res.status(400).json(OVERPAID);
  await payment.update(fields);
  res.json(serializePayment(payment));
});

// Eliminar abono
router.delete('/payments/:id', async (req, res) => {
  const payment = await findOwnPayment(req);
  if (!payment) return res.status(404).json(PAYMENT_NOT_FOUND);
  await payment.destroy();
  res.json({ success: true });
});

export default router;

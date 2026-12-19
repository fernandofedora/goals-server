import express from 'express';
import { Op, UniqueConstraintError } from 'sequelize';
import { authMiddleware } from '../middleware/auth.js';
import { Category, Debt, DebtPayment } from '../models/index.js';
import { isIsoDate } from '../utils/savingsProgress.js';
import { withChildIds } from '../utils/categoryTree.js';
import {
  autoTotal,
  autoTransactions,
  debtProgress,
  paymentTotals,
  paymentTypeOf,
} from '../utils/debtProgress.js';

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
const CATEGORY_FORBIDDEN = { message: 'Categoría no permitida' };
const CATEGORY_TYPE = {
  message: 'El tipo de la categoría no coincide con la deuda',
};
const CATEGORY_TAKEN = {
  message: 'Esa categoría ya está vinculada a otra deuda activa',
};

const withLinkedCategory = {
  include: [
    { model: Category, as: 'linkedCategory', attributes: ['id', 'name', 'type'] },
  ],
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Optional client-generated UUID that makes a create safe to retry: when the
 * response is lost (slow network, proxy timeout) the client sends the same
 * key again and gets back what the first request created.
 */
function parseRequestKey(value) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string' || !UUID_RE.test(value)) return { error: true };
  return { value: value.toLowerCase() };
}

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

  let linkedCategoryId = current?.linkedCategoryId ?? null;
  if (body.linkedCategoryId !== undefined) {
    if (body.linkedCategoryId === null || body.linkedCategoryId === '') {
      linkedCategoryId = null;
    } else {
      const id = Number(body.linkedCategoryId);
      if (!Number.isInteger(id) || id <= 0) return null;
      linkedCategoryId = id;
    }
  }

  const counterparty = parseText(body.counterpartyName, 255);
  const note = parseText(body.note, 500);
  if (counterparty.error || note.error) return null;

  const fields = {
    name,
    direction,
    principalAmount,
    initialPaid,
    startDate,
    dueDate,
    linkedCategoryId,
  };
  if (counterparty.value !== undefined) fields.counterpartyName = counterparty.value;
  if (note.value !== undefined) fields.note = note.value;

  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) return null;
    fields.status = body.status;
  }
  return fields;
}

/**
 * Checks the linked category of a debt about to be saved: it must be the
 * user's, of the type that pays the debt off, and not counted by another
 * active debt. A parent and its subcategory overlap, so either one blocks the
 * other. Returns [status, body] on failure, null when it is fine.
 */
async function checkLinkedCategory(fields, userId, { exceptDebtId, status }) {
  if (!fields.linkedCategoryId) return null;
  const category = await Category.findOne({
    where: { id: fields.linkedCategoryId, UserId: userId },
  });
  if (!category) return [403, CATEGORY_FORBIDDEN];
  if (category.type !== paymentTypeOf(fields.direction))
    return [400, CATEGORY_TYPE];
  if (status !== 'active') return null;

  const overlapping = new Set(await withChildIds(userId, category.id));
  if (category.parentId) overlapping.add(category.parentId);
  const where = {
    UserId: userId,
    status: 'active',
    linkedCategoryId: [...overlapping],
  };
  if (exceptDebtId) where.id = { [Op.ne]: exceptDebtId };
  if (await Debt.count({ where })) return [409, CATEGORY_TAKEN];
  return null;
}

function serializeDebt(debt, totals) {
  const plain = debt.toJSON();
  delete plain.id;
  delete plain.UserId;
  return { ...plain, progress: debtProgress(plain, totals) };
}

function serializePayment(payment) {
  const { id, amount, date, note, createdAt } = payment.toJSON();
  return { id, amount, date, note, createdAt };
}

const findOwnDebt = (req) =>
  Debt.findOne({
    where: { publicId: req.params.publicId, UserId: req.userId },
    ...withLinkedCategory,
  });

/** Manual payments recorded on a debt, optionally leaving one out (when editing it). */
async function manualTotal(debtId, exceptPaymentId = null) {
  const totals = await paymentTotals([debtId]);
  let total = totals.get(debtId) || 0;
  if (exceptPaymentId) {
    const p = await DebtPayment.findByPk(exceptPaymentId);
    if (p) total -= Number(p.amount);
  }
  return total;
}

async function totalsOf(debt) {
  return { manual: await manualTotal(debt.id), auto: await autoTotal(debt) };
}

const remainingOf = (debt, manual, auto) =>
  Number(debt.principalAmount) -
  Number(debt.initialPaid || 0) -
  manual -
  auto;

// Listar deudas del usuario (opcional ?direction=owed_to_me|i_owe)
router.get('/', async (req, res) => {
  const where = { UserId: req.userId };
  if (req.query.direction !== undefined) {
    if (!DIRECTIONS.includes(req.query.direction))
      return res.status(400).json(INVALID);
    where.direction = req.query.direction;
  }
  const debts = await Debt.findAll({
    where,
    ...withLinkedCategory,
    order: [['updatedAt', 'DESC']],
  });
  const manual = await paymentTotals(debts.map((d) => d.id));
  const auto = await Promise.all(debts.map((d) => autoTotal(d)));
  res.json(
    debts.map((d, i) =>
      serializeDebt(d, { manual: manual.get(d.id) || 0, auto: auto[i] }),
    ),
  );
});

// Crear deuda
/**
 * A retried create returns the debt the first attempt made (200). The check
 * runs before validation: the retry would otherwise trip over that same debt,
 * e.g. its linked category is now "taken".
 */
async function replayDebt(publicId, req, res) {
  const debt = await Debt.findOne({ where: { publicId }, ...withLinkedCategory });
  if (!debt) return false;
  if (debt.UserId !== req.userId) res.status(400).json(INVALID);
  else res.status(200).json(serializeDebt(debt, await totalsOf(debt)));
  return true;
}

router.post('/', async (req, res) => {
  const key = parseRequestKey(req.body.publicId);
  if (key.error) return res.status(400).json(INVALID);
  if (key.value && (await replayDebt(key.value, req, res))) return undefined;
  const fields = parseDebt(req.body);
  if (!fields) return res.status(400).json(INVALID);
  const problem = await checkLinkedCategory(fields, req.userId, {
    status: fields.status ?? 'active',
  });
  if (problem) return res.status(problem[0]).json(problem[1]);
  let created;
  try {
    created = await Debt.create({
      ...fields,
      ...(key.value && { publicId: key.value }),
      UserId: req.userId,
    });
  } catch (err) {
    // Two attempts with the same key raced; the other one won.
    if (key.value && err instanceof UniqueConstraintError)
      return replayDebt(key.value, req, res);
    throw err;
  }
  const debt = await Debt.findByPk(created.id, withLinkedCategory);
  res.status(201).json(serializeDebt(debt, await totalsOf(debt)));
});

// Detalle de deuda
router.get('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  res.json(serializeDebt(debt, await totalsOf(debt)));
});

// Actualizar deuda
router.put('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const fields = parseDebt(req.body, debt);
  if (!fields) return res.status(400).json(INVALID);
  const problem = await checkLinkedCategory(fields, req.userId, {
    exceptDebtId: debt.id,
    status: fields.status ?? debt.status,
  });
  if (problem) return res.status(problem[0]).json(problem[1]);
  // Linked transactions cannot be refused, so only what the user typed in
  // (amount already paid + manual payments) bounds the amount.
  const manual = await manualTotal(debt.id);
  if (fields.principalAmount + EPS < fields.initialPaid + manual)
    return res.status(400).json(BELOW_PAID);
  await debt.update(fields);
  await debt.reload(withLinkedCategory);
  res.json(serializeDebt(debt, { manual, auto: await autoTotal(debt) }));
});

// Eliminar deuda (sus abonos se borran en cascada)
router.delete('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  await DebtPayment.destroy({ where: { debtId: debt.id } });
  await debt.destroy();
  res.json({ success: true });
});

// Resumen: progreso + abonos manuales + transacciones de la categoría vinculada
router.get('/:publicId/summary', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const payments = await DebtPayment.findAll({
    where: { debtId: debt.id },
    order: [['date', 'DESC'], ['id', 'DESC']],
  });
  const autos = await autoTransactions(debt);
  const manual = payments.reduce((s, p) => s + Number(p.amount), 0);
  const auto = autos.reduce((s, t) => s + Number(t.amount), 0);
  res.json({
    ...serializeDebt(debt, { manual, auto }).progress,
    initialPaid: debt.initialPaid,
    payments: payments.map(serializePayment),
    autoTransactions: autos.map((t) => ({
      id: t.id,
      amount: t.amount,
      date: t.date,
      description: t.description,
      source: 'auto',
    })),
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
/**
 * A retried payment returns the one the first attempt recorded (200), before
 * the balance check: a payment that settled the debt would otherwise be
 * rejected as "too high" on retry.
 */
async function replayPayment(requestId, debt, req, res) {
  const payment = await DebtPayment.findOne({ where: { requestId } });
  if (!payment) return false;
  if (payment.UserId !== req.userId || payment.debtId !== debt.id)
    res.status(400).json(INVALID);
  else res.status(200).json(serializePayment(payment));
  return true;
}

router.post('/:publicId/payments', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const key = parseRequestKey(req.body.requestId);
  if (key.error) return res.status(400).json(INVALID);
  if (key.value && (await replayPayment(key.value, debt, req, res)))
    return undefined;
  const fields = parsePayment(req.body);
  if (!fields) return res.status(400).json(INVALID);
  const { manual, auto } = await totalsOf(debt);
  if (fields.amount > remainingOf(debt, manual, auto) + EPS)
    return res.status(400).json(OVERPAID);
  let payment;
  try {
    payment = await DebtPayment.create({
      ...fields,
      requestId: key.value,
      debtId: debt.id,
      UserId: req.userId,
    });
  } catch (err) {
    if (key.value && err instanceof UniqueConstraintError)
      return replayPayment(key.value, debt, req, res);
    throw err;
  }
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
  const others = await manualTotal(payment.debtId, payment.id);
  const auto = await autoTotal(payment.Debt);
  if (fields.amount > remainingOf(payment.Debt, others, auto) + EPS)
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

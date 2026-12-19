import express from 'express';
import { Op } from 'sequelize';
import { authMiddleware } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { Category, Debt, DebtPayment, User, UserBlock } from '../models/index.js';
import { isIsoDate } from '../utils/savingsProgress.js';
import { withChildIds } from '../utils/categoryTree.js';
import { isDuplicateKey, parseRequestKey } from '../utils/idempotency.js';
import {
  autoTotal,
  autoTransactions,
  debtProgress,
  paymentTotals,
  paymentTypeOf,
} from '../utils/debtProgress.js';
import { normalizeUserCode, shortName } from '../utils/userCode.js';
import {
  announceShare,
  effectiveShareStatus,
  notifyShare,
  shareExpiry,
  visibleToDebtorWhere,
} from '../services/debtShares.js';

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
// Sharing (#119)
const SHARE_OWED_ONLY = { message: 'Solo puedes compartir deudas que te deben' };
const SHARE_ACTIVE_ONLY = { message: 'Solo puedes compartir deudas activas' };
const SHARE_LINKED = {
  message: 'Una deuda compartida no puede tener una categoría vinculada',
};
const CODE_NOT_FOUND = { message: 'No encontramos a nadie con ese código' };
const SHARE_SELF = { message: 'No puedes compartir una deuda contigo mismo' };
// Same answer whether or not they blocked you: a block is never revealed.
const SHARE_REFUSED = { message: 'No se puede enviar la deuda a este usuario' };
const ALREADY_SHARED = { message: 'La deuda ya está compartida' };
const SHARE_DECLINED = { message: 'Esta persona ya rechazó la deuda' };
const NOT_SHARED = { message: 'La deuda no está compartida' };
const SHARE_GONE = { message: 'Esta deuda ya no está disponible' };
const OWNER_READ_ONLY = {
  message: 'Los abonos de una deuda aceptada los registra quien debe',
};
const SHARE_LOCKED = {
  message: 'No puedes cambiar el monto ni el tipo de una deuda aceptada',
};
const SHARED_DIRECTION = {
  message: 'Una deuda compartida tiene que ser de las que te deben',
};

const withLinkedCategory = {
  include: [
    { model: Category, as: 'linkedCategory', attributes: ['id', 'name', 'type'] },
    { model: User, as: 'counterpart', attributes: ['id', 'name'] },
  ],
};

// The debtor's side: the owner, for their name and the debt's currency.
const withOwner = {
  include: [{ model: User, attributes: ['id', 'name', 'currency'] }],
};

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

const SHARE_ACTIVE = ['pending', 'accepted'];

/** The owner's view: the debt plus who it is shared with, by short name. */
function serializeDebt(debt, totals) {
  const plain = debt.toJSON();
  const { counterpart } = plain;
  for (const key of ['id', 'UserId', 'counterpartUserId', 'counterpart', 'reminderSentAt'])
    delete plain[key];
  return {
    ...plain,
    shareStatus: effectiveShareStatus(debt),
    sharedWith: counterpart ? { name: shortName(counterpart.name) } : null,
    progress: debtProgress(plain, totals),
  };
}

/**
 * The debtor's view of a shared debt: it is "I owe" for them, and leaves out
 * the owner's note, label and linked category.
 */
function serializeForDebtor(debt, totals) {
  return {
    publicId: debt.publicId,
    name: debt.name,
    direction: 'i_owe',
    shared: true,
    principalAmount: debt.principalAmount,
    initialPaid: debt.initialPaid,
    startDate: debt.startDate,
    dueDate: debt.dueDate,
    status: debt.status,
    shareStatus: effectiveShareStatus(debt),
    sharedAt: debt.sharedAt,
    shareExpiresAt: debt.shareExpiresAt,
    respondedAt: debt.respondedAt,
    fromName: shortName(debt.User?.name),
    currency: debt.User?.currency || null,
    progress: debtProgress(debt, totals),
  };
}

function serializePayment(payment) {
  const { id, amount, date, note, createdAt } = payment.toJSON();
  return { id, amount, date, note, createdAt };
}

/** Each side of a shared debt sees only amount and date of the other's payments. */
const paymentFor = (userId) => (payment) =>
  payment.UserId === userId
    ? { ...serializePayment(payment), mine: true }
    : { amount: payment.amount, date: payment.date, mine: false };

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

/** A debt shared with the current user that they can still see. */
const findSharedDebt = (req) =>
  Debt.findOne({
    where: { publicId: req.params.publicId, ...visibleToDebtorWhere(req.userId) },
    ...withOwner,
  });

/**
 * The debt a payment goes to, for either side, or [status, body] when the
 * current user may not record payments on it: once accepted only the debtor
 * does, and the debtor only while it is pending (their first payment accepts
 * it) or accepted.
 */
async function findDebtForPayments(req) {
  const debt = await Debt.findOne({
    where: {
      publicId: req.params.publicId,
      [Op.or]: [{ UserId: req.userId }, { counterpartUserId: req.userId }],
    },
  });
  if (!debt) return { error: [404, NOT_FOUND] };
  const status = effectiveShareStatus(debt);
  if (debt.UserId === req.userId) {
    if (status === 'accepted') return { error: [403, OWNER_READ_ONLY] };
    return { debt, asDebtor: false };
  }
  if (!SHARE_ACTIVE.includes(status)) return { error: [404, NOT_FOUND] };
  return { debt, asDebtor: true, status };
}

/** Marks a pending share accepted (once, even if two requests race) and tells the owner. */
async function acceptShare(debt, debtorId) {
  const [changed] = await Debt.update(
    { shareStatus: 'accepted', respondedAt: new Date() },
    { where: { id: debt.id, shareStatus: 'pending' } },
  );
  if (!changed) return false;
  await debt.reload();
  const debtor = await User.findByPk(debtorId);
  await notifyShare(debt, debt.UserId, 'debt_accepted', debtor);
  return true;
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
    if (isDuplicateKey(err, key.value))
      return replayDebt(key.value, req, res);
    throw err;
  }
  const debt = await Debt.findByPk(created.id, withLinkedCategory);
  res.status(201).json(serializeDebt(debt, await totalsOf(debt)));
});

// ---- Sharing (#119) ------------------------------------------------------
// Declared before /:publicId so 'lookup' and 'shared' aren't read as ids.

const perUser = (prefix) => (req) => `${prefix}:${req.userId}`;
// Codes are short: cap guesses so nobody can walk through them.
const lookupLimit = rateLimit(perUser('debt-lookup'), {
  limit: 20,
  windowMs: 15 * 60 * 1000,
});
const shareLimit = rateLimit(perUser('debt-share'), {
  limit: 10,
  windowMs: 60 * 60 * 1000,
});

/**
 * The user behind a code, as the current user may send them a debt, or
 * [status, body] when they can't.
 */
async function resolveRecipient(code, userId) {
  const normalized = normalizeUserCode(code);
  if (!normalized) return { error: [400, INVALID] };
  const user = await User.findOne({ where: { userCode: normalized } });
  if (!user) return { error: [404, CODE_NOT_FOUND] };
  if (user.id === userId) return { error: [400, SHARE_SELF] };
  const blocked = await UserBlock.count({
    where: { blockerId: user.id, blockedId: userId },
  });
  if (blocked) return { error: [403, SHARE_REFUSED] };
  return { user };
}

// Who a code belongs to, to confirm before sending: { name: "María G." }
router.get('/lookup', lookupLimit, async (req, res) => {
  const found = await resolveRecipient(req.query.code, req.userId);
  if (found.error) return res.status(found.error[0]).json(found.error[1]);
  res.json({ name: shortName(found.user.name) });
});

// Debts other people shared with me: pending (not expired) and accepted.
router.get('/shared', async (req, res) => {
  const debts = await Debt.findAll({
    where: visibleToDebtorWhere(req.userId),
    ...withOwner,
    order: [['sharedAt', 'DESC']],
  });
  const manual = await paymentTotals(debts.map((d) => d.id));
  res.json(
    debts.map((d) =>
      // A shared debt has no linked category, so no automatic payments.
      serializeForDebtor(d, { manual: manual.get(d.id) || 0, auto: 0 }),
    ),
  );
});

router.get('/shared/:publicId/summary', async (req, res) => {
  const debt = await findSharedDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  res.json(await summaryOf(debt, req.userId, serializeForDebtor));
});

router.post('/shared/:publicId/accept', async (req, res) => {
  const debt = await findSharedDebt(req);
  if (!debt) return res.status(409).json(SHARE_GONE);
  // Accepting twice (a retry) is fine.
  if (debt.shareStatus === 'pending') await acceptShare(debt, req.userId);
  await debt.reload(withOwner);
  res.json(serializeForDebtor(debt, await totalsOf(debt)));
});

router.post('/shared/:publicId/decline', async (req, res) => {
  const debt = await findSharedDebt(req);
  if (!debt || debt.shareStatus !== 'pending')
    return res.status(409).json(SHARE_GONE);
  const [changed] = await Debt.update(
    { shareStatus: 'declined', respondedAt: new Date() },
    { where: { id: debt.id, shareStatus: 'pending' } },
  );
  if (!changed) return res.status(409).json(SHARE_GONE);
  const debtor = await User.findByPk(req.userId);
  await notifyShare(debt, debt.UserId, 'debt_declined', debtor);
  if (req.body?.block === true) {
    await UserBlock.findOrCreate({
      where: { blockerId: req.userId, blockedId: debt.UserId },
    });
  }
  res.json({ success: true });
});

// Send a debt I'm owed to the person who owes it, by their code.
router.post('/:publicId/share', shareLimit, async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  if (debt.direction !== 'owed_to_me')
    return res.status(400).json(SHARE_OWED_ONLY);
  if (debt.status !== 'active') return res.status(400).json(SHARE_ACTIVE_ONLY);
  if (debt.linkedCategoryId) return res.status(400).json(SHARE_LINKED);
  const status = effectiveShareStatus(debt);
  if (SHARE_ACTIVE.includes(status))
    return res.status(409).json(ALREADY_SHARED);
  const found = await resolveRecipient(req.body?.code, req.userId);
  if (found.error) return res.status(found.error[0]).json(found.error[1]);
  if (status === 'declined' && debt.counterpartUserId === found.user.id)
    return res.status(409).json(SHARE_DECLINED);

  const now = new Date();
  await debt.update({
    counterpartUserId: found.user.id,
    shareStatus: 'pending',
    sharedAt: now,
    shareExpiresAt: shareExpiry(now),
    respondedAt: null,
    reminderSentAt: null,
  });
  const owner = await User.findByPk(req.userId);
  await announceShare(debt, owner, found.user);
  await debt.reload(withLinkedCategory);
  res.json(serializeDebt(debt, await totalsOf(debt)));
});

// Owner: cancel a pending share, or revoke an accepted one (payments stay).
router.delete('/:publicId/share', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const status = effectiveShareStatus(debt);
  if (!SHARE_ACTIVE.includes(status)) return res.status(409).json(NOT_SHARED);
  const next = status === 'pending' ? 'cancelled' : 'revoked';
  const [changed] = await Debt.update(
    { shareStatus: next },
    { where: { id: debt.id, shareStatus: status } },
  );
  if (!changed) return res.status(409).json(NOT_SHARED);
  const owner = await User.findByPk(req.userId);
  await notifyShare(debt, debt.counterpartUserId, `debt_${next}`, owner);
  await debt.reload(withLinkedCategory);
  res.json(serializeDebt(debt, await totalsOf(debt)));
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
  const shareStatus = effectiveShareStatus(debt);
  const amountChanged =
    Math.abs(fields.principalAmount - Number(debt.principalAmount)) > EPS ||
    Math.abs(fields.initialPaid - Number(debt.initialPaid || 0)) > EPS;
  if (SHARE_ACTIVE.includes(shareStatus)) {
    if (fields.linkedCategoryId) return res.status(409).json(SHARE_LINKED);
    if (shareStatus === 'accepted' && (amountChanged || fields.direction !== debt.direction))
      return res.status(409).json(SHARE_LOCKED);
    if (fields.direction !== debt.direction)
      return res.status(409).json(SHARED_DIRECTION);
  }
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
  // A new amount on a pending share gives the debtor a fresh 15 days.
  const restartShare = shareStatus === 'pending' && amountChanged;
  if (restartShare) {
    const now = new Date();
    Object.assign(fields, {
      sharedAt: now,
      shareExpiresAt: shareExpiry(now),
      reminderSentAt: null,
    });
  }
  await debt.update(fields);
  if (restartShare) {
    const owner = await User.findByPk(req.userId);
    await notifyShare(debt, debt.counterpartUserId, 'debt_amount_changed', owner, {
      expiresAt: debt.shareExpiresAt,
    });
  }
  await debt.reload(withLinkedCategory);
  res.json(serializeDebt(debt, { manual, auto: await autoTotal(debt) }));
});

// Eliminar deuda (sus abonos se borran en cascada)
router.delete('/:publicId', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  const shareStatus = effectiveShareStatus(debt);
  if (SHARE_ACTIVE.includes(shareStatus)) {
    const owner = await User.findByPk(req.userId);
    const type = shareStatus === 'pending' ? 'debt_cancelled' : 'debt_revoked';
    await notifyShare(debt, debt.counterpartUserId, type, owner);
  }
  await DebtPayment.destroy({ where: { debtId: debt.id } });
  await debt.destroy();
  res.json({ success: true });
});

// Resumen: progreso + abonos manuales + transacciones de la categoría vinculada
async function summaryOf(debt, userId, serialize) {
  const payments = await DebtPayment.findAll({
    where: { debtId: debt.id },
    order: [['date', 'DESC'], ['id', 'DESC']],
  });
  // Linked transactions are the owner's own, never shown to the debtor.
  const autos = serialize === serializeDebt ? await autoTransactions(debt) : [];
  const manual = payments.reduce((s, p) => s + Number(p.amount), 0);
  const auto = autos.reduce((s, t) => s + Number(t.amount), 0);
  return {
    ...serialize(debt, { manual, auto }).progress,
    initialPaid: debt.initialPaid,
    payments: payments.map(paymentFor(userId)),
    autoTransactions: autos.map((t) => ({
      id: t.id,
      amount: t.amount,
      date: t.date,
      description: t.description,
      source: 'auto',
    })),
  };
}

router.get('/:publicId/summary', async (req, res) => {
  const debt = await findOwnDebt(req);
  if (!debt) return res.status(404).json(NOT_FOUND);
  res.json(await summaryOf(debt, req.userId, serializeDebt));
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
  const key = parseRequestKey(req.body.requestId);
  if (key.error) return res.status(400).json(INVALID);
  const found = await findDebtForPayments(req);
  if (found.error) return res.status(found.error[0]).json(found.error[1]);
  const { debt } = found;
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
    if (isDuplicateKey(err, key.value))
      return replayPayment(key.value, debt, req, res);
    throw err;
  }
  // The debtor's first payment on a pending share accepts it.
  if (found.asDebtor && found.status === 'pending')
    await acceptShare(debt, req.userId);
  res.status(201).json(serializePayment(payment));
});

/**
 * A payment the current user recorded and may still change: on their own debt
 * unless it was shared and accepted, or on a debt shared with them while it is
 * accepted. Returns { payment } or { error: [status, body] }.
 */
async function findOwnPayment(req) {
  const payment = await DebtPayment.findOne({
    where: { id: req.params.id, UserId: req.userId },
    include: [{ model: Debt }],
  });
  const debt = payment?.Debt;
  if (!debt) return { error: [404, PAYMENT_NOT_FOUND] };
  const status = effectiveShareStatus(debt);
  if (debt.UserId === req.userId)
    return status === 'accepted' ? { error: [403, OWNER_READ_ONLY] } : { payment };
  if (debt.counterpartUserId === req.userId && status === 'accepted')
    return { payment };
  return { error: [404, PAYMENT_NOT_FOUND] };
}

// Actualizar abono
router.put('/payments/:id', async (req, res) => {
  const { payment, error } = await findOwnPayment(req);
  if (error) return res.status(error[0]).json(error[1]);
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
  const { payment, error } = await findOwnPayment(req);
  if (error) return res.status(error[0]).json(error[1]);
  await payment.destroy();
  res.json({ success: true });
});

export default router;

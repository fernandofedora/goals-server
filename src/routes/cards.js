import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { col, fn } from 'sequelize';
import { Card, Transaction } from '../models/index.js';
import { cardStatuses } from '../services/cardStatus.js';
import { inUseError, isInUse, linkUsage } from '../utils/linkUsage.js';

const router = express.Router();
router.use(authMiddleware);

const monthKey = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

// Expenses per month for every card, plus the change against last month.
router.get('/history', async (req, res) => {
  const months = Math.min(
    Math.max(parseInt(req.query.months, 10) || 12, 1),
    36,
  );
  const cards = await Card.findAll({ where: { UserId: req.userId } });
  if (cards.length === 0) return res.json([]);

  const monthExpr = fn('DATE_FORMAT', col('date'), '%Y-%m');
  const rows = await Transaction.findAll({
    attributes: [
      'CardId',
      [monthExpr, 'month'],
      [fn('SUM', col('amount')), 'total'],
    ],
    where: {
      UserId: req.userId,
      CardId: cards.map((c) => c.id),
      type: 'expense',
    },
    group: ['CardId', monthExpr],
    raw: true,
  });

  const now = new Date();
  const keys = Array.from({ length: months + 1 }, (_, i) =>
    monthKey(new Date(now.getFullYear(), now.getMonth() - (months - i), 1)),
  );

  res.json(
    cards.map((card) => {
      const cents = new Map(
        rows
          .filter((r) => r.CardId === card.id)
          .map((r) => [r.month, Math.round(Number(r.total) * 100)]),
      );
      const at = (key) => cents.get(key) || 0;
      const current = at(keys[months]);
      return {
        cardId: card.id,
        spentThisMonth: current / 100,
        delta: (current - at(keys[months - 1])) / 100,
        history: keys
          .slice(1)
          .map((month) => ({ month, spent: at(month) / 100 })),
      };
    }),
  );
});

// Optional credit details. undefined = not sent (keep on update); '' or null clears.
function parseCredit(body) {
  const fields = {};
  if (body.creditLimit !== undefined) {
    if (body.creditLimit === null || body.creditLimit === '') fields.creditLimit = null;
    else {
      const limit = Number(body.creditLimit);
      if (!Number.isFinite(limit) || limit <= 0 || limit > 999999999.99) return { error: 'CARD_INVALID_LIMIT' };
      fields.creditLimit = Math.round(limit * 100) / 100;
    }
  }
  for (const key of ['statementDay', 'dueDay']) {
    if (body[key] === undefined) continue;
    if (body[key] === null || body[key] === '') fields[key] = null;
    else {
      const day = Number(body[key]);
      if (!Number.isInteger(day) || day < 1 || day > 31) return { error: 'CARD_INVALID_DAY' };
      fields[key] = day;
    }
  }
  return { fields };
}
const creditError = (res, code) =>
  res.status(400).json({ code, message: code === 'CARD_INVALID_DAY' ? 'Día no válido (1 a 31)' : 'Límite no válido' });

// Limit use, running cycle and the statement to pay, per card.
router.get('/status', async (req, res) => {
  try {
    res.json(await cardStatuses(req.userId));
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/', async (req, res) => {
  const items = await Card.findAll({
    where: { UserId: req.userId },
    attributes: { exclude: ['UserId'] },
  });
  res.json(items);
});

router.post('/', async (req, res) => {
  const { name, color, last4 } = req.body;
  const credit = parseCredit(req.body);
  if (credit.error) return creditError(res, credit.error);
  const item = await Card.create({ name, color, last4, ...credit.fields, UserId: req.userId });
  const plain = item.toJSON();
  delete plain.UserId;
  res.json(plain);
});

router.put('/:id', async (req, res) => {
  const item = await Card.findOne({
    where: { id: req.params.id, UserId: req.userId },
  });
  if (!item) return res.status(404).json({ message: 'Not found' });
  const { name, color, last4 } = req.body;
  const credit = parseCredit(req.body);
  if (credit.error) return creditError(res, credit.error);
  await item.update({ name, color, last4, ...credit.fields });
  const plain = item.toJSON();
  delete plain.UserId;
  res.json(plain);
});

// Hide/show a card in the Accounts module
router.patch('/:id/visibility', async (req, res) => {
  const { isHidden } = req.body;
  if (typeof isHidden !== 'boolean') return res.status(400).json({ message: 'isHidden must be boolean' });
  const item = await Card.findOne({ where: { id: req.params.id, UserId: req.userId } });
  if (!item) return res.status(404).json({ message: 'Not found' });
  await item.update({ isHidden });
  const plain = item.toJSON();
  delete plain.UserId;
  res.json(plain);
});

// What still points at the card, so the client can offer hiding instead.
router.get('/:id/usage', async (req, res) => {
  const item = await Card.findOne({
    where: { id: req.params.id, UserId: req.userId },
  });
  if (!item) return res.status(404).json({ message: 'Not found' });
  res.json(await linkUsage('CardId', item.id));
});

// Delete a card (only when nothing points at it)
router.delete('/:id', async (req, res) => {
  const item = await Card.findOne({
    where: { id: req.params.id, UserId: req.userId },
  });
  if (!item) return res.status(404).json({ message: 'Not found' });
  const usage = await linkUsage('CardId', item.id);
  if (isInUse(usage)) {
    return res.status(409).json(inUseError('CARD_IN_USE', 'card', usage));
  }
  await item.destroy();
  res.json({ success: true });
});

export default router;

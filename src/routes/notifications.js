import express from 'express';
import { Op } from 'sequelize';
import { authMiddleware } from '../middleware/auth.js';
import { Notification } from '../models/index.js';

// The bell: a user's in-app notifications (utils/notify.js creates them).
const router = express.Router();
router.use(authMiddleware);

const MAX_PAGE = 50;

const serialize = (n) => ({
  id: n.id,
  type: n.type,
  data: n.data,
  readAt: n.readAt,
  createdAt: n.createdAt,
});

const unreadCount = (userId) =>
  Notification.count({ where: { UserId: userId, readAt: null } });

// Newest first; ?before=<id> pages further back.
router.get('/', async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), MAX_PAGE);
  const where = { UserId: req.userId };
  const before = Number.parseInt(req.query.before, 10);
  if (Number.isInteger(before) && before > 0) where.id = { [Op.lt]: before };
  const items = await Notification.findAll({ where, order: [['id', 'DESC']], limit });
  res.json({ items: items.map(serialize), unreadCount: await unreadCount(req.userId) });
});

router.get('/unread-count', async (req, res) => {
  res.json({ unreadCount: await unreadCount(req.userId) });
});

router.post('/read-all', async (req, res) => {
  await Notification.update(
    { readAt: new Date() },
    { where: { UserId: req.userId, readAt: null } },
  );
  res.json({ unreadCount: 0 });
});

router.post('/:id/read', async (req, res) => {
  const n = await Notification.findOne({
    where: { id: req.params.id, UserId: req.userId },
  });
  if (!n) return res.status(404).json({ message: 'Not found' });
  if (!n.readAt) await n.update({ readAt: new Date() });
  res.json({ ...serialize(n), unreadCount: await unreadCount(req.userId) });
});

export default router;

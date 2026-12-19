import { Op } from 'sequelize';
import { Notification } from '../models/index.js';

// In-app notifications (the bell). Generic: `type` names the event and `data`
// carries what the client needs to render and link it, e.g. for debts
// { debtPublicId, debtName, amount, fromName }.

export const notify = (userId, type, data = {}, { transaction } = {}) =>
  Notification.create({ UserId: userId, type, data }, { transaction });

/** Read notifications older than this are deleted by the daily cleanup. */
export const READ_RETENTION_DAYS = 90;

export async function cleanupNotifications(now = new Date()) {
  const cutoff = new Date(now.getTime() - READ_RETENTION_DAYS * 86400000);
  return Notification.destroy({
    where: { readAt: { [Op.ne]: null, [Op.lt]: cutoff } },
  });
}

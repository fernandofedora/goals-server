import { Op } from 'sequelize';
import { Debt, User } from '../models/index.js';
import { autoTotal, paymentTotals } from '../utils/debtProgress.js';
import { notify } from '../utils/notify.js';
import { shortName } from '../utils/userCode.js';
import { sendDebtExpiring, sendDebtReceived } from '../utils/mail.js';

// Sharing a debt with the person who owes it (#119).
//
//   none ──share──▶ pending ──accept / first payment──▶ accepted ──owner──▶ revoked
//                     │  ├──debtor declines──▶ declined (not again to them)
//                     │  ├──owner cancels───▶ cancelled
//                     │  └──15 days, no answer──▶ expired (never accepted on its own)
//   expired, cancelled, revoked ──share──▶ pending again
//
// A pending share past shareExpiresAt is treated as expired everywhere, so the
// result is right even when the daily job hasn't stored it yet (or the host
// was asleep when it should have run).

export const SHARE_DAYS = 15;
/** The debtor gets one reminder this many days after it was sent. */
export const REMINDER_DAY = 12;
const DAY_MS = 86400000;

export function effectiveShareStatus(debt, now = new Date()) {
  if (
    debt.shareStatus === 'pending' &&
    debt.shareExpiresAt &&
    new Date(debt.shareExpiresAt) <= now
  )
    return 'expired';
  return debt.shareStatus || 'none';
}

/** Debts the debtor can see right now: accepted, or pending and not expired. */
export const visibleToDebtorWhere = (userId, now = new Date()) => ({
  counterpartUserId: userId,
  [Op.or]: [
    { shareStatus: 'accepted' },
    { shareStatus: 'pending', shareExpiresAt: { [Op.gt]: now } },
  ],
});

export const shareExpiry = (from = new Date()) =>
  new Date(from.getTime() + SHARE_DAYS * DAY_MS);

/** Whole days left before a pending share expires (0 on its last day). */
export const daysLeft = (expiresAt, now = new Date()) =>
  Math.max(0, Math.ceil((new Date(expiresAt) - now) / DAY_MS));

/** What is still owed on a debt: principal minus initialPaid and payments. */
export async function remainingOf(debt) {
  const manual = (await paymentTotals([debt.id])).get(debt.id) || 0;
  const auto = await autoTotal(debt);
  const left =
    Number(debt.principalAmount) - Number(debt.initialPaid || 0) - manual - auto;
  return Math.max(0, Math.round(left * 100) / 100);
}

const debtUrl = (debt) =>
  `${(process.env.FRONTEND_URL || '').replace(/\/+$/, '')}/plans/debts?debt=${debt.publicId}`;

/**
 * Notifies `toUserId` about `debt`. `from` is the other side of the share
 * (a User), shown by short name.
 */
export async function notifyShare(debt, toUserId, type, from, extra = {}, options = {}) {
  const owner = from.id === debt.UserId ? from : await User.findByPk(debt.UserId);
  return notify(
    toUserId,
    type,
    {
      debtPublicId: debt.publicId,
      debtName: debt.name,
      amount: await remainingOf(debt),
      currency: owner?.currency || null,
      fromName: shortName(from.name),
      ...extra,
    },
    options,
  );
}

/** Mail failures are only logged: the in-app notification is what counts. */
async function mailSafely(send, fields) {
  try {
    await send(fields);
  } catch (err) {
    console.error('Debt share email failed:', err.message);
  }
}

/** Tells the debtor a debt arrived (bell + email). */
export async function announceShare(debt, owner, debtor) {
  await notifyShare(debt, debtor.id, 'debt_received', owner, {
    expiresAt: debt.shareExpiresAt,
  });
  await mailSafely(sendDebtReceived, {
    user: debtor,
    fromName: shortName(owner.name),
    debtName: debt.name,
    amount: await remainingOf(debt),
    currency: owner.currency,
    expiresAt: debt.shareExpiresAt,
    url: debtUrl(debt),
  });
}

/**
 * Daily: send the day-12 reminder once, then store shares that ran out as
 * expired and tell their owners. Each row is claimed with a conditional
 * update, so two overlapping runs never notify twice.
 */
export async function processDebtShares(now = new Date()) {
  let reminded = 0;
  let expired = 0;

  const remindBefore = new Date(now.getTime() - REMINDER_DAY * DAY_MS);
  const toRemind = await Debt.findAll({
    where: {
      shareStatus: 'pending',
      reminderSentAt: null,
      sharedAt: { [Op.lte]: remindBefore },
      shareExpiresAt: { [Op.gt]: now },
    },
  });
  for (const debt of toRemind) {
    const [claimed] = await Debt.update(
      { reminderSentAt: now },
      { where: { id: debt.id, shareStatus: 'pending', reminderSentAt: null } },
    );
    if (!claimed) continue;
    const [owner, debtor] = await Promise.all([
      User.findByPk(debt.UserId),
      User.findByPk(debt.counterpartUserId),
    ]);
    if (!owner || !debtor) continue;
    const left = daysLeft(debt.shareExpiresAt, now);
    await notifyShare(debt, debtor.id, 'debt_expiring', owner, {
      daysLeft: left,
      expiresAt: debt.shareExpiresAt,
    });
    await mailSafely(sendDebtExpiring, {
      user: debtor,
      fromName: shortName(owner.name),
      debtName: debt.name,
      amount: await remainingOf(debt),
      currency: owner.currency,
      daysLeft: left,
      url: debtUrl(debt),
    });
    reminded += 1;
  }

  const toExpire = await Debt.findAll({
    where: { shareStatus: 'pending', shareExpiresAt: { [Op.lte]: now } },
  });
  for (const debt of toExpire) {
    const [claimed] = await Debt.update(
      { shareStatus: 'expired' },
      { where: { id: debt.id, shareStatus: 'pending' } },
    );
    if (!claimed) continue;
    const debtor = debt.counterpartUserId
      ? await User.findByPk(debt.counterpartUserId)
      : null;
    if (debtor) await notifyShare(debt, debt.UserId, 'debt_expired', debtor);
    expired += 1;
  }

  return { reminded, expired };
}

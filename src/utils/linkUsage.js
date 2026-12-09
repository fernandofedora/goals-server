import { ScheduledPayment, Transaction } from '../models/index.js';

// Deleting an account or card would leave its transactions and scheduled
// payments with paymentMethod 'account'/'card' but no id (the FKs are
// SET NULL), so DELETE refuses while anything still points at it.

/** How many transactions and scheduled payments point at an account/card. */
export async function linkUsage(field, id) {
  const where = { [field]: id };
  const [transactions, scheduledPayments] = await Promise.all([
    Transaction.count({ where }),
    ScheduledPayment.count({ where }),
  ]);
  return { transactions, scheduledPayments };
}

export const isInUse = (usage) =>
  usage.transactions > 0 || usage.scheduledPayments > 0;

/** 409 body for a DELETE that `isInUse` blocked. */
export const inUseError = (code, what, usage) => ({
  code,
  message: `This ${what} has transactions or scheduled payments. Hide it instead of deleting it.`,
  ...usage,
});

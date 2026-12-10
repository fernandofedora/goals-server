import { Op, fn, col } from 'sequelize';
import { DebtPayment, Transaction } from '../models/index.js';
import { goalStatus } from './savingsProgress.js';
import { withChildIds } from './categoryTree.js';

const round2 = (n) => Math.round(n * 100) / 100;
const isoDay = (date) => new Date(date).toISOString().slice(0, 10);

/** The transaction type that pays a debt off in each direction. */
export const paymentTypeOf = (direction) =>
  direction === 'i_owe' ? 'expense' : 'income';

/** Sum of recorded payments per debt id, in one query. */
export async function paymentTotals(debtIds) {
  if (!debtIds.length) return new Map();
  const rows = await DebtPayment.findAll({
    attributes: ['debtId', [fn('SUM', col('amount')), 'total']],
    where: { debtId: debtIds },
    group: ['debtId'],
    raw: true,
  });
  return new Map(rows.map((r) => [r.debtId, Number(r.total) || 0]));
}

/**
 * Transactions that count as payments of a debt: those of its linked category
 * and subcategories, of the type that pays it off, dated on or after its start.
 */
export async function autoTransactions(debt) {
  if (!debt.linkedCategoryId) return [];
  return Transaction.findAll({
    where: {
      UserId: debt.UserId,
      CategoryId: await withChildIds(debt.UserId, debt.linkedCategoryId),
      type: paymentTypeOf(debt.direction),
      date: { [Op.gte]: debt.startDate },
    },
    order: [['date', 'DESC'], ['id', 'DESC']],
  });
}

export async function autoTotal(debt) {
  if (!debt.linkedCategoryId) return 0;
  const total = await Transaction.sum('amount', {
    where: {
      UserId: debt.UserId,
      CategoryId: await withChildIds(debt.UserId, debt.linkedCategoryId),
      type: paymentTypeOf(debt.direction),
      date: { [Op.gte]: debt.startDate },
    },
  });
  return Number(total) || 0;
}

/**
 * Where a debt stands: repaid so far (initialPaid + manual payments + linked
 * transactions), what is left, and the on-track status against the due date.
 * Transactions cannot be refused, so they may pay more than is owed: the
 * excess is reported as `overpaid` and progress stops at 100%.
 */
export function debtProgress(debt, { manual = 0, auto = 0 } = {}, today = isoDay(new Date())) {
  const principal = Number(debt.principalAmount);
  const paid = round2(Number(debt.initialPaid || 0) + manual + auto);
  const remaining = round2(Math.max(0, principal - paid));
  const overpaid = round2(Math.max(0, paid - principal));
  const progressPercent =
    principal > 0 ? Math.min(100, (paid / principal) * 100) : 0;
  const goal = goalStatus({
    target: principal,
    saved: paid,
    startDate: debt.startDate,
    targetDate: debt.dueDate,
    today,
  });
  const paidOff = remaining <= 0;
  return {
    paid,
    remaining,
    overpaid,
    totalManual: round2(manual),
    totalAuto: round2(auto),
    progressPercent,
    paidOff,
    status: paidOff ? 'completed' : goal.status,
    suggestedMonthly: paidOff ? 0 : goal.suggestedMonthly,
    expected: goal.expected,
  };
}

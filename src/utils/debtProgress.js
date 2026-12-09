import { fn, col } from 'sequelize';
import { DebtPayment } from '../models/index.js';
import { goalStatus } from './savingsProgress.js';

const round2 = (n) => Math.round(n * 100) / 100;
const isoDay = (date) => new Date(date).toISOString().slice(0, 10);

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
 * Where a debt stands: repaid so far (initialPaid + payments), what is left,
 * and the on-track status against the due date. A debt is paid off when
 * nothing remains, whether or not it has a due date.
 */
export function debtProgress(debt, paymentsTotal, today = isoDay(new Date())) {
  const principal = Number(debt.principalAmount);
  const paid = round2(Number(debt.initialPaid || 0) + paymentsTotal);
  const remaining = round2(Math.max(0, principal - paid));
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
    progressPercent,
    paidOff,
    status: paidOff ? 'completed' : goal.status,
    suggestedMonthly: paidOff ? 0 : goal.suggestedMonthly,
    expected: goal.expected,
  };
}

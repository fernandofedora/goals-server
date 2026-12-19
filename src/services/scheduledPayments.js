import { Op } from 'sequelize';
import { sequelize } from '../config/db.js';
import { ScheduledPayment, Transaction } from '../models/index.js';
import { checkBudgetThresholds } from './budgetAlerts.js';

// Materializes due scheduled payments as transactions. Run daily by cron.js,
// at startup by index.js, and for a single payment by the scheduled-payments
// routes (pause/resume).

// Safety cap: never materialize more than this many occurrences for a single
// payment in one catch-up pass, to guard against an unbounded loop on bad data.
const CATCH_UP_SAFETY_CAP = 1000;

/** Format a Date to a local 'YYYY-MM-DD' string (matches DATEONLY storage). */
export function formatLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Advance a 'YYYY-MM-DD' date string by one period. Pure and timezone-safe:
 * parses with a 'T00:00:00' suffix to force local-time parsing, then formats
 * back to 'YYYY-MM-DD'. Month/quarter/year roll-overs snap to the last valid
 * day of the target month (e.g. Jan 31 +1mo -> Feb 28/29; Feb 29 +1yr -> Feb 28).
 * startDate restores the original day after a short month (Feb 28 -> Mar 31).
 * It never moves a payment earlier: edits can leave nextDueDate past that day.
 */
export function advanceDueDate(dateStr, period, startDate) {
  const d = new Date(dateStr + 'T00:00:00');
  const anchorDay = Math.max(
    d.getDate(),
    startDate ? Number(startDate.slice(8, 10)) : 0,
  );
  const addMonths = (n) => {
    d.setDate(1);
    d.setMonth(d.getMonth() + n);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(anchorDay, lastDay));
  };
  switch (period) {
    case 'daily':
      d.setDate(d.getDate() + 1);
      break;
    case 'weekly':
      d.setDate(d.getDate() + 7);
      break;
    case 'bi-weekly':
      d.setDate(d.getDate() + 14);
      break;
    case 'monthly':
      addMonths(1);
      break;
    case 'quarterly':
      addMonths(3);
      break;
    case 'yearly':
      addMonths(12);
      break;
  }
  return formatLocalDate(d);
}

/**
 * Where a paused payment continues when it is resumed (#77).
 * - Paused by an error: unchanged, so the normal catch-up records every missed
 *   occurrence (the user never asked to stop it).
 * - Paused by the user: occurrences from pausedAt up to yesterday are skipped;
 *   it continues from the next one on or after today. Pausing first records
 *   what was already due (see the PUT route), so nothing before pausedAt
 *   should be left; if something is, it stays pending and is recorded.
 * - Completed (end date / occurrences reached) or paused before pauseReason
 *   existed (null): treated as the user's pause, skipping straight to today.
 */
export function resumeDueDate(payment, todayStr) {
  const { nextDueDate, period, startDate, pauseReason, pausedAt } = payment;
  if (pauseReason === 'error') return nextDueDate;
  const skipFrom = pauseReason === 'user' && pausedAt ? pausedAt : null;
  let due = nextDueDate;
  for (let i = 0; due < todayStr && i < 100000; i += 1) {
    if (skipFrom && due < skipFrom) return due;
    due = advanceDueDate(due, period, startDate);
  }
  return due;
}

/**
 * Records every due occurrence of the active payments. With paymentId, only
 * that payment is processed (pause/resume from the API).
 */
export const processScheduledPayments = async ({ paymentId } = {}) => {
  if (!paymentId) console.log('Running scheduled payments check...');
  const todayStr = formatLocalDate(new Date());

  try {
    const scheduledPayments = await ScheduledPayment.findAll({
      where: {
        status: 'active',
        nextDueDate: { [Op.lte]: todayStr },
        ...(paymentId && { id: paymentId }),
      },
    });

    if (!paymentId)
      console.log(
        `Found ${scheduledPayments.length} scheduled payment(s) to process.`,
      );

    // The findAll above is only candidate selection (no lock). The authoritative
    // read happens per-payment *inside* the transaction under a row lock below,
    // so a stale nextDueDate captured here can never cause a double insert.
    for (const candidate of scheduledPayments) {
      let alertFor = null;
      try {
        // Catch-up: a payment may be overdue by many periods (server asleep on
        // shared hosting, or the previously missing catch-up loop). Materialize
        // one transaction per missed period until nextDueDate is in the future
        // or the payment ends. Wrapped in a single DB transaction so a mid-loop
        // failure rolls back entirely -- no partial writes, and idempotent on
        // the next run because nextDueDate only advances on commit.
        await sequelize.transaction(async (t) => {
          // Re-read the row under a row lock (SELECT ... FOR UPDATE). This is the
          // core duplicate guard: two concurrent runs -- multiple instances, or
          // the startup catch-up overlapping the midnight tick -- serialize here.
          // The second run blocks until the first commits, then sees the already
          // advanced nextDueDate and exits the loop without re-materializing.
          const payment = await ScheduledPayment.findByPk(candidate.id, {
            lock: t.LOCK.UPDATE,
            transaction: t,
          });

          // Already handled by a concurrent run, paused, or no longer due.
          if (
            !payment ||
            payment.status !== 'active' ||
            payment.nextDueDate > todayStr
          ) {
            return;
          }

          let dueStr = payment.nextDueDate;
          let occurrences = payment.occurrences;
          let status = payment.status;
          const endDateStr = payment.endDate;
          let materialized = 0;

          while (
            dueStr <= todayStr &&
            status === 'active' &&
            materialized < CATCH_UP_SAFETY_CAP
          ) {
            // Never materialize an occurrence past the payment's end date.
            if (endDateStr && dueStr > endDateStr) {
              status = 'paused';
              break;
            }

            try {
              await Transaction.create(
                {
                  UserId: payment.UserId,
                  type: payment.type,
                  amount: payment.amount,
                  CategoryId: payment.CategoryId,
                  CardId:
                    payment.paymentMethod === 'card' ? payment.CardId : null,
                  AccountId:
                    payment.paymentMethod === 'account'
                      ? payment.AccountId
                      : null,
                  date: dueStr,
                  description: `Scheduled: ${payment.name}`,
                  paymentMethod: payment.paymentMethod || 'cash',
                  ScheduledPaymentId: payment.id,
                },
                { transaction: t },
              );
              materialized += 1;
            } catch (createErr) {
              // Backstop against the unique (ScheduledPaymentId, date) index: a
              // transaction for this exact occurrence already exists. Skip the
              // insert but keep advancing so we don't loop on the same date.
              if (createErr.name === 'SequelizeUniqueConstraintError') {
                console.warn(
                  `Skipped duplicate occurrence for "${payment.name}" on ${dueStr}`,
                );
              } else {
                throw createErr;
              }
            }

            dueStr = advanceDueDate(dueStr, payment.period, payment.startDate);

            // Each materialized payment consumes one occurrence (when limited).
            if (occurrences != null) {
              occurrences -= 1;
              if (occurrences === 0) status = 'paused';
            }

            // Once the next occurrence falls past the end date, stop.
            if (endDateStr && dueStr > endDateStr) status = 'paused';
          }

          if (materialized > 0 && payment.type === 'expense') {
            alertFor = { userId: payment.UserId, categoryId: payment.CategoryId };
          }
          payment.nextDueDate = dueStr;
          payment.occurrences = occurrences;
          payment.status = status;
          if (status === 'paused') {
            payment.pauseReason = 'completed';
            payment.pausedAt = todayStr;
          }
          await payment.save({ transaction: t });

          console.log(
            `Processed payment: "${payment.name}" (${payment.period}) -> ` +
              `materialized ${materialized} transaction(s), next due: ${payment.nextDueDate}, status: ${payment.status}`,
          );
        });
        // After commit, so the new expenses count toward the month.
        if (alertFor) {
          await checkBudgetThresholds(alertFor.userId, alertFor.categoryId, todayStr, todayStr);
        }
      } catch (innerErr) {
        console.error(
          `Error processing individual payment ${candidate.id}:`,
          innerErr,
        );
        // Auto-pause failing payments to avoid an infinite loop of silent
        // failures. Reload first to discard any in-memory mutations from the
        // rolled-back transaction above, so we only persist the paused status.
        try {
          await candidate.reload();
          candidate.status = 'paused';
          candidate.pauseReason = 'error';
          candidate.pausedAt = todayStr;
          await candidate.save();
          console.log(`Auto-paused payment ${candidate.id} due to error.`);
        } catch (saveErr) {
          console.error(
            `Could not auto-pause payment ${candidate.id}:`,
            saveErr,
          );
        }
      }
    }
  } catch (err) {
    console.error('Error processing scheduled payments:', err);
  }
};

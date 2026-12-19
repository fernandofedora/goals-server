import express from 'express';
import { Op } from 'sequelize';
import { authMiddleware } from '../middleware/auth.js';
import {
  ScheduledPayment,
  Category,
  Card,
  Account,
  Transaction,
} from '../models/index.js';
import { paymentLinkError } from '../utils/paymentLink.js';
import {
  formatLocalDate,
  processScheduledPayments,
  resumeDueDate,
} from '../services/scheduledPayments.js';

const router = express.Router();
router.use(authMiddleware);

const END_BEFORE_START_MSG =
  'La fecha de fin no puede ser anterior a la fecha de inicio';

// '' or null means "no end date". DATEONLY values are 'YYYY-MM-DD' strings,
// so they compare correctly as strings.
const normalizeEndDate = (value) => (value ? value : null);
const endsBeforeStart = (startDate, endDate) =>
  Boolean(startDate && endDate && String(endDate) < String(startDate));

// Only the id the method uses is stored (see POST/PUT), so only that one is
// checked. Returns an error message or null.
async function paymentMethodError(userId, { paymentMethod, CardId, AccountId }) {
  const error = await paymentLinkError(userId, {
    paymentMethod,
    cardId: paymentMethod === 'card' ? CardId : null,
    accountId: paymentMethod === 'account' ? AccountId : null,
  });
  return error?.message ?? null;
}

// @route   POST api/scheduled-payments
// @desc    Create a scheduled payment
// @access  Private
router.post('/', async (req, res) => {
  const {
    name,
    type,
    amount,
    period,
    CardId,
    AccountId,
    paymentMethod,
    CategoryId,
    description,
    startDate,
    endDate,
    occurrences,
    specificDay,
  } = req.body;

  try {
    // Simple validation
    if (
      !name ||
      !type ||
      !amount ||
      !period ||
      !CategoryId ||
      !startDate ||
      !paymentMethod
    ) {
      return res.status(400).json({ msg: 'Please enter all required fields' });
    }
    if (endsBeforeStart(startDate, endDate)) {
      return res
        .status(400)
        .json({ msg: END_BEFORE_START_MSG, message: END_BEFORE_START_MSG });
    }
    const methodError = await paymentMethodError(req.userId, req.body);
    if (methodError) return res.status(400).json({ msg: methodError });

    const newScheduledPayment = await ScheduledPayment.create({
      UserId: req.userId,
      name,
      type,
      amount,
      period,
      CardId: paymentMethod === 'card' ? CardId : null,
      AccountId: paymentMethod === 'account' ? AccountId : null,
      paymentMethod,
      CategoryId,
      description,
      startDate,
      endDate: normalizeEndDate(endDate),
      occurrences,
      specificDay,
      nextDueDate: startDate,
    });

    res.json(newScheduledPayment);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   GET api/scheduled-payments
// @desc    Get all scheduled payments for a user
// @access  Private
router.get('/', async (req, res) => {
  try {
    const scheduledPayments = await ScheduledPayment.findAll({
      where: { UserId: req.userId },
      include: [Category, Card, Account],
    });
    res.json(scheduledPayments);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT api/scheduled-payments/:id
// @desc    Update a scheduled payment
// @access  Private
// Fields a client may change. Only the keys actually present in the body are
// written, so a partial body like `{ status }` (pause/resume from web and
// mobile) leaves everything else as it is.
const UPDATABLE_FIELDS = [
  'name',
  'type',
  'amount',
  'period',
  'CategoryId',
  'description',
  'startDate',
  'endDate',
  'occurrences',
  'specificDay',
  'status',
];

router.put('/:id', async (req, res) => {
  const { CardId, AccountId, paymentMethod, startDate } = req.body;

  try {
    let scheduledPayment = await ScheduledPayment.findByPk(req.params.id);

    if (!scheduledPayment)
      return res.status(404).json({ msg: 'Scheduled payment not found' });

    // Make sure user owns scheduled payment
    if (scheduledPayment.UserId !== req.userId) {
      return res.status(401).json({ msg: 'Not authorized' });
    }

    // Checked only when the method is sent: a partial body like `{ status }`
    // keeps the current method. Sending it empty or null is rejected, so an
    // edit can't leave the payment without a method.
    if (paymentMethod !== undefined) {
      const methodError = await paymentMethodError(req.userId, req.body);
      if (methodError) return res.status(400).json({ msg: methodError });
    }

    const todayStr = formatLocalDate(new Date());
    const wasActive = scheduledPayment.status === 'active';
    const pausing = wasActive && req.body.status === 'paused';
    const resuming = !wasActive && req.body.status === 'active';

    // Pausing stops what comes next, not what was already due: record those
    // occurrences first, so on resume everything from pausedAt on belongs to
    // the pause and can be skipped (#77).
    if (pausing) {
      await processScheduledPayments({ paymentId: scheduledPayment.id });
      await scheduledPayment.reload();
    }

    // Re-anchor nextDueDate ONLY when the user actually changes startDate, and
    // never move it backwards into the past: a past nextDueDate makes the cron
    // re-materialize every elapsed period, producing duplicate transactions.
    // Editing any other field leaves nextDueDate untouched (the cron owns it).
    // DATEONLY values are 'YYYY-MM-DD' strings, so lexicographic comparison works.
    let nextDueDate = scheduledPayment.nextDueDate;
    const startChanged = startDate && startDate !== scheduledPayment.startDate;
    if (startChanged) {
      nextDueDate = startDate > todayStr ? startDate : todayStr;
    }

    const changes = { nextDueDate };
    for (const field of UPDATABLE_FIELDS) {
      if (req.body[field] !== undefined) changes[field] = req.body[field];
    }
    if (changes.endDate !== undefined) {
      changes.endDate = normalizeEndDate(changes.endDate);
    }
    // Check against the dates the payment will end up with, so changing only
    // one of them can't leave the end before the start.
    const finalStart = changes.startDate ?? scheduledPayment.startDate;
    const finalEnd =
      changes.endDate !== undefined ? changes.endDate : scheduledPayment.endDate;
    if (
      (changes.startDate !== undefined || changes.endDate !== undefined) &&
      endsBeforeStart(finalStart, finalEnd)
    ) {
      return res
        .status(400)
        .json({ msg: END_BEFORE_START_MSG, message: END_BEFORE_START_MSG });
    }
    if (pausing) {
      changes.pauseReason = 'user';
      changes.pausedAt = todayStr;
    }
    if (resuming) {
      // A new start date already put nextDueDate on or after today.
      if (!startChanged) {
        changes.nextDueDate = resumeDueDate(
          {
            ...scheduledPayment.get({ plain: true }),
            period: changes.period ?? scheduledPayment.period,
          },
          todayStr,
        );
      }
      changes.pauseReason = null;
      changes.pausedAt = null;
    }
    // The payment method decides which link is kept, so CardId/AccountId are
    // only rewritten when the method itself is sent.
    if (paymentMethod !== undefined) {
      changes.paymentMethod = paymentMethod;
      changes.CardId = paymentMethod === 'card' ? CardId : null;
      changes.AccountId = paymentMethod === 'account' ? AccountId : null;
    }

    await scheduledPayment.update(changes);
    // Record an occurrence due today (or the catch-up after an error pause)
    // now rather than at the next cron run.
    if (resuming) {
      await processScheduledPayments({ paymentId: scheduledPayment.id });
      await scheduledPayment.reload();
    }

    res.json(scheduledPayment);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   DELETE api/scheduled-payments/:id
// @desc    Delete a scheduled payment
// @access  Private
router.delete('/:id', async (req, res) => {
  try {
    let scheduledPayment = await ScheduledPayment.findByPk(req.params.id);

    if (!scheduledPayment)
      return res.status(404).json({ msg: 'Scheduled payment not found' });

    // Make sure user owns scheduled payment
    if (scheduledPayment.UserId !== req.userId) {
      return res.status(401).json({ msg: 'Not authorized' });
    }

    await scheduledPayment.destroy();

    res.json({ msg: 'Scheduled payment removed' });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

export default router;

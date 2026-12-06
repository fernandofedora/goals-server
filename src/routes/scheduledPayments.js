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

const router = express.Router();
router.use(authMiddleware);

const END_BEFORE_START_MSG =
  'La fecha de fin no puede ser anterior a la fecha de inicio';

// '' or null means "no end date". DATEONLY values are 'YYYY-MM-DD' strings,
// so they compare correctly as strings.
const normalizeEndDate = (value) => (value ? value : null);
const endsBeforeStart = (startDate, endDate) =>
  Boolean(startDate && endDate && String(endDate) < String(startDate));

const PAYMENT_METHODS = ['cash', 'card', 'account'];

// A payment must say how it is paid: one of PAYMENT_METHODS, and for card or
// account, a card/account that belongs to this user (an id from another user
// would put the payments in their balance). Returns an error message or null.
async function paymentMethodError(userId, { paymentMethod, CardId, AccountId }) {
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    return 'Please select a payment method';
  }
  if (paymentMethod === 'card') {
    if (!CardId) return 'Credit card is required when payment method is card';
    const card = await Card.findOne({ where: { id: CardId, UserId: userId } });
    if (!card) return 'Credit card not found';
  }
  if (paymentMethod === 'account') {
    if (!AccountId) {
      return 'Bank account is required when payment method is account';
    }
    const account = await Account.findOne({
      where: { id: AccountId, UserId: userId },
    });
    if (!account) return 'Bank account not found';
  }
  return null;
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

    // Re-anchor nextDueDate ONLY when the user actually changes startDate, and
    // never move it backwards into the past: a past nextDueDate makes the cron
    // re-materialize every elapsed period, producing duplicate transactions.
    // Editing any other field leaves nextDueDate untouched (the cron owns it).
    // DATEONLY values are 'YYYY-MM-DD' strings, so lexicographic comparison works.
    let nextDueDate = scheduledPayment.nextDueDate;
    if (startDate && startDate !== scheduledPayment.startDate) {
      const now = new Date();
      const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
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
    // The payment method decides which link is kept, so CardId/AccountId are
    // only rewritten when the method itself is sent.
    if (paymentMethod !== undefined) {
      changes.paymentMethod = paymentMethod;
      changes.CardId = paymentMethod === 'card' ? CardId : null;
      changes.AccountId = paymentMethod === 'account' ? AccountId : null;
    }

    await scheduledPayment.update(changes);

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

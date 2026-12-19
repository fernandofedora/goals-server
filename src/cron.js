import cron from 'node-cron';
import { processScheduledPayments } from './services/scheduledPayments.js';
import { syncCatalog } from './services/marketData/index.js';
import { getRates } from './services/fx.js';
import { recordNetWorthSnapshots } from './services/netWorth.js';
import { sendMonthlySummaries } from './services/monthlySummary.js';
import { recordPortfolioSnapshots } from './services/portfolioHistory.js';
import { cleanupNotifications } from './utils/notify.js';

// Kept here for existing imports (index.js, tests); the logic lives in the service.
export {
  advanceDueDate,
  processScheduledPayments,
} from './services/scheduledPayments.js';

// Schedule the daily run at midnight for long-running instances. Registering
// the timer at import is safe -- the callback only hits the DB at midnight, by
// which point the connection is up. The startup catch-up run is orchestrated by
// index.js *after* connectDB() resolves (it used to run here on module import,
// before the DB was ready -- a race on cold/managed databases).
cron.schedule('0 0 * * *', processScheduledPayments);

// Investments module: refresh the symbol catalog and FX rates once a day. Each
// step is independent so one failing provider doesn't block the other.
export const refreshMarketData = async () => {
  if (process.env.FINNHUB_API_KEY) {
    try {
      await syncCatalog();
    } catch (err) {
      console.error('Market catalog sync failed:', err.message);
    }
  }
  try {
    await getRates({ force: true });
  } catch (err) {
    console.error('FX refresh failed:', err.message);
  }
};

cron.schedule('30 5 * * *', refreshMarketData);

// Net worth: late in the day, after markets close, so the value saved on the
// last day of a month is that month's close.
cron.schedule('50 23 * * *', async () => {
  try {
    const saved = await recordNetWorthSnapshots();
    console.log(`Net worth snapshots saved: ${saved}`);
  } catch (err) {
    console.error('Net worth snapshots failed:', err.message);
  }
  try {
    const saved = await recordPortfolioSnapshots();
    console.log(`Portfolio snapshots saved: ${saved}`);
  } catch (err) {
    console.error('Portfolio snapshots failed:', err.message);
  }
});

// Monthly summary: every morning, but it only sends on days 1-7 and once per
// user and month (see services/monthlySummary.js). index.js also runs it at
// startup, in case the host was asleep at 8:00. Opt-in per environment: a
// local copy of the database must never email real users.
export const runMonthlySummaries = async () => {
  if (process.env.MONTHLY_SUMMARY_ENABLED !== 'true') return;
  try {
    const sent = await sendMonthlySummaries();
    if (sent) console.log(`Monthly summaries sent: ${sent}`);
  } catch (err) {
    console.error('Monthly summaries failed:', err.message);
  }
};

cron.schedule('0 8 * * *', runMonthlySummaries);

// Read notifications older than 90 days (utils/notify.js).
cron.schedule('15 3 * * *', async () => {
  try {
    const removed = await cleanupNotifications();
    if (removed) console.log(`Old notifications removed: ${removed}`);
  } catch (err) {
    console.error('Notification cleanup failed:', err.message);
  }
});

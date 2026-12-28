import { DataTypes } from 'sequelize';
import { sequelize } from '../config/db.js';
import { uniqueUserCode } from '../utils/userCode.js';

export const User = sequelize.define('User', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  publicId: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    allowNull: false,
    unique: true,
  },
  name: { type: DataTypes.STRING, allowNull: false },
  email: { type: DataTypes.STRING, allowNull: false, unique: true },
  passwordHash: { type: DataTypes.STRING, allowNull: false },
  lastLoginAt: { type: DataTypes.DATE, allowNull: true },
  isSuperAdmin: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  isEmailVerified: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  verificationToken: { type: DataTypes.STRING, allowNull: true },
  resetPasswordToken: { type: DataTypes.STRING, allowNull: true },
  resetPasswordExpires: { type: DataTypes.DATE, allowNull: true },
  currency: {
    type: DataTypes.STRING(10),
    allowNull: false,
    defaultValue: 'USD',
  },
  language: {
    type: DataTypes.STRING(5),
    allowNull: false,
    defaultValue: 'en',
  },
  // Closed beta of the investments module: Finnhub's free plan is personal use
  // only, so access is granted per user by a super admin (who always has it).
  canAccessInvestments: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  // Email when a category reaches 80% / 100% of its monthly budget.
  budgetAlertsEnabled: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true,
  },
  // Email on the 1st with the previous month's summary.
  monthlySummaryEnabled: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true,
  },
  // 'YYYY-MM' of the last summary sent, so a restart never sends it twice.
  lastMonthlySummarySentFor: { type: DataTypes.STRING(7), allowNull: true },
  // Dashboard cards shown and their order (#126): JSON text of [{ id, visible }],
  // read through utils/dashboardLayout.js. TEXT, not JSON: MariaDB stores JSON
  // as LONGTEXT and the driver would hand it back unparsed. Null = default.
  dashboardLayout: { type: DataTypes.TEXT, allowNull: true },
  // Two-step sign-in (TOTP). The secret is encrypted (utils/twoFactor.js);
  // before the user confirms a first code it is stored with enabled = false.
  twoFactorEnabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  twoFactorSecret: { type: DataTypes.TEXT, allowNull: true },
  // JSON array of sha256 hashes of the unused recovery codes.
  twoFactorRecoveryCodes: { type: DataTypes.TEXT, allowNull: true },
  // Last accepted time step, so a code can't be used twice.
  twoFactorLastStep: { type: DataTypes.INTEGER, allowNull: true },
  // Short shareable code (XXXX-XXXX, utils/userCode.js) others use to send
  // this user a debt. Unique index uniq_user_code comes from a guard in
  // config/db.js, which also backfills existing users.
  userCode: { type: DataTypes.STRING(9), allowNull: true },
});

User.addHook('beforeCreate', async (user, options) => {
  if (!user.userCode)
    user.userCode = await uniqueUserCode(User, { transaction: options.transaction });
});

export const Category = sequelize.define('Category', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING, allowNull: false },
  color: { type: DataTypes.STRING, allowNull: false, defaultValue: '#3b82f6' },
  // 'transfer' moves money between own accounts: it changes balances but is
  // left out of income, expense, budgets and category charts.
  type: {
    type: DataTypes.ENUM('expense', 'income', 'transfer'),
    allowNull: false,
  },
  monthlyBudget: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true,
    defaultValue: null,
  },
  // Subcategories: one level deep, see routes/categories.js.
  parentId: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
});

export const Card = sequelize.define('Card', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING, allowNull: false },
  color: { type: DataTypes.STRING, allowNull: false, defaultValue: '#0ea5e9' },
  last4: { type: DataTypes.STRING, allowNull: false },
  // Hidden from the Accounts module (data and transactions are kept)
  isHidden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // Credit card details, all optional (see utils/cardCycle.js). With a limit
  // set, the card's balance counts as debt in the net worth.
  creditLimit: { type: DataTypes.DECIMAL(16, 2), allowNull: true, defaultValue: null },
  statementDay: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
  dueDay: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
});

export const Transaction = sequelize.define('Transaction', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  type: { type: DataTypes.ENUM('expense', 'income'), allowNull: false },
  description: { type: DataTypes.STRING, allowNull: false },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  date: { type: DataTypes.DATEONLY, allowNull: false },
  paymentMethod: {
    type: DataTypes.ENUM('cash', 'card', 'account'),
    allowNull: false,
  },
  AccountId: { type: DataTypes.INTEGER, allowNull: true },
  // Soft link to the ScheduledPayment that materialized this transaction (null
  // for manually-entered ones). A unique (ScheduledPaymentId, date) index makes
  // duplicate materialization of the same occurrence impossible. See cron.js.
  ScheduledPaymentId: { type: DataTypes.INTEGER, allowNull: true },
  // Set on rows created by a file import, so the whole batch can be undone.
  importBatchId: { type: DataTypes.STRING(36), allowNull: true },
  // Split transactions (see routes/transactions.js): the original becomes a
  // hidden container and its parts carry the categories and amounts.
  isSplitContainer: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  splitOfId: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
  // Idempotency key of a create (utils/idempotency.js); unique index from a
  // guard in config/db.js, not declared here.
  requestId: { type: DataTypes.UUID, allowNull: true },
}, {
  // Every query sees the parts, never the container, so totals count a split
  // purchase once. Code that needs the container calls Transaction.unscoped().
  defaultScope: { where: { isSplitContainer: false } },
});

export const Budget = sequelize.define('Budget', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  month: { type: DataTypes.INTEGER, allowNull: false },
  year: { type: DataTypes.INTEGER, allowNull: false },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
});

export const SavingsPlan = sequelize.define('SavingsPlan', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING, allowNull: false },
  targetAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  status: {
    type: DataTypes.ENUM('active', 'archived'),
    allowNull: false,
    defaultValue: 'active',
  },
  linkedCategoryId: { type: DataTypes.INTEGER, allowNull: true },
  // Optional deadline; drives the on-track/behind status in routes/savings.js.
  targetDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
  // Saved before the plan existed; counts toward progress.
  initialAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0,
  },
});

export const SavingsContribution = sequelize.define('SavingsContribution', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  date: { type: DataTypes.DATEONLY, allowNull: false },
  note: { type: DataTypes.STRING, allowNull: true },
  // Idempotency key of a create (utils/idempotency.js); unique index from a
  // guard in config/db.js, not declared here.
  requestId: { type: DataTypes.UUID, allowNull: true },
});

// Money lent (owed_to_me) or borrowed (i_owe). Kept apart from transactions,
// accounts and net worth: payments only count toward the debt's own progress.
export const Debt = sequelize.define('Debt', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  publicId: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    allowNull: false,
    unique: true,
  },
  name: { type: DataTypes.STRING, allowNull: false },
  direction: {
    type: DataTypes.ENUM('owed_to_me', 'i_owe'),
    allowNull: false,
  },
  counterpartyName: { type: DataTypes.STRING, allowNull: true },
  principalAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  // Already repaid before the debt was recorded; counts toward progress.
  initialPaid: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0,
  },
  startDate: { type: DataTypes.DATEONLY, allowNull: false },
  dueDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
  status: {
    type: DataTypes.ENUM('active', 'archived'),
    allowNull: false,
    defaultValue: 'active',
  },
  note: { type: DataTypes.STRING(500), allowNull: true },
  // Transactions in this category (and its subcategories) from startDate on
  // count as payments: expense for i_owe, income for owed_to_me.
  linkedCategoryId: { type: DataTypes.INTEGER, allowNull: true },
  // Sharing an owed_to_me debt with the person who owes it (#119). They see
  // it as "I owe" and, once accepted, record the payments. Lifecycle and
  // rules in routes/debts.js and services/debtShares.js. Columns come from
  // guards in config/db.js on existing databases; no FK, so deleting the
  // debtor only clears the link.
  counterpartUserId: { type: DataTypes.INTEGER, allowNull: true },
  shareStatus: {
    type: DataTypes.ENUM(
      'none',
      'pending',
      'accepted',
      'declined',
      'expired',
      'cancelled',
      'revoked',
    ),
    allowNull: false,
    defaultValue: 'none',
  },
  sharedAt: { type: DataTypes.DATE, allowNull: true },
  // A pending share nobody answered by then counts as expired, whether or not
  // the daily job has stored it yet.
  shareExpiresAt: { type: DataTypes.DATE, allowNull: true },
  respondedAt: { type: DataTypes.DATE, allowNull: true },
  reminderSentAt: { type: DataTypes.DATE, allowNull: true },
});

export const DebtPayment = sequelize.define('DebtPayment', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  date: { type: DataTypes.DATEONLY, allowNull: false },
  note: { type: DataTypes.STRING, allowNull: true },
  // Idempotency key of a create (utils/idempotency.js); unique index from a
  // guard in config/db.js, not declared here.
  requestId: { type: DataTypes.UUID, allowNull: true },
});

// One row per alert sent, so each threshold is emailed once per category and month.
export const BudgetAlertLog = sequelize.define(
  'BudgetAlertLog',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    UserId: { type: DataTypes.INTEGER, allowNull: false },
    CategoryId: { type: DataTypes.INTEGER, allowNull: false },
    year: { type: DataTypes.INTEGER, allowNull: false },
    month: { type: DataTypes.INTEGER, allowNull: false },
    threshold: { type: DataTypes.INTEGER, allowNull: false },
  },
  {
    indexes: [
      {
        unique: true,
        name: 'budget_alert_once',
        fields: ['UserId', 'CategoryId', 'year', 'month', 'threshold'],
      },
    ],
  },
);

// One row per user and month (date = last day of the month). The daily cron
// keeps the running month up to date, so a closed month keeps its market value.
export const NetWorthSnapshot = sequelize.define(
  'NetWorthSnapshot',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    UserId: { type: DataTypes.INTEGER, allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    accounts: { type: DataTypes.DECIMAL(16, 2), allowNull: false, defaultValue: 0 },
    investments: { type: DataTypes.DECIMAL(16, 2), allowNull: false, defaultValue: 0 },
    debts: { type: DataTypes.DECIMAL(16, 2), allowNull: false, defaultValue: 0 },
    total: { type: DataTypes.DECIMAL(16, 2), allowNull: false, defaultValue: 0 },
  },
  { indexes: [{ unique: true, name: 'net_worth_month', fields: ['UserId', 'date'] }] },
);

// "If the description contains UBER, use Transporte": the first active rule by
// priority that matches picks the category (see utils/categoryRules.js).
// Free labels that cut across categories ("viaje-2026", "boda"). A transaction
// can carry several; names are unique per user, ignoring case.
export const Tag = sequelize.define('Tag', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING(40), allowNull: false },
  color: { type: DataTypes.STRING(9), allowNull: false, defaultValue: '#64748b' },
});
export const TransactionTag = sequelize.define(
  'TransactionTag',
  {},
  { timestamps: false },
);

// Flexible budgets (see services/spendingBudgets.js): a name, an amount per
// weekly, monthly or quarterly period starting on any day, and the categories
// and tags whose spending counts. The catch-all one (one per user) takes the
// spending no other budget covers. Replaces Category.monthlyBudget.
export const SpendingBudget = sequelize.define('SpendingBudget', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING(60), allowNull: false },
  amount: { type: DataTypes.DECIMAL(16, 2), allowNull: false },
  periodType: {
    type: DataTypes.ENUM('weekly', 'monthly', 'quarterly'),
    allowNull: false,
    defaultValue: 'monthly',
  },
  // Day of the month (1–31) for monthly and quarterly, weekday (1 = Monday) for weekly.
  startDay: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  // Carry what was left (or overspent) into the next period.
  rollover: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  isCatchAll: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  migratedFromCategoryId: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
});
export const SpendingBudgetCategory = sequelize.define('SpendingBudgetCategory', {}, { timestamps: false });
export const SpendingBudgetTag = sequelize.define('SpendingBudgetTag', {}, { timestamps: false });
// One row per alert sent: each threshold once per budget and period.
export const SpendingBudgetAlert = sequelize.define(
  'SpendingBudgetAlert',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    UserId: { type: DataTypes.INTEGER, allowNull: false },
    SpendingBudgetId: { type: DataTypes.INTEGER, allowNull: false },
    periodStart: { type: DataTypes.DATEONLY, allowNull: false },
    threshold: { type: DataTypes.INTEGER, allowNull: false },
  },
  {
    indexes: [
      {
        unique: true,
        name: 'spending_budget_alert_once',
        fields: ['SpendingBudgetId', 'periodStart', 'threshold'],
      },
    ],
  },
);

export const CategoryRule = sequelize.define('CategoryRule', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING(80), allowNull: false },
  field: { type: DataTypes.ENUM('description', 'amount'), allowNull: false },
  operator: {
    type: DataTypes.ENUM('contains', 'notContains', 'equals', 'startsWith', 'gt', 'lt'),
    allowNull: false,
  },
  value: { type: DataTypes.STRING(100), allowNull: false },
  priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
});

export const Account = sequelize.define('Account', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING, allowNull: false },
  color: { type: DataTypes.STRING, allowNull: false, defaultValue: '#a3e635' },
  initialBalance: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0,
  },
  isExcludedFromTotals: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  // Hidden from the Accounts module (data and transactions are kept)
  isHidden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
});

export const ScheduledPayment = sequelize.define('ScheduledPayment', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  name: { type: DataTypes.STRING, allowNull: false },
  type: { type: DataTypes.ENUM('income', 'expense'), allowNull: false },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  period: {
    type: DataTypes.ENUM(
      'daily',
      'weekly',
      'bi-weekly',
      'monthly',
      'quarterly',
      'yearly',
    ),
    allowNull: false,
  },
  description: { type: DataTypes.STRING },
  startDate: { type: DataTypes.DATEONLY, allowNull: false },
  // NULL = no end date: the payment runs until it is paused or given one.
  endDate: { type: DataTypes.DATEONLY, allowNull: true },
  occurrences: { type: DataTypes.INTEGER },
  specificDay: { type: DataTypes.INTEGER },
  status: { type: DataTypes.ENUM('active', 'paused'), defaultValue: 'active' },
  // Who paused it, which decides what resuming does (#77): the user (missed
  // occurrences are skipped), an error (they are caught up) or the end of the
  // payment (treated as the user's). Null when active or paused before #77.
  pauseReason: {
    type: DataTypes.ENUM('user', 'error', 'completed'),
    allowNull: true,
  },
  pausedAt: { type: DataTypes.DATEONLY, allowNull: true },
  nextDueDate: { type: DataTypes.DATEONLY, allowNull: false },
  paymentMethod: {
    type: DataTypes.ENUM('card', 'cash', 'account'),
    allowNull: true,
  },
  AccountId: { type: DataTypes.INTEGER, allowNull: true },
});

// --- Investments module (experimental, independent from Transactions) ---

// A stock/ETF the user tracks. One row per user + provider symbol: the same
// ticker can exist on several exchanges (e.g. SAP), so providerSymbol + exchange
// identify the asset, never the bare ticker.
export const InvestmentHolding = sequelize.define(
  'InvestmentHolding',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    // Declared explicitly (not only via the association) so it exists when
    // sync() creates the unique index below.
    UserId: { type: DataTypes.INTEGER, allowNull: false },
    symbol: { type: DataTypes.STRING(20), allowNull: false },
    providerSymbol: { type: DataTypes.STRING(40), allowNull: false },
    exchange: { type: DataTypes.STRING(30), allowNull: true },
    name: { type: DataTypes.STRING, allowNull: false },
    assetType: {
      type: DataTypes.ENUM('stock', 'etf', 'other'),
      allowNull: false,
      defaultValue: 'other',
    },
    quoteCurrency: { type: DataTypes.STRING(10), allowNull: false },
    status: {
      type: DataTypes.ENUM('active', 'archived'),
      allowNull: false,
      defaultValue: 'active',
    },
  },
  {
    indexes: [
      {
        unique: true,
        fields: ['UserId', 'providerSymbol'],
        name: 'uniq_holding_user_symbol',
      },
    ],
  },
);

// One purchase (lot). Amounts are stored in the asset's quote currency and in
// the user's currency at the FX rate of the day it was recorded, so P/L in the
// user's currency includes both price and exchange-rate effects.
export const InvestmentPurchase = sequelize.define('InvestmentPurchase', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  // buy: shares in, amount paid. sell: shares out, amount received.
  // dividend: cash received, no shares (shares and price are 0).
  type: {
    type: DataTypes.ENUM('buy', 'sell', 'dividend'),
    allowNull: false,
    defaultValue: 'buy',
  },
  date: { type: DataTypes.DATEONLY, allowNull: false },
  shares: { type: DataTypes.DECIMAL(18, 8), allowNull: false },
  pricePerShare: { type: DataTypes.DECIMAL(18, 6), allowNull: false },
  amountQuote: { type: DataTypes.DECIMAL(16, 2), allowNull: false },
  userCurrency: { type: DataTypes.STRING(10), allowNull: false },
  // 1 unit of quote currency = fxRate units of userCurrency
  fxRate: { type: DataTypes.DECIMAL(18, 8), allowNull: false },
  amountUser: { type: DataTypes.DECIMAL(16, 2), allowNull: false },
  note: { type: DataTypes.STRING, allowNull: true },
});

// Symbol catalog for local search, synced once a day from the provider.
export const MarketSymbol = sequelize.define(
  'MarketSymbol',
  {
    providerSymbol: { type: DataTypes.STRING(40), primaryKey: true },
    provider: { type: DataTypes.STRING(20), allowNull: false },
    symbol: { type: DataTypes.STRING(20), allowNull: false },
    name: { type: DataTypes.STRING, allowNull: false },
    type: { type: DataTypes.STRING(30), allowNull: true },
    mic: { type: DataTypes.STRING(10), allowNull: true },
    currency: { type: DataTypes.STRING(10), allowNull: true },
    figi: { type: DataTypes.STRING(20), allowNull: true },
  },
  {
    indexes: [
      { fields: ['symbol'], name: 'idx_market_symbol_symbol' },
      { fields: ['name'], name: 'idx_market_symbol_name' },
    ],
  },
);

// Shared quote cache (all users), refreshed at most every QUOTE_TTL_SECONDS.
export const MarketQuote = sequelize.define('MarketQuote', {
  providerSymbol: { type: DataTypes.STRING(40), primaryKey: true },
  price: { type: DataTypes.DECIMAL(18, 6), allowNull: false },
  previousClose: { type: DataTypes.DECIMAL(18, 6), allowNull: true },
  change: { type: DataTypes.DECIMAL(18, 6), allowNull: true },
  changePercent: { type: DataTypes.DECIMAL(9, 4), allowNull: true },
  currency: { type: DataTypes.STRING(10), allowNull: true },
  // When the provider says the price is from (not when we fetched it)
  quotedAt: { type: DataTypes.DATE, allowNull: true },
  fetchedAt: { type: DataTypes.DATE, allowNull: false },
});

// FX rate cache, base USD: 1 USD = ratePerUsd units of currency.
export const FxRate = sequelize.define('FxRate', {
  currency: { type: DataTypes.STRING(10), primaryKey: true },
  ratePerUsd: { type: DataTypes.DECIMAL(18, 8), allowNull: false },
  sourceUpdatedAt: { type: DataTypes.DATE, allowNull: true },
  fetchedAt: { type: DataTypes.DATE, allowNull: false },
});

// Investments page totals once a day (value at market price and cost, in the
// user's currency at the time), for the evolution chart.
export const PortfolioSnapshot = sequelize.define(
  'PortfolioSnapshot',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    UserId: { type: DataTypes.INTEGER, allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    value: { type: DataTypes.DECIMAL(16, 2), allowNull: false },
    cost: { type: DataTypes.DECIMAL(16, 2), allowNull: false },
    currency: { type: DataTypes.STRING(10), allowNull: false },
  },
  { indexes: [{ unique: true, name: 'portfolio_day', fields: ['UserId', 'date'] }] },
);

// Daily FX history, base USD: what 1 USD was worth in `currency` on `date`.
// Filled by every refresh of FxRate and, for older dates, on demand.
export const FxRateDaily = sequelize.define(
  'FxRateDaily',
  {
    date: { type: DataTypes.DATEONLY, allowNull: false },
    currency: { type: DataTypes.STRING(10), allowNull: false },
    ratePerUsd: { type: DataTypes.DECIMAL(24, 10), allowNull: false },
  },
  {
    tableName: 'FxRateDaily',
    indexes: [{ unique: true, fields: ['date', 'currency'], name: 'uniq_fx_daily' }],
  },
);

// Associations
User.hasMany(Category);
Category.belongsTo(User);
User.hasMany(Card);
Card.belongsTo(User);
User.hasMany(Transaction);
Transaction.belongsTo(User);
Category.hasMany(Transaction);
User.hasMany(CategoryRule, { onDelete: 'CASCADE' });
CategoryRule.belongsTo(User);
Category.hasMany(CategoryRule, { onDelete: 'CASCADE' });
CategoryRule.belongsTo(Category);
Category.belongsTo(Category, { as: 'parent', foreignKey: 'parentId' });
Category.hasMany(Category, { as: 'children', foreignKey: 'parentId' });
Transaction.belongsTo(Category);
User.hasMany(Tag, { onDelete: 'CASCADE' });
Tag.belongsTo(User);
Transaction.belongsToMany(Tag, { through: TransactionTag, onDelete: 'CASCADE' });
User.hasMany(SpendingBudget, { onDelete: 'CASCADE' });
SpendingBudget.belongsTo(User);
SpendingBudget.belongsToMany(Category, { through: SpendingBudgetCategory, onDelete: 'CASCADE' });
Category.belongsToMany(SpendingBudget, { through: SpendingBudgetCategory, onDelete: 'CASCADE' });
SpendingBudget.belongsToMany(Tag, { through: SpendingBudgetTag, onDelete: 'CASCADE' });
Tag.belongsToMany(SpendingBudget, { through: SpendingBudgetTag, onDelete: 'CASCADE' });
Tag.belongsToMany(Transaction, { through: TransactionTag, onDelete: 'CASCADE' });
Card.hasMany(Transaction);
Transaction.belongsTo(Card);
User.hasMany(Budget);
Budget.belongsTo(User);

User.hasMany(SavingsPlan);
SavingsPlan.belongsTo(User);
SavingsPlan.belongsTo(Category, {
  as: 'linkedCategory',
  foreignKey: 'linkedCategoryId',
});
SavingsPlan.hasMany(SavingsContribution, { foreignKey: 'planId' });
SavingsContribution.belongsTo(SavingsPlan, { foreignKey: 'planId' });
User.hasMany(SavingsContribution);
SavingsContribution.belongsTo(User);

User.hasMany(Debt);
Debt.belongsTo(User);
Debt.belongsTo(Category, {
  as: 'linkedCategory',
  foreignKey: 'linkedCategoryId',
});
Debt.belongsTo(User, {
  as: 'counterpart',
  foreignKey: 'counterpartUserId',
  constraints: false,
});
Debt.hasMany(DebtPayment, { foreignKey: 'debtId', onDelete: 'CASCADE' });
DebtPayment.belongsTo(Debt, { foreignKey: 'debtId' });
User.hasMany(DebtPayment);
DebtPayment.belongsTo(User);

// In-app notifications (utils/notify.js), newest first per user.
export const Notification = sequelize.define(
  'Notification',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    type: { type: DataTypes.STRING(40), allowNull: false },
    data: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
    readAt: { type: DataTypes.DATE, allowNull: true },
  },
  { indexes: [{ name: 'idx_notifications_user_read', fields: ['UserId', 'readAt'] }] },
);
User.hasMany(Notification);
Notification.belongsTo(User);

// blockerId doesn't want to receive anything from blockedId (debt sharing).
export const UserBlock = sequelize.define(
  'UserBlock',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    blockerId: { type: DataTypes.INTEGER, allowNull: false },
    blockedId: { type: DataTypes.INTEGER, allowNull: false },
  },
  { indexes: [{ name: 'uniq_user_block', unique: true, fields: ['blockerId', 'blockedId'] }] },
);
UserBlock.belongsTo(User, { as: 'blocked', foreignKey: 'blockedId' });
UserBlock.belongsTo(User, { as: 'blocker', foreignKey: 'blockerId' });

User.hasMany(Account);
Account.belongsTo(User);
Account.hasMany(Transaction);
Transaction.belongsTo(Account);

User.hasMany(ScheduledPayment);
ScheduledPayment.belongsTo(User);
ScheduledPayment.belongsTo(Category);
Category.hasMany(ScheduledPayment);
ScheduledPayment.belongsTo(Card);
Card.hasMany(ScheduledPayment);
ScheduledPayment.belongsTo(Account);
Account.hasMany(ScheduledPayment);
// Soft link only (constraints:false): keep generated transactions intact and
// deletable even after their ScheduledPayment is removed.
ScheduledPayment.hasMany(Transaction, { constraints: false });
Transaction.belongsTo(ScheduledPayment, { constraints: false });

User.hasMany(InvestmentHolding);
InvestmentHolding.belongsTo(User);
InvestmentHolding.hasMany(InvestmentPurchase, { onDelete: 'CASCADE' });
InvestmentPurchase.belongsTo(InvestmentHolding);

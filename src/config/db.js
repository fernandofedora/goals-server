import dotenv from 'dotenv';
import { Sequelize, DataTypes } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';

dotenv.config();

export const sequelize = new Sequelize(
  process.env.MYSQLDATABASE || process.env.DB_DATABASE,
  process.env.MYSQLUSER || process.env.DB_USER,
  process.env.MYSQLPASSWORD || process.env.DB_PASSWORD,
  {
    host: process.env.MYSQLHOST || process.env.DB_HOST,
    port: process.env.MYSQLPORT || process.env.DB_PORT,
    dialect: 'mysql',
    logging: false,
  },
);

// Contributions left with planId = NULL by plan deletes before #121 can't be
// seen or removed from the app. Cheap and idempotent, so it runs on every boot.
export async function removeOrphanContributions() {
  const [result] = await sequelize.query(
    'DELETE FROM SavingsContributions WHERE planId IS NULL',
  );
  return result?.affectedRows ?? 0;
}

/**
 * Adds the nullable requestId column and its unique index when missing. The
 * index must not be declared on the model: sync() would build it on existing
 * tables before this adds the column, and boot would fail. Checked separately
 * so a fresh database (column from sync()) also gets the index, without an
 * ALTER on every boot.
 */
async function ensureRequestIdColumn(qi, table, indexName) {
  const desc = await qi.describeTable(table).catch(() => null);
  if (!desc) return;
  if (!desc.requestId) {
    await qi.addColumn(table, 'requestId', {
      type: DataTypes.UUID,
      allowNull: true,
      defaultValue: null,
    });
    console.log(`Migration: added ${table}.requestId column`);
  }
  const indexes = await qi.showIndex(table);
  if (!indexes.some((i) => i.name === indexName)) {
    await sequelize.query(
      `ALTER TABLE \`${table}\` ADD UNIQUE INDEX \`${indexName}\` (\`requestId\`)`,
    );
    console.log(`Migration: added unique index ${indexName}`);
  }
}

const DEBT_SHARE_STATUSES = [
  'none',
  'pending',
  'accepted',
  'declined',
  'expired',
  'cancelled',
  'revoked',
];

/** Debts.counterpartUserId, shareStatus and the share dates (#119), plus the index the debtor's lookups use. */
async function ensureDebtShareColumns(qi) {
  const desc = await qi.describeTable('Debts').catch(() => null);
  if (!desc) return;
  const columns = {
    counterpartUserId: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
    shareStatus: {
      type: DataTypes.ENUM(...DEBT_SHARE_STATUSES),
      allowNull: false,
      defaultValue: 'none',
    },
    sharedAt: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    shareExpiresAt: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    respondedAt: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    reminderSentAt: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
  };
  for (const [name, spec] of Object.entries(columns)) {
    if (desc[name]) continue;
    await qi.addColumn('Debts', name, spec);
    console.log(`Migration: added Debts.${name} column`);
  }
  const indexes = await qi.showIndex('Debts');
  if (!indexes.some((i) => i.name === 'idx_debts_counterpart')) {
    await sequelize.query(
      'ALTER TABLE `Debts` ADD INDEX `idx_debts_counterpart` (`counterpartUserId`, `shareStatus`)',
    );
    console.log('Migration: added index idx_debts_counterpart');
  }
}

/** Gives every user without a userCode one (#119). Returns how many. */
export async function backfillUserCodes() {
  const { generateUserCode } = await import('../utils/userCode.js');
  const [missing] = await sequelize.query('SELECT id FROM Users WHERE userCode IS NULL');
  if (!missing.length) return 0;
  const [rows] = await sequelize.query('SELECT userCode FROM Users WHERE userCode IS NOT NULL');
  const taken = new Set(rows.map((r) => r.userCode));
  for (const { id } of missing) {
    let code = generateUserCode();
    while (taken.has(code)) code = generateUserCode();
    taken.add(code);
    await sequelize.query('UPDATE Users SET userCode = ? WHERE id = ? AND userCode IS NULL', {
      replacements: [code, id],
    });
  }
  return missing.length;
}

export const connectDB = async () => {
  try {
    await sequelize.authenticate();
    await sequelize.sync();
    const qi = sequelize.getQueryInterface();

    const descTrans = await qi.describeTable('Transactions').catch(() => ({}));
    if (!descTrans.AccountId) {
      await qi.addColumn('Transactions', 'AccountId', {
        type: DataTypes.INTEGER,
        allowNull: true,
      });
    }

    // Link materialized transactions back to their ScheduledPayment so a unique
    // (ScheduledPaymentId, date) index can make duplicate materialization of the
    // same occurrence physically impossible (see cron.js).
    if (!descTrans.importBatchId) {
      await qi.addColumn('Transactions', 'importBatchId', {
        type: DataTypes.STRING(36),
        allowNull: true,
      });
      await qi.addIndex('Transactions', ['UserId', 'importBatchId'], {
        name: 'tx_import_batch',
      });
      console.log('Migration: added Transactions.importBatchId column');
    }
    if (!descTrans.isSplitContainer) {
      await qi.addColumn('Transactions', 'isSplitContainer', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Transactions.isSplitContainer column');
    }
    if (!descTrans.splitOfId) {
      await qi.addColumn('Transactions', 'splitOfId', {
        type: DataTypes.INTEGER,
        allowNull: true,
        defaultValue: null,
      });
      await qi.addIndex('Transactions', ['splitOfId'], { name: 'tx_split_of' });
      console.log('Migration: added Transactions.splitOfId column');
    }
    if (!descTrans.ScheduledPaymentId) {
      await qi.addColumn('Transactions', 'ScheduledPaymentId', {
        type: DataTypes.INTEGER,
        allowNull: true,
      });
      console.log('Migration: added Transactions.ScheduledPaymentId column');
    }
    // Existing rows have NULL ScheduledPaymentId and MySQL allows multiple NULLs
    // in a unique index, so creating it never fails on historical data; only
    // future scheduled inserts (which set a non-null id) are constrained.
    try {
      await sequelize.query(
        'ALTER TABLE `Transactions` ADD UNIQUE INDEX `uniq_scheduled_occurrence` (`ScheduledPaymentId`, `date`)',
      );
      console.log(
        'Migration: added unique index uniq_scheduled_occurrence on Transactions',
      );
    } catch (idxErr) {
      // Index already exists -> ignore. Anything else -> warn (non-fatal).
      if (
        !idxErr.message?.includes('Duplicate key name') &&
        idxErr.original?.code !== 'ER_DUP_KEYNAME'
      ) {
        console.warn(
          'Could not add uniq_scheduled_occurrence index:',
          idxErr.message,
        );
      }
    }

    // Expand Transactions.paymentMethod ENUM to include 'account'
    // We use a raw ALTER TABLE because Sequelize's changeColumn may not
    // always update an existing ENUM safely on MySQL.
    try {
      await sequelize.query(
        "ALTER TABLE `Transactions` MODIFY COLUMN `paymentMethod` ENUM('cash','card','account') NOT NULL",
      );
      console.log(
        'Transactions.paymentMethod ENUM expanded to include account',
      );
    } catch (enumErr) {
      // Already includes 'account' or another harmless error — safe to ignore
      if (
        !enumErr.message?.includes("can't change column") &&
        !enumErr.message?.includes('already')
      ) {
        console.warn(
          'Could not expand Transactions paymentMethod ENUM:',
          enumErr.message,
        );
      }
    }

    // Data migration: fix legacy rows that have an AccountId but were saved
    // as paymentMethod='cash' due to the old workaround.
    const [migrationResult] = await sequelize.query(
      "UPDATE `Transactions` SET `paymentMethod` = 'account' WHERE `AccountId` IS NOT NULL AND `paymentMethod` = 'cash'",
    );
    if (migrationResult.affectedRows > 0) {
      console.log(
        `Migration: updated ${migrationResult.affectedRows} transaction(s) from paymentMethod='cash' → 'account' (had AccountId)`,
      );
    }

    const descSched = await qi
      .describeTable('ScheduledPayments')
      .catch(() => ({}));
    if (!descSched.paymentMethod) {
      await qi.addColumn('ScheduledPayments', 'paymentMethod', {
        type: DataTypes.ENUM('card', 'cash', 'account'),
        allowNull: true,
      });
    }
    if (!descSched.AccountId) {
      await qi.addColumn('ScheduledPayments', 'AccountId', {
        type: DataTypes.INTEGER,
        allowNull: true,
      });
    }
    // endDate became optional (no end date = runs until paused). sync() does
    // not alter existing tables, so older databases still have NOT NULL.
    if (descSched.endDate && descSched.endDate.allowNull === false) {
      await sequelize.query(
        'ALTER TABLE `ScheduledPayments` MODIFY COLUMN `endDate` DATE NULL',
      );
      console.log('Migration: ScheduledPayments.endDate is now nullable');
    }

    // Add monthlyBudget to Categories if not present
    const descCats = await qi.describeTable('Categories').catch(() => ({}));
    if (!descCats.monthlyBudget) {
      await qi.addColumn('Categories', 'monthlyBudget', {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
        defaultValue: null,
      });
      console.log('Migration: added Categories.monthlyBudget column');
    }
    if (!descCats.parentId) {
      await qi.addColumn('Categories', 'parentId', {
        type: DataTypes.INTEGER,
        allowNull: true,
        defaultValue: null,
      });
      console.log('Migration: added Categories.parentId column');
    }
    // Expand Categories.type ENUM to include 'transfer'.
    if (descCats.type && !String(descCats.type.type).includes('transfer')) {
      await sequelize.query(
        "ALTER TABLE `Categories` MODIFY COLUMN `type` ENUM('expense','income','transfer') NOT NULL",
      );
      console.log('Migration: Categories.type ENUM expanded to include transfer');
    }
    const descPlans = await qi.describeTable('SavingsPlans').catch(() => ({}));
    if (!descPlans.targetDate) {
      await qi.addColumn('SavingsPlans', 'targetDate', {
        type: DataTypes.DATEONLY,
        allowNull: true,
        defaultValue: null,
      });
      console.log('Migration: added SavingsPlans.targetDate column');
    }
    if (!descPlans.initialAmount) {
      await qi.addColumn('SavingsPlans', 'initialAmount', {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0,
      });
      console.log('Migration: added SavingsPlans.initialAmount column');
    }
    const orphans = await removeOrphanContributions();
    if (orphans)
      console.log(`Migration: removed ${orphans} orphaned savings contribution(s)`);
    // Debts.linkedCategoryId (#120). The table already exists where phase 1
    // was deployed; a fresh database gets the column from sync().
    const descDebts = await qi.describeTable('Debts').catch(() => null);
    if (descDebts && !descDebts.linkedCategoryId) {
      await qi.addColumn('Debts', 'linkedCategoryId', {
        type: DataTypes.INTEGER,
        allowNull: true,
        defaultValue: null,
        references: { model: 'Categories', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL',
      });
      console.log('Migration: added Debts.linkedCategoryId column');
    }
    // Debt sharing columns (#119).
    await ensureDebtShareColumns(qi);
    // Users.userCode (#119): add, backfill everyone without one, then index.
    const descUsers = await qi.describeTable('Users').catch(() => null);
    if (descUsers && !descUsers.userCode) {
      await qi.addColumn('Users', 'userCode', {
        type: DataTypes.STRING(9),
        allowNull: true,
        defaultValue: null,
      });
      console.log('Migration: added Users.userCode column');
    }
    if (descUsers) {
      const filled = await backfillUserCodes();
      if (filled) console.log(`Migration: gave ${filled} user(s) a userCode`);
      const userIndexes = await qi.showIndex('Users');
      if (!userIndexes.some((i) => i.name === 'uniq_user_code')) {
        await sequelize.query(
          'ALTER TABLE `Users` ADD UNIQUE INDEX `uniq_user_code` (`userCode`)',
        );
        console.log('Migration: added unique index uniq_user_code');
      }
    }
    // ScheduledPayments.pauseReason / pausedAt (#77).
    const descScheduled = await qi
      .describeTable('ScheduledPayments')
      .catch(() => null);
    if (descScheduled && !descScheduled.pauseReason) {
      await qi.addColumn('ScheduledPayments', 'pauseReason', {
        type: DataTypes.ENUM('user', 'error', 'completed'),
        allowNull: true,
        defaultValue: null,
      });
      console.log('Migration: added ScheduledPayments.pauseReason column');
    }
    if (descScheduled && !descScheduled.pausedAt) {
      await qi.addColumn('ScheduledPayments', 'pausedAt', {
        type: DataTypes.DATEONLY,
        allowNull: true,
        defaultValue: null,
      });
      console.log('Migration: added ScheduledPayments.pausedAt column');
    }
    // requestId + unique index for idempotent creates (utils/idempotency.js).
    await ensureRequestIdColumn(qi, 'DebtPayments', 'uniq_debt_payment_request');
    await ensureRequestIdColumn(qi, 'Transactions', 'uniq_transaction_request');
    await ensureRequestIdColumn(
      qi,
      'SavingsContributions',
      'uniq_savings_contribution_request',
    );
    // Add isExcludedFromTotals to Accounts (cuentas "no integrar" / aisladas)
    const descAccts = await qi.describeTable('Accounts').catch(() => ({}));
    if (!descAccts.isExcludedFromTotals) {
      await qi.addColumn('Accounts', 'isExcludedFromTotals', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Accounts.isExcludedFromTotals column');
    }
    // Add isHidden to Accounts and Cards (ocultar en el módulo de Cuentas;
    // antes solo se guardaba en localStorage y reaparecía en otros dispositivos)
    if (!descAccts.isHidden) {
      await qi.addColumn('Accounts', 'isHidden', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Accounts.isHidden column');
    }
    const descCardCols = await qi.describeTable('Cards').catch(() => ({}));
    if (!descCardCols.isHidden) {
      await qi.addColumn('Cards', 'isHidden', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Cards.isHidden column');
    }
    const cardColumns = {
      creditLimit: { type: DataTypes.DECIMAL(16, 2), allowNull: true, defaultValue: null },
      statementDay: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
      dueDay: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
    };
    for (const [name, definition] of Object.entries(cardColumns)) {
      if (!descCardCols[name]) {
        await qi.addColumn('Cards', name, definition);
        console.log(`Migration: added Cards.${name} column`);
      }
    }

    const desc = await qi.describeTable('Users').catch(() => ({}));
    if (!desc.publicId) {
      await qi.addColumn('Users', 'publicId', {
        type: DataTypes.UUID,
        allowNull: true,
        unique: true,
      });
    }
    if (!desc.lastLoginAt) {
      await qi.addColumn('Users', 'lastLoginAt', {
        type: DataTypes.DATE,
        allowNull: true,
      });
    }
    if (!desc.isSuperAdmin) {
      await qi.addColumn('Users', 'isSuperAdmin', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Users.isSuperAdmin column');
    }
    if (!desc.isActive) {
      await qi.addColumn('Users', 'isActive', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      });
      console.log('Migration: added Users.isActive column');
    }
    if (!desc.dashboardLayout) {
      await qi.addColumn('Users', 'dashboardLayout', {
        type: DataTypes.TEXT,
        allowNull: true,
      });
      console.log('Migration: added Users.dashboardLayout column');
    }
    if (!desc.isEmailVerified) {
      await qi.addColumn('Users', 'isEmailVerified', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      // Marcar usuarios existentes como verificados para no bloquearlos
      await sequelize.query('UPDATE `Users` SET `isEmailVerified` = true');
      console.log(
        'Migration: added Users.isEmailVerified column and verified existing users',
      );
    }
    if (!desc.verificationToken) {
      await qi.addColumn('Users', 'verificationToken', {
        type: DataTypes.STRING,
        allowNull: true,
      });
    }
    if (!desc.resetPasswordToken) {
      await qi.addColumn('Users', 'resetPasswordToken', {
        type: DataTypes.STRING,
        allowNull: true,
      });
    }
    if (!desc.resetPasswordExpires) {
      await qi.addColumn('Users', 'resetPasswordExpires', {
        type: DataTypes.DATE,
        allowNull: true,
      });
    }
    if (!desc.currency) {
      await qi.addColumn('Users', 'currency', {
        type: DataTypes.STRING(10),
        allowNull: false,
        defaultValue: 'USD',
      });
      console.log('Migration: added Users.currency column');
    }
    if (!desc.language) {
      await qi.addColumn('Users', 'language', {
        type: DataTypes.STRING(5),
        allowNull: false,
        defaultValue: 'en',
      });
      console.log('Migration: added Users.language column');
    }
    if (!desc.canAccessInvestments) {
      await qi.addColumn('Users', 'canAccessInvestments', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Users.canAccessInvestments column');
    }
    if (!desc.budgetAlertsEnabled) {
      await qi.addColumn('Users', 'budgetAlertsEnabled', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      });
      console.log('Migration: added Users.budgetAlertsEnabled column');
    }
    if (!desc.monthlySummaryEnabled) {
      await qi.addColumn('Users', 'monthlySummaryEnabled', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      });
      console.log('Migration: added Users.monthlySummaryEnabled column');
    }
    if (!desc.twoFactorEnabled) {
      await qi.addColumn('Users', 'twoFactorEnabled', {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      console.log('Migration: added Users.twoFactor* columns');
    }
    for (const [name, type] of [
      ['twoFactorSecret', DataTypes.TEXT],
      ['twoFactorRecoveryCodes', DataTypes.TEXT],
      ['twoFactorLastStep', DataTypes.INTEGER],
    ]) {
      if (!desc[name]) await qi.addColumn('Users', name, { type, allowNull: true });
    }
    if (!desc.lastMonthlySummarySentFor) {
      await qi.addColumn('Users', 'lastMonthlySummarySentFor', {
        type: DataTypes.STRING(7),
        allowNull: true,
      });
    }
    // Investments: movements were all purchases before sells and dividends.
    const descInvMoves = await qi
      .describeTable('InvestmentPurchases')
      .catch(() => null);
    if (descInvMoves && !descInvMoves.type) {
      await qi.addColumn('InvestmentPurchases', 'type', {
        type: DataTypes.ENUM('buy', 'sell', 'dividend'),
        allowNull: false,
        defaultValue: 'buy',
      });
      console.log('Migration: added InvestmentPurchases.type column');
    }
    const descCards = await qi.describeTable('Cards').catch(() => ({}));
    const [rows] = await sequelize.query(
      'SELECT id FROM `Users` WHERE `publicId` IS NULL',
    );
    for (const r of rows) {
      await sequelize.query(
        'UPDATE `Users` SET `publicId` = :uuid WHERE `id` = :id',
        { replacements: { uuid: uuidv4(), id: r.id } },
      );
    }
    const updatedDesc = await qi.describeTable('Users').catch(() => ({}));
    if (updatedDesc.publicId && updatedDesc.publicId.allowNull) {
      await qi.changeColumn('Users', 'publicId', {
        type: DataTypes.UUID,
        allowNull: false,
        unique: true,
      });
    }
    console.log('Database connected and synced');
  } catch (err) {
    console.error('DB connection error', err);
  }
};

// NOTE: connectDB() is now invoked (awaited) from index.js so the
// scheduled-payments startup catch-up runs only once the DB is ready.

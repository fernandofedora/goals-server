import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth.js';
import categoryRoutes from './routes/categories.js';
import cardRoutes from './routes/cards.js';
import transactionRoutes from './routes/transactions.js';
import budgetRoutes from './routes/budgets.js';
import statsRoutes from './routes/stats.js';
import savingsRoutes from './routes/savings.js';
import debtsRoutes from './routes/debts.js';
import accountsRoutes from './routes/accounts.js';
import userRoutes from './routes/user.js';
import scheduledPaymentsRoutes from './routes/scheduledPayments.js';
import adminRoutes from './routes/admin.js';
import investmentsRoutes from './routes/investments.js';
import rulesRoutes from './routes/rules.js';
import importRoutes from './routes/import.js';
import tagsRoutes from './routes/tags.js';
import spendingBudgetsRoutes from './routes/spendingBudgets.js';
import notificationsRoutes from './routes/notifications.js';

// Separate from index.js so tests can mount the API without listening or booting the DB.
export const app = express();

// In production the app sits behind one reverse proxy (Hostinger/LiteSpeed).
// Without this, req.ip is the proxy's address and the per-IP rate limits would
// lump every user together. TRUST_PROXY overrides the hop count (0 = none).
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

// Downloads name their file in Content-Disposition; browsers hide it from
// another origin unless it is exposed.
app.use(cors({ exposedHeaders: ['Content-Disposition'] }));
app.use(express.json());

app.use('/api/auth', authRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/cards', cardRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/budgets', budgetRoutes);
app.use('/api/stats', statsRoutes);
app.use('/api/savings', savingsRoutes);
app.use('/api/debts', debtsRoutes);
app.use('/api/accounts', accountsRoutes);
app.use('/api/user', userRoutes);
app.use('/api/scheduled-payments', scheduledPaymentsRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/investments', investmentsRoutes);
app.use('/api/rules', rulesRoutes);
app.use('/api/import', importRoutes);
app.use('/api/tags', tagsRoutes);
app.use('/api/spending-budgets', spendingBudgetsRoutes);
app.use('/api/notifications', notificationsRoutes);

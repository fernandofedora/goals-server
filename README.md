# goals-server

The REST API behind [Goals](https://app.goalssis.org), a personal finance app: transactions, accounts and cards, budgets, savings plans, debts, scheduled payments, reports and a closed-beta investments module. The web client lives in [goals-client](https://github.com/fernandofedora/goals-client). User guides are at [fernandofedora.github.io/goal-document](https://fernandofedora.github.io/goal-document/).

## Contents

1. [Overview](#overview)
2. [Quick start](#quick-start)
3. [Configuration](#configuration)
4. [Architecture](#architecture)
5. [Database](#database)
6. [Background jobs](#background-jobs)
7. [API](#api)
8. [Testing](#testing)
9. [Deployment](#deployment)
10. [Security](#security)
11. [Troubleshooting](#troubleshooting)

Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Overview

| | |
|---|---|
| Runtime | Node.js, ES modules (`"type": "module"`) |
| HTTP | Express 5 |
| Database | MySQL 8 (or MariaDB) through Sequelize 6 and `mysql2` |
| Auth | JWT (`jsonwebtoken`), bcrypt password hashes, optional TOTP two-step sign-in |
| Jobs | `node-cron`, in the same process |
| Mail | `nodemailer` over SMTP |
| Files | `exceljs` (XLSX export and import template), `multer` (in-memory uploads) |
| Tests | Vitest + Supertest against a real local MySQL schema |

```mermaid
flowchart LR
  client["goals-client (SPA)"] -->|"HTTPS /api/*, Bearer JWT"| app
  subgraph server["goals-server (one Node process)"]
    app["src/app.js<br/>Express, CORS, JSON"] --> mw["middleware/<br/>auth, rateLimit"]
    mw --> routes["routes/*.js<br/>18 routers"]
    routes --> logic["services/ and utils/"]
    routes --> models["models/index.js<br/>Sequelize"]
    logic --> models
    cron["cron.js<br/>node-cron"] --> logic
  end
  models --> db[("MySQL")]
  logic --> smtp["SMTP server"]
  logic --> finnhub["Finnhub API<br/>(investments)"]
  logic --> fx["open.er-api.com<br/>(FX rates)"]
```

## Quick start

Requirements:

- **Node.js 22.12 or later** (24 LTS recommended). The server runs on Node 20, but the test runner (Vitest 5) needs 22.12+.
- **npm 10** or later.
- **MySQL 8** (or a compatible MariaDB) that you can create a database on.

```bash
git clone https://github.com/fernandofedora/goals-server.git
cd goals-server
npm ci

# 1. Create the database and the core tables (Users, Categories, Cards,
#    Transactions, Budgets). Every other table is created on the first boot.
mysql -u root -p < sql/create_pg-system.sql

# 2. Configure (see the next section)
cp .env.example .env
# edit .env: DB_*, SECRET_KEY, TWO_FACTOR_KEY at minimum

# 3. Run
npm run dev          # nodemon, http://localhost:4000
```

The SQL script creates a database named `pg-system`; set `DB_DATABASE=pg-system`, or change the name in both places.

To get a first super admin (needed for the admin screens and to grant investments access):

```bash
npm run create-admin -- you@example.com "Your Name"
```

It asks for a password in the terminal for a new user, or promotes an existing one.

### npm scripts

| Script | What it does |
|---|---|
| `npm run dev` | Starts `src/index.js` with nodemon (restarts on change) |
| `npm start` | Starts `src/index.js` with Node |
| `npm test` | Runs the Vitest suite (see [Testing](#testing)) |
| `npm run create-admin -- <email> "<name>"` | Creates a super admin or promotes an existing user |
| `npm run diagnose:scheduled [-- --json]` | Read-only report of scheduled payments that lost their account or card link |

## Configuration

Everything is read from environment variables; `dotenv` loads `goals-server/.env` (git-ignored). [.env.example](.env.example) lists them all.

Database variables accept two prefixes: the `MYSQL*` names many managed hosts inject, or `DB_*`. When both are set, `MYSQL*` wins.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `MYSQLHOST` / `DB_HOST` | yes | — | MySQL host |
| `MYSQLPORT` / `DB_PORT` | no | `3306` | MySQL port |
| `MYSQLDATABASE` / `DB_DATABASE` | yes | — | Database name (`pg-system` if you used the SQL script) |
| `MYSQLUSER` / `DB_USER` | yes | — | MySQL user |
| `MYSQLPASSWORD` / `DB_PASSWORD` | yes | — | MySQL password |
| `PORT` | no | `4000` | HTTP port |
| `SECRET_KEY` | **yes** | — | Signs every JWT. Use at least 32 random characters (`openssl rand -base64 48`). The server logs an error when it is missing and a warning when it is short. |
| `TWO_FACTOR_KEY` | for 2FA | — | Encrypts TOTP secrets (AES-256-GCM). At least 32 characters. Without it, turning on two-step sign-in answers `503`. Never change it once users have 2FA on: their secrets could no longer be read. |
| `EMAIL_HOST` | for mail | — | SMTP host |
| `EMAIL_PORT` | for mail | — | SMTP port (usually `587` or `465`) |
| `EMAIL_SECURE` | no | `false` | `true` for implicit TLS (port 465) |
| `EMAIL_USER` | for mail | — | SMTP user; also the `From` address ("Goals App") |
| `EMAIL_PASS` | for mail | — | SMTP password |
| `FRONTEND_URL` | for mail | — | Base URL of the web client, used for links in emails (verify, reset, unsubscribe, debts) |
| `MONTHLY_SUMMARY_ENABLED` | no | off | Only `true` sends the monthly summary email. Leave it off on any copy of real data. |
| `TRUST_PROXY` | no | `1` | Express `trust proxy` hop count, so `req.ip` (used by rate limits) is the client and not the proxy. `0` when nothing sits in front. |
| `FINNHUB_API_KEY` | for investments | — | Enables stock/ETF search and quotes. Without it the server starts, logs a warning, and investments search is off. |
| `MARKET_DATA_PROVIDER` | no | `finnhub` | Market data provider (only Finnhub exists) |
| `MARKET_ALLOWED_EXCHANGES` | no | `US` | Comma-separated exchanges synced into the local symbol catalog |
| `QUOTE_TTL_SECONDS` | no | `60` | How long a cached quote is fresh |
| `FX_TTL_HOURS` | no | `12` | How long cached FX rates are fresh |
| `TEST_DB_DATABASE` | no | `pg_system_test` | Test schema; must end in `_test` |
| `TEST_DB_HOST` | no | the DB host | Test DB host; must be local |

Without the `EMAIL_*` variables, registration still succeeds but the verification email fails and is only logged, so the account can't be verified. For local work you can point mail at a closed port (`EMAIL_HOST=127.0.0.1 EMAIL_PORT=9`) to be sure nothing is sent.

`BOOTSTRAP_SECRET` is no longer read: the bootstrap endpoint was removed. Use `npm run create-admin`.

## Architecture

```
src/
├── index.js        Entry point: listen, then DB init and catch-up jobs in the background
├── app.js          Express app and router mounting (imported by tests without listening)
├── cron.js         Daily jobs (node-cron)
├── config/db.js    Sequelize connection, sync() and the guarded migrations
├── middleware/     auth.js (JWT, super admin, investments access), rateLimit.js
├── models/index.js Every model and association
├── routes/         One file per router; handlers hold the request logic
├── services/       Larger pieces of logic shared by routes and jobs
└── utils/          Small helpers (money, dates, mail, templates, TOTP, rules…)
scripts/            create-super-admin.js, diagnose-scheduled-links.js
sql/                create_pg-system.sql (core tables)
tests/              Vitest suites and helpers
docs/               api.md, Postman collection
```

There are no controllers: each `routes/*.js` file validates input, checks ownership and answers. Logic used in more than one place (budgets, scheduled payments, imports, net worth, FX, market data, debt sharing, email jobs) lives in `services/`.

### Startup order

`src/index.js` calls `app.listen()` **first**, then runs in the background: `connectDB()` (authenticate, `sync()`, guarded migrations), a one-time category-budget migration, the scheduled-payments catch-up, the monthly-summary and debt-share jobs, and, with a Finnhub key, the symbol catalog. On Passenger-style hosting a listener that waits for the database gets the app marked as unavailable (503), so **never add a top-level `await connectDB()`** in `index.js`.

### Authentication and authorization

- `POST /api/auth/login` returns a JWT signed with `SECRET_KEY`, valid for **7 days**, with payload `{ id, isSuperAdmin }`. Clients send it as `Authorization: Bearer <token>`.
- With two-step sign-in on, login returns `{ twoFactorRequired: true, challengeToken }` instead. The challenge token lasts 5 minutes, carries a `purpose` claim, and is refused as a session; `POST /api/auth/2fa/verify` exchanges it plus a code (or a recovery code) for a session.
- `authMiddleware` answers **401 only** when the token is missing or invalid (bad signature, expired, or a purpose token). The web client logs out on any 401, so never use 401 for "not allowed".
- "Signed in but not allowed" is **403**. `superAdminMiddleware` (all of `/api/admin`) and `investmentsAccessMiddleware` (all of `/api/investments`) re-read the user from the database on every request instead of trusting the token claim, so a revoked role or grant takes effect at once.
- Every query is scoped by `UserId = req.userId`. Another user's record is reported as `404`, so ids can't be probed. The exception is `PUT` and `DELETE /api/scheduled-payments/:id`, which still answer `401 Not authorized` for someone else's payment (and so log the web client out).

### Rate limits

`middleware/rateLimit.js` is an in-memory, fixed-window limiter, **per process**: a restart clears it, and several processes each keep their own counters. Over the limit it answers `429` with `Retry-After`.

| Endpoint | Limits |
|---|---|
| `POST /auth/login` | 30 per IP and 10 per email, per 15 min |
| `POST /auth/2fa/verify` | 20 per IP per 15 min, 5 per challenge per 5 min |
| `POST /auth/register` | 10 per IP per hour |
| `POST /auth/reset-start` | 10 per IP and 3 per email, per 15 min |
| `POST /auth/reset-password` | 10 per IP per 15 min |
| `GET /auth/verify-email/:token` | 30 per IP per 15 min |
| `POST /user/unsubscribe` | 20 per IP per 15 min |
| Profile, password, 2FA setup, dashboard layout, user code | per user, small windows |
| Debt code lookup / share | 20 per 15 min / 10 per hour, per user |
| Import template / preview / commit | 30 / 30 / 10 per 5 min, per user |

## Database

### How the schema is built

There are **no migration files**. The schema comes from three places:

1. `sql/create_pg-system.sql` creates the database and the five original tables.
2. `sequelize.sync()` (without `alter`) creates any table that doesn't exist yet. It never changes an existing table.
3. `connectDB()` in `src/config/db.js` then runs **guarded migrations**: each one checks the current schema first (`describeTable`, `showIndex`) and only then changes it, so every boot is safe to repeat.

The guards cover:

- **Added columns** on older databases: `Users` (publicId, role and status flags, email verification and reset tokens, currency, language, notification switches, 2FA fields, userCode, dashboardLayout), `Transactions` (AccountId, ScheduledPaymentId, importBatchId, split fields), `Categories` (monthlyBudget, parentId), `Cards` (credit fields, isHidden), `Accounts` (isExcludedFromTotals, isHidden), `SavingsPlans`, `Debts` (linked category, sharing fields), `ScheduledPayments` (payment method, pause fields), `InvestmentPurchases.type`.
- **Widened ENUMs** with raw `ALTER TABLE … MODIFY` (for example `Transactions.paymentMethod` gained `account`, `Categories.type` gained `transfer`).
- **Unique indexes** added by hand and tolerant of `ER_DUP_KEYNAME`: `(ScheduledPaymentId, date)` on transactions, `requestId` on idempotent tables, `uniq_user_code` on users.
- **Backfills**: `publicId` UUIDs, `userCode` for every user, existing users marked as email-verified when the column first appeared, legacy account rows saved as `cash`.
- **Cleanup**: savings contributions orphaned by old plan deletes.

**When you add a column to a model, add a matching guard in `connectDB()`**, or existing databases will never get it. Declare unique indexes on new columns in the guard, not on the model: `sync()` would try to build them before the column exists.

### Entity relationships

Every table except the shared caches has a `UserId` foreign key to `Users`; those links are left out of the diagrams below to keep them readable. Money is `DECIMAL`; dates without time are `DATEONLY` strings (`YYYY-MM-DD`).

**Money movements**

```mermaid
erDiagram
  Users ||--o{ Transactions : owns
  Categories |o--o{ Categories : "parentId (one level)"
  Categories |o--o{ Transactions : categorizes
  Accounts |o--o{ Transactions : "paymentMethod = account"
  Cards |o--o{ Transactions : "paymentMethod = card"
  Transactions |o--o{ Transactions : "splitOfId (split parts)"
  Transactions ||--o{ TransactionTags : ""
  Tags ||--o{ TransactionTags : ""
  ScheduledPayments |o--o{ Transactions : "creates (soft link)"
  Categories |o--o{ ScheduledPayments : ""
  Accounts |o--o{ ScheduledPayments : ""
  Cards |o--o{ ScheduledPayments : ""

  Users {
    int id PK
    uuid publicId UK
    string email UK
    string userCode UK
    bool isSuperAdmin
    bool canAccessInvestments
    bool twoFactorEnabled
  }
  Transactions {
    int id PK
    enum type "expense | income"
    decimal amount
    date date
    enum paymentMethod "cash | card | account"
    bool isSplitContainer
    int splitOfId FK
    string importBatchId
    uuid requestId UK
  }
  Categories {
    int id PK
    enum type "expense | income | transfer"
    int parentId FK
  }
  Accounts {
    int id PK
    decimal initialBalance
    bool isExcludedFromTotals
    bool isHidden
  }
  Cards {
    int id PK
    string last4
    decimal creditLimit
    int statementDay
    int dueDay
  }
  ScheduledPayments {
    int id PK
    enum period
    date nextDueDate
    enum status "active | paused"
    enum pauseReason "user | error | completed"
  }
```

**Budgets and rules**

```mermaid
erDiagram
  SpendingBudgets ||--o{ SpendingBudgetCategories : ""
  Categories ||--o{ SpendingBudgetCategories : ""
  SpendingBudgets ||--o{ SpendingBudgetTags : ""
  Tags ||--o{ SpendingBudgetTags : ""
  SpendingBudgets ||--o{ SpendingBudgetAlerts : "80% / 100% sent"
  Categories ||--o{ CategoryRules : "rule picks"
  Categories ||--o{ BudgetAlertLogs : "legacy"

  SpendingBudgets {
    int id PK
    decimal amount
    enum periodType "weekly | monthly | quarterly"
    int startDay
    bool rollover
    bool isCatchAll
  }
  CategoryRules {
    int id PK
    enum field "description | amount"
    enum operator
    string value
    int priority
  }
  Budgets {
    int id PK
    int month
    int year
    decimal amount
  }
```

**Plans, investments and everything else**

```mermaid
erDiagram
  SavingsPlans ||--o{ SavingsContributions : planId
  Categories |o--o{ SavingsPlans : linkedCategoryId
  Debts ||--o{ DebtPayments : debtId
  Categories |o--o{ Debts : linkedCategoryId
  Users |o--o{ Debts : "counterpartUserId (shared with)"
  InvestmentHoldings ||--o{ InvestmentPurchases : "buy / sell / dividend"
  Users ||--o{ UserBlocks : "blockerId / blockedId"
  Users ||--o{ Notifications : receives
  Users ||--o{ NetWorthSnapshots : "one per month"
  Users ||--o{ PortfolioSnapshots : "one per day"

  Debts {
    int id PK
    uuid publicId UK
    enum direction "owed_to_me | i_owe"
    decimal principalAmount
    enum shareStatus
  }
  InvestmentHoldings {
    int id PK
    string providerSymbol
    string quoteCurrency
  }
  InvestmentPurchases {
    int id PK
    enum type "buy | sell | dividend"
    decimal shares
    decimal amountQuote
    decimal fxRate
    decimal amountUser
  }
  MarketSymbols {
    string providerSymbol PK
  }
  MarketQuotes {
    string providerSymbol PK
  }
  FxRates {
    string currency PK
  }
  FxRateDaily {
    date date
    string currency
  }
```

`MarketSymbols`, `MarketQuotes`, `FxRates` and `FxRateDaily` are shared caches with no owner.

Things worth knowing before you touch the data:

- **Split transactions.** Splitting turns the original into a hidden container (`isSplitContainer = true`) and creates 2–20 parts with `splitOfId` pointing at it. `Transaction`'s **default scope hides containers**, so totals count a purchase once; code that needs the container must call `Transaction.unscoped()`.
- **Transfers** use a category of type `transfer`. They move balances but are left out of income, expenses, budgets and charts.
- **Isolated accounts** (`isExcludedFromTotals`) are left out of the dashboard, budgets, stats, export and net worth, but still listed in their own history.
- **Idempotent creates.** Transactions, savings contributions and debt payments accept an optional client UUID `requestId` (debts use their `publicId`). A retried create returns the row the first attempt saved. The unique index lives in the guards.
- **Scheduled payments** keep a soft link (`constraints: false`) to the transactions they create, so deleting a payment keeps its transactions.
- `Budgets` (one amount per month/year) is the older overall monthly budget, still used by the client. `SpendingBudgets` are the flexible budgets; `Categories.monthlyBudget` and `BudgetAlertLogs` are legacy and were migrated to them at startup.

## Background jobs

`src/cron.js` registers the jobs with `node-cron` in the same process, using the **server's local time zone**. Shared hosts can put an idle app to sleep and miss a tick, so the jobs that matter also run once at startup, after `connectDB()`.

| Schedule | Job | Also at startup | Notes |
|---|---|---|---|
| `0 0 * * *` | Scheduled payments: create a `Transaction` for every due occurrence, then advance `nextDueDate` | yes | Calendar-aware (day 31 → last day of short months, Feb 29 → Feb 28). The `(ScheduledPaymentId, date)` unique index makes duplicates impossible. A payment that fails is paused with `pauseReason = 'error'`. |
| `30 5 * * *` | Market data: re-sync the Finnhub symbol catalog (with a key) and refresh FX rates | catalog only, if empty | Each step fails on its own without blocking the other |
| `50 23 * * *` | Net worth and portfolio snapshots for every user | no | One row per user and month (net worth) or day (portfolio) |
| `0 8 * * *` | Monthly summary emails | yes | Only with `MONTHLY_SUMMARY_ENABLED=true`; sends on days 1–7, once per user and month, to users who keep it on |
| `15 3 * * *` | Delete read notifications older than 90 days | no | |
| `0 9 * * *` | Shared debts: day-12 reminder and storing expired pending shares | yes | |

Budget alerts (80% and 100% of a budget) are not a job: they are checked right after a transaction is created or edited, in the background, and each threshold is emailed once per budget and period.

## API

Base path: `/api`. JSON in and out, except the XLSX downloads and the multipart import uploads. Every router except `/auth` (and `POST /user/unsubscribe`) requires `Authorization: Bearer <token>`.

**Endpoint by endpoint reference: [docs/api.md](docs/api.md).** A Postman collection with every endpoint is in [docs/goals.postman_collection.json](docs/goals.postman_collection.json).

| Router | File | Auth | What it covers |
|---|---|---|---|
| `/api/auth` | `routes/auth.js` | public | Register, email verification, login, 2FA step, password reset |
| `/api/user` | `routes/user.js` | JWT | Profile, password, notification switches, dashboard layout, user code, blocks, 2FA setup; public unsubscribe |
| `/api/admin` | `routes/admin.js` | super admin | User list, edit, activate, promote, reset password or 2FA, investments access, delete |
| `/api/categories` | `routes/categories.js` | JWT | Categories and subcategories, suggested set |
| `/api/accounts` | `routes/accounts.js` | JWT | Bank accounts, balance history, visibility, usage |
| `/api/cards` | `routes/cards.js` | JWT | Cards, credit details and status, history, visibility, usage |
| `/api/transactions` | `routes/transactions.js` | JWT | List with filters and paging, create/edit/delete, bulk edit and delete, uncategorized inbox, splits |
| `/api/tags` | `routes/tags.js` | JWT | Tags with usage counts |
| `/api/rules` | `routes/rules.js` | JWT | Category rules, order, match preview, apply to existing |
| `/api/import` | `routes/import.js` | JWT | XLSX/CSV template, preview, commit, undo a batch |
| `/api/spending-budgets` | `routes/spendingBudgets.js` | JWT | Flexible budgets with periods and rollover, period detail |
| `/api/budgets` | `routes/budgets.js` | JWT | Overall monthly budget (month, year, amount) |
| `/api/savings` | `routes/savings.js` | JWT | Savings plans, contributions, progress |
| `/api/debts` | `routes/debts.js` | JWT | Debts, payments, sharing with the debtor by user code |
| `/api/scheduled-payments` | `routes/scheduledPayments.js` | JWT | Recurring income and expenses, pause and resume |
| `/api/stats` | `routes/stats.js` | JWT | Dashboard summary, category timeline, XLSX export, top tags, net worth |
| `/api/notifications` | `routes/notifications.js` | JWT | In-app notifications (the bell) |
| `/api/investments` | `routes/investments.js` | JWT + investments access | Symbol search, quotes, holdings, buys/sells/dividends, history |

Errors are JSON with a `message`, often in Spanish, and many add a stable `code` (for example `CARD_IN_USE`) that clients should branch on instead of the text. Scheduled payments answer errors as `{ msg }`.

A quick check with curl:

```bash
TOKEN=$(curl -s -X POST http://localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"your-password"}' | jq -r .token)

curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:4000/api/stats/summary?period=2026-12' | jq .totals
```

## Testing

```bash
npm test
```

- The suite (`tests/*.test.js`, about 3–4 minutes) runs against a **real MySQL schema**, `pg_system_test` by default. `tests/global-setup.js` **drops and recreates** it, then runs `connectDB()` so the guards are tested too.
- `tests/test-env.js` refuses to run unless the schema name ends in `_test` **and** the host is local (`localhost`, `127.0.0.1`, `::1`). It uses the DB user and password from `.env`, and sets its own `SECRET_KEY` and `TWO_FACTOR_KEY`.
- Files run one at a time (`fileParallelism: false`) because they share the schema. `tests/setup.js` mocks mail (nothing is ever sent) and `node-cron` (no timers). Files that hit rate-limited routes call `resetRateLimits()` first.
- Tests import `src/app.js` with Supertest; nothing listens on a port.
- `tests/helpers.js` creates users (with a valid token), categories, cards, accounts and budgets. Use it instead of building rows by hand.

Add a test next to the feature you change; a bug fix should come with the test that would have caught it.

## Deployment

Any host that runs a long-lived Node process works (a VPS with a process manager, a container, or Passenger-style shared hosting).

1. Install with `npm ci --omit=dev` on Node 20 or later.
2. Create the database. `sql/create_pg-system.sql` creates it with the core tables; on an empty database `sync()` creates every table from the models on first boot.
3. Set the environment variables. In production: a long random `SECRET_KEY` and `TWO_FACTOR_KEY`, working SMTP, `FRONTEND_URL` pointing at the deployed client, and `MONTHLY_SUMMARY_ENABLED=true` only on the one real environment.
4. Start with `npm start` (entry point `src/index.js`). Behind a reverse proxy, keep `TRUST_PROXY` at the real hop count.
5. Check the log for `Server running on port …` and no `Startup initialization error`.

Keep it to **one process**: the cron jobs and the rate limiter live in memory, so two instances would run every job twice and split the limits. The unique indexes prevent duplicate scheduled transactions, but emails could still go out twice.

Deploy the server before a client release that needs a new endpoint.

## Security

- **Secrets** live only in `.env` or the host's environment. Never commit `.env`, real credentials, or database dumps: this repository is public.
- **Passwords** are bcrypt hashes. Register and reset need 8+ characters and at most 72 bytes (bcrypt ignores the rest); changing the password in the profile also needs upper case, lower case and a digit.
- **Reset tokens** are random, stored only as a SHA-256 hash, valid for 60 minutes and single use. `reset-start` gives the same answer whether or not the email exists.
- **Two-step sign-in**: TOTP secrets are encrypted with `TWO_FACTOR_KEY`; recovery codes are stored as hashes and work once; a code can't be reused within its time step.
- **Tenancy**: every query filters by the signed-in user; admin and investments checks re-read the database.
- **Uploads** stay in memory, capped at 5 MB, one file, and are re-read on commit (the server never trusts rows a client sends back).
- **CORS** is open (`cors()` with default origins) because the API is token-based, not cookie-based. Restrict it if you add cookies.

Found a vulnerability? Please don't open a public issue; contact the maintainer through GitHub first.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `SECRET_KEY is not set` in the log, every login fails | Missing `SECRET_KEY` in `.env` |
| `ECONNREFUSED` / `Access denied` on startup | Wrong DB host, port or credentials, or MySQL isn't running |
| `Unknown database` | The database doesn't exist: run the SQL script or create it, and check `DB_DATABASE` |
| A new column is missing on an existing database | Its guard in `connectDB()` is missing (`sync()` never alters tables) |
| Registration works, no email arrives | `EMAIL_*` or `FRONTEND_URL` wrong; send failures are only logged |
| Turning on 2FA answers 503 | `TWO_FACTOR_KEY` missing or shorter than 32 characters |
| Investments search returns nothing | `FINNHUB_API_KEY` missing, or the symbol catalog hasn't synced yet (see the log) |
| Everyone gets `429` at once behind a proxy | `TRUST_PROXY` doesn't match the proxy hops, so all users share one IP |
| The client logs out on a "forbidden" action | A route answered `401` instead of `403` |
| `npm test` refuses to run | The test schema doesn't end in `_test` or the DB host isn't local |
| `Cannot find module bcrypt` / invalid ELF header | Native module built for another Node: `npm rebuild bcrypt` |

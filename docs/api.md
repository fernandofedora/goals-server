# goals-server API reference

Every endpoint the server exposes, grouped by router. For setup, architecture and the database, see the [README](../README.md). A Postman collection with the same endpoints is in [goals.postman_collection.json](goals.postman_collection.json).

## Conventions

- **Base URL**: `http://localhost:4000/api` in development. All paths below are relative to `/api`.
- **Auth**: send `Authorization: Bearer <token>` on every request except `/auth/*` and `POST /user/unsubscribe`. A missing, expired or invalid token answers **401**; signed in but not allowed answers **403**.
- **Ownership**: every query is limited to the signed-in user. Someone else's id answers **404** (exception: scheduled payments, see there).
- **Bodies** are JSON (`Content-Type: application/json`) except the import uploads (`multipart/form-data`).
- **Money** is sent as a number or numeric string with up to 2 decimals, and comes back from `DECIMAL` columns as a **string** (`"12.50"`). Dates without time are `YYYY-MM-DD`.
- **Errors** are `{ "message": "…" }`, often in Spanish. Many add a stable `"code"` (for example `CARD_IN_USE`); branch on the code, not the text. Scheduled payments answer `{ "msg": "…" }`.
- **Idempotent creates**: `POST /transactions`, `POST /savings/contributions` and `POST /debts/:publicId/payments` accept an optional `requestId` (a UUID the client generates); `POST /debts` uses the debt's `publicId` the same way. Sending the same key again returns the row the first call saved instead of a duplicate. A key that isn't a UUID answers 400.
- **Rate limits** answer **429** with a `Retry-After` header (seconds). Limits are listed in the README.
- **Status codes**: `200` with JSON unless noted; `201` on some creates; `204` with no body on some deletes; `409` when the change conflicts with existing data.

## Contents

| Router | Base path |
|---|---|
| [Auth](#auth) | `/auth` |
| [User](#user) | `/user` |
| [Admin](#admin) | `/admin` |
| [Categories](#categories) | `/categories` |
| [Accounts](#accounts) | `/accounts` |
| [Cards](#cards) | `/cards` |
| [Transactions](#transactions) | `/transactions` |
| [Tags](#tags) | `/tags` |
| [Rules](#rules) | `/rules` |
| [Import](#import) | `/import` |
| [Spending budgets](#spending-budgets) | `/spending-budgets` |
| [Monthly budget](#monthly-budget) | `/budgets` |
| [Savings](#savings) | `/savings` |
| [Debts](#debts) | `/debts` |
| [Scheduled payments](#scheduled-payments) | `/scheduled-payments` |
| [Stats](#stats) | `/stats` |
| [Notifications](#notifications) | `/notifications` |
| [Investments](#investments) | `/investments` |

---

## Auth

`routes/auth.js` · public · rate-limited per IP (and per email where noted)

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/auth/register` | `{ name, email, password, language? }` | `{ message }`. Creates an unverified user with the suggested categories and emails a verification link. |
| GET | `/auth/verify-email/:token` | — | `{ message }`. Marks the email as verified. The link has no expiry and works once. |
| POST | `/auth/login` | `{ email, password }` | `{ token, user }`, or `{ twoFactorRequired: true, challengeToken }` when 2FA is on |
| POST | `/auth/2fa/verify` | `{ challengeToken, code }` or `{ challengeToken, recoveryCode }` | `{ token, user }` |
| POST | `/auth/reset-start` | `{ email }` | `{ message }`, the same whether the email exists or not. Emails a reset link valid for 60 minutes. |
| POST | `/auth/reset-password` | `{ token, password }` | `{ message }`. The token works once. |

`token` is a JWT valid for 7 days. `user` is `{ publicId, name, email, createdAt, lastLoginAt, isSuperAdmin, canAccessInvestments, userCode }`.

Passwords for register and reset need at least 8 characters and at most 72 bytes; otherwise `400 { message: "Weak password" }`.

| Status | When |
|---|---|
| 400 | Missing fields; email already registered; wrong email or password (`Credenciales inválidas`); invalid 2FA code; invalid or expired reset token |
| 401 | `2fa/verify` with a missing or expired (5 min) challenge token, or for a user who is no longer active or no longer has 2FA (`Two-factor session expired`) |
| 403 | Login to a deactivated account, or one whose email isn't verified |
| 429 | Too many attempts (login: 10 per email and 30 per IP per 15 min) |

```bash
curl -X POST http://localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"your-password"}'
```

## User

`routes/user.js` · JWT, except `POST /user/unsubscribe`

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/user/me` | — | Profile: `publicId, name, email, createdAt, lastLoginAt, isSuperAdmin, canAccessInvestments, currency, language, budgetAlertsEnabled, monthlySummaryEnabled, twoFactorEnabled, userCode, dashboardLayout` |
| PUT | `/user/profile` | `{ name?, email?, currentPassword?, currency?, language?, budgetAlertsEnabled?, monthlySummaryEnabled? }` | The updated profile fields. Changing `email` requires `currentPassword`. |
| POST | `/user/change-password` | `{ currentPassword, newPassword }` | `{ success: true }`. The new password also needs upper case, lower case and a digit. |
| PUT | `/user/me/dashboard-layout` | `{ layout: [{ id, visible }] }` or `{ layout: null }` (default) | `{ dashboardLayout }` |
| POST | `/user/me/code/regenerate` | — | `{ userCode }`, a new sharing code (`XXXX-XXXX`) |
| GET | `/user/blocks` | — | Users this user blocked from sharing debts |
| DELETE | `/user/blocks/:publicId` | — | `{ success: true }` |
| GET | `/user/2fa` | — | `{ enabled, available, recoveryCodesLeft }` |
| POST | `/user/2fa/setup` | `{ password }` | `{ secret, otpauthUrl, qr }` (`qr` is a PNG data URL). Not on yet. |
| POST | `/user/2fa/enable` | `{ code }` | `{ enabled: true, recoveryCodes: [...] }`. The only time the recovery codes are shown. |
| POST | `/user/2fa/disable` | `{ password, code }` or `{ password, recoveryCode }` | `{ enabled: false }` |
| POST | `/user/unsubscribe` | `{ list, u, t }` from an email link | `{ success: true, list }`. **Public**; turns off one email type. |

Errors: `400` for a wrong current password (`Invalid current password`), an invalid code, or an invalid layout; `503` from `2fa/setup` when the server has no `TWO_FACTOR_KEY`.

## Admin

`routes/admin.js` · JWT + super admin (re-checked in the database on every call; otherwise `403`). `:id` is the user's numeric id.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/admin/users` | `?search=&page=1&limit=20&status=&role=` | Paged user list |
| GET | `/admin/users/:id` | — | One user |
| PATCH | `/admin/users/:id` | `{ name?, email? }` | Updated user. `400` if the email is taken. |
| PATCH | `/admin/users/:id/status` | `{ isActive: boolean }` | `{ id, isActive }`. You can't deactivate yourself. |
| PATCH | `/admin/users/:id/promote` | `{ isSuperAdmin: boolean }` | `{ id, isSuperAdmin }`. You can't remove your own role. |
| PATCH | `/admin/users/:id/investments-access` | `{ canAccessInvestments: boolean }` | `{ id, canAccessInvestments }` |
| POST | `/admin/users/:id/reset-password` | — | `{ success, tempPassword, message }`: a 12-character temporary password, shown once, to hand over securely |
| PATCH | `/admin/users/:id/reset-2fa` | — | `{ success: true, twoFactorEnabled: false }` |
| DELETE | `/admin/users/:id` | — | `{ success, message }`. Deletes the user **and all their data**. You can't delete yourself. |

## Categories

`routes/categories.js` · JWT

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/categories` | — | The user's categories |
| POST | `/categories` | `{ name, color, type, parentId? }` | The new category. `type` is `expense`, `income` or `transfer`; a subcategory takes its parent's type. |
| POST | `/categories/suggested` | — | Adds the suggested categories the user doesn't have yet |
| PUT | `/categories/:id` | `{ name?, color?, type?, parentId? }` | The updated category. Changing a parent's type changes its children too. |
| DELETE | `/categories/:id` | — | `{ success: true }` |

Subcategories are one level deep: the parent must be one of the user's top-level categories. Delete answers `409 CATEGORY_HAS_CHILDREN` or `409 CATEGORY_IN_USE` (used by transactions).

## Accounts

`routes/accounts.js` · JWT

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/accounts` | — | The user's accounts |
| POST | `/accounts` | `{ name, color?, initialBalance?, isExcludedFromTotals? }` | `201` with the account |
| PUT | `/accounts/:id` | same fields | The updated account |
| PATCH | `/accounts/:id/visibility` | `{ isHidden: boolean }` | The account. Hidden accounts keep their data. |
| GET | `/accounts/:id/usage` | — | What still points at the account (transactions, scheduled payments) |
| DELETE | `/accounts/:id` | — | `204`. `409 ACCOUNT_IN_USE` (with the usage) if anything points at it. |
| GET | `/accounts/history` | `?months=12` | Closing balance per account for the last N months, plus this month's change |

`isExcludedFromTotals` makes an **isolated account**: it is left out of the dashboard, budgets, stats, export and net worth.

## Cards

`routes/cards.js` · JWT

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/cards` | — | The user's cards |
| POST | `/cards` | `{ name, color?, last4, creditLimit?, statementDay?, dueDay? }` | The new card |
| PUT | `/cards/:id` | same fields | The updated card. For the credit fields, omitted keeps the value and `""` or `null` clears it. |
| PATCH | `/cards/:id/visibility` | `{ isHidden: boolean }` | The card |
| GET | `/cards/:id/usage` | — | What still points at the card |
| DELETE | `/cards/:id` | — | `409 CARD_IN_USE` if anything points at it |
| GET | `/cards/status` | — | Per card: limit used, the running cycle and the statement to pay |
| GET | `/cards/history` | `?months=12` | Expenses per card per month, plus the change against last month |

`statementDay` and `dueDay` are 1–31 (`400 CARD_INVALID_DAY`); `creditLimit` must be a positive amount (`400 CARD_INVALID_LIMIT`).

## Transactions

`routes/transactions.js` · JWT

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/transactions` | filters below | Array, or a page object when `page` or `limit` is sent |
| POST | `/transactions` | see below | The new transaction |
| PUT | `/transactions/:id` | same fields as POST | The updated transaction |
| DELETE | `/transactions/:id` | — | `{ success: true, deleted }`. A split part brings its whole split, so `deleted` can be more than 1. |
| GET | `/transactions/uncategorized` | `?limit=50` (max 200) | How many have no category, and the next ones to sort |
| PATCH | `/transactions/bulk` | `{ ids: [...], categoryId }` | Recategorizes the rows whose type fits the category and reports the rest |
| POST | `/transactions/bulk-delete` | `{ ids: [...] }` | Deletes them; split parts bring their split |
| GET | `/transactions/:id/split` | — | The split and its parts |
| PUT | `/transactions/:id/split` | `{ parts: [{ amount, categoryId, description? }] }` | Splits the transaction, or replaces the parts of an existing split. A part without a description takes the original's. |
| DELETE | `/transactions/:id/split` | — | Joins the parts back into one transaction with the first part's category |

**Create / update body:**

```json
{
  "type": "expense",
  "description": "Groceries",
  "amount": "42.80",
  "date": "2026-12-30",
  "paymentMethod": "card",
  "cardId": 3,
  "accountId": null,
  "categoryId": 12,
  "tagIds": [4],
  "requestId": "6f1c2a94-1b7e-4c47-9d3e-1f6a2b8c9d01"
}
```

- `type` is `expense` or `income`; `paymentMethod` is `cash`, `card` or `account`, and decides which of `cardId` / `accountId` must be set (and belong to the user).
- Without `categoryId`, the user's [rules](#rules) may pick one.
- `tagIds`: omitted leaves the tags alone; anything that isn't a list of the user's own tag ids is `400 TAGS_INVALID`.
- After a create or edit of an expense, budget alerts are checked in the background.
- On a split part, changing the date, type, method, card or account answers `409 SPLIT_PART_LOCKED`: edit the split instead.

**List filters** (`GET /transactions`): `q` (text in the description), `from`, `to` (dates), `type`, `paymentMethod`, `categoryId` (a parent includes its subcategories), `tagId`, `cardId`, `accountId`, `minAmount`, `maxAmount`, `page`, `limit` (default 20). A bad value answers `400 { message: "Invalid <field>" }`.

Sorted by date, newest first. The general list hides transactions of isolated accounts; a list for one `accountId` or `cardId` shows them. With paging the response is:

```json
{
  "items": [],
  "page": 1,
  "limit": 20,
  "total": 0,
  "totals": { "income": 0, "expense": 0 },
  "dayTotals": {},
  "transfers": {}
}
```

`totals` and `dayTotals` cover the **whole filtered set**, not just the page. Transfers are reported apart from income and expense, except inside one account's or card's history, where they count so the totals match its balance.

**Splits**: 2–20 parts, each above 0 with a category of the user that fits the type, adding up exactly to the original amount; otherwise `400` with a `SPLIT_*` code and the parts' `total`. The original becomes a hidden container; parts inherit its tags.

## Tags

`routes/tags.js` · JWT

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/tags` | — | Tags with how many transactions use each, alphabetically |
| POST | `/tags` | `{ name, color? }` | The new tag. Names are unique per user, ignoring case (max 40 characters). |
| PUT | `/tags/:id` | `{ name?, color? }` | The updated tag |
| DELETE | `/tags/:id` | — | Removes the tag from its transactions; the transactions stay |

## Rules

`routes/rules.js` · JWT. The first active rule by priority that matches picks the category of a new transaction with none.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/rules` | — | Rules in priority order |
| POST | `/rules` | `{ name, field, operator, value, categoryId, isActive? }` | The new rule, placed last |
| PUT | `/rules/order` | `{ ids: [...] }` (every rule, highest priority first) | The new order |
| POST | `/rules/match` | `{ description, amount, type }` | The category the rules would pick (to preview while typing) |
| PUT | `/rules/:id` | any rule field | The updated rule |
| DELETE | `/rules/:id` | — | Deletes it |
| POST | `/rules/:id/apply-existing` | `{ dryRun?: true, includeCategorized?: false }` | What would change (`dryRun`, the default) or `updated` count when applied |

`field` is `description` (operators `contains`, `notContains`, `equals`, `startsWith`) or `amount` (`equals`, `gt`, `lt`). `name` is 1–80 characters. A transaction that already has another category changes only with `includeCategorized: true`. Errors use `RULE_*` codes.

## Import

`routes/import.js` · JWT · uploads are `multipart/form-data`, one field `file` (XLSX or CSV, up to 5 MB), kept in memory

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/import/template` | `?demo=1` for sample rows | XLSX download in the user's language, with their categories as a dropdown |
| POST | `/import/preview` | form fields `file`, `target` | `{ summary, rows: [{ row, status, errors, date, description, amount, type, categoryId, categoryName, ruleName }] }` |
| POST | `/import/commit` | form fields `file`, `target`, `include?` | `{ batchId, imported, summary }` |
| GET | `/import/batches` | — | Past imports that can be undone |
| DELETE | `/import/batches/:batchId` | — | Deletes every transaction of that import |

- `target` is `cash`, `account:<id>` or `card:<id>` (`400 TARGET_INVALID` otherwise).
- Commit **reads the file again**; it never trusts rows sent back by the client. `include` is a JSON array of row numbers to import (default: every new row, never duplicates); invalid is `400 INCLUDE_INVALID`.
- A row is a **duplicate** when the same account already has a transaction with the same date, amount and description.
- File problems answer `400` (or `413` when too large or too many rows) with a `FILE_*` code.

## Spending budgets

`routes/spendingBudgets.js` · JWT. Flexible budgets: an amount per period, for a set of categories and tags.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/spending-budgets` | — | Every budget with its running period: spent, carried over, available |
| POST | `/spending-budgets` | see below | The new budget |
| PUT | `/spending-budgets/:id` | same fields | The updated budget |
| DELETE | `/spending-budgets/:id` | — | Deletes it |
| GET | `/spending-budgets/:id/detail` | `?offset=0` (0 = running period, -1 = previous…) | Day-by-day view of one period |
| GET | `/spending-budgets/by-category/:categoryId` | — | The budget migrated from that category, or one whose only scope is it (for old links) |

```json
{
  "name": "Food",
  "amount": "400.00",
  "periodType": "monthly",
  "startDay": 1,
  "rollover": false,
  "isCatchAll": false,
  "categoryIds": [12, 13],
  "tagIds": []
}
```

`periodType` is `weekly`, `monthly` or `quarterly`. `startDay` is the day of the month (1–31) for monthly and quarterly, or the weekday (1 = Monday) for weekly. `rollover` carries what was left (or overspent) into the next period. The **catch-all** budget (one per user) covers spending no other budget does. Up to 50 categories and 20 tags. Transfers and isolated accounts never count.

## Monthly budget

`routes/budgets.js` · JWT. The older overall budget: one amount per month.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/budgets` | — | The user's monthly budgets |
| POST | `/budgets` | `{ month, year, amount }` | The new budget |
| PUT | `/budgets/:id` | `{ month, year, amount }` | The updated budget |
| DELETE | `/budgets/:id` | — | Deletes it |

`GET /stats/summary` returns the selected month's amount as `budgetAmount`.

## Savings

`routes/savings.js` · JWT

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/savings/plans` | — | Plans, each with its status against the target date |
| POST | `/savings/plans` | `{ name, targetAmount, targetDate?, initialAmount?, linkedCategoryId? }` | The new plan |
| GET | `/savings/plans/:id` | — | One plan |
| PUT | `/savings/plans/:id` | same fields, plus `status` (`active` / `archived`) | The updated plan |
| DELETE | `/savings/plans/:id` | — | Deletes the plan and its contributions |
| GET | `/savings/plans/:id/summary` | `?from=&to=` | Progress: contributions, linked-category transactions, totals; the goal status always uses all-time totals |
| POST | `/savings/contributions` | `{ planId, amount, date, note?, requestId? }` | The new contribution |
| PUT | `/savings/contributions/:id` | `{ amount?, date?, note? }` (`null` or blank note clears it) | The updated contribution |
| DELETE | `/savings/contributions/:id` | — | Deletes it |

With `linkedCategoryId`, transactions in that category count as contributions. A category or plan that isn't the user's answers `403`.

## Debts

`routes/debts.js` · JWT. `:publicId` is the debt's UUID. Debts are separate from transactions, accounts and net worth.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/debts` | `?direction=owed_to_me\|i_owe` | Debts with their progress |
| POST | `/debts` | see below | `201` with the debt |
| GET | `/debts/:publicId` | — | One debt |
| PUT | `/debts/:publicId` | same fields | The updated debt |
| DELETE | `/debts/:publicId` | — | Deletes it and its payments |
| GET | `/debts/:publicId/summary` | — | Progress and payments |
| POST | `/debts/:publicId/payments` | `{ amount, date, note?, requestId? }` | `201` with the payment |
| PUT | `/debts/payments/:id` | `{ amount, date, note? }` | The updated payment |
| DELETE | `/debts/payments/:id` | — | Deletes it |

```json
{
  "publicId": "0b5e6f1a-8c3d-4e2f-9a7b-1c2d3e4f5a6b",
  "name": "Loan to Sam",
  "direction": "owed_to_me",
  "counterpartyName": "Sam",
  "principalAmount": "500.00",
  "initialPaid": "0",
  "startDate": "2026-12-01",
  "dueDate": "2027-03-01",
  "note": null,
  "linkedCategoryId": null
}
```

`publicId` is optional on create and works as the idempotency key. With `linkedCategoryId`, transactions in that category (and its subcategories) from `startDate` on count as payments: expenses for `i_owe`, income for `owed_to_me`. A payment can't take the paid total above the principal (`400`).

**Sharing** an `owed_to_me` debt with the person who owes it, by their user code:

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/debts/lookup` | `?code=XXXX-XXXX` | The person the code belongs to (20 lookups per 15 min) |
| POST | `/debts/:publicId/share` | `{ code }` | Sends the debt (10 per hour). Only active `owed_to_me` debts without a linked category. |
| DELETE | `/debts/:publicId/share` | — | Cancels a pending share or stops an accepted one |
| GET | `/debts/shared` | — | Debts others shared with this user |
| GET | `/debts/shared/:publicId/summary` | — | A shared debt's progress |
| POST | `/debts/shared/:publicId/accept` | — | Accepts it; the debtor then records the payments |
| POST | `/debts/shared/:publicId/decline` | `{ block?: true }` | Declines it, and optionally blocks the sender |

A pending share expires if nobody answers in time; the daily job sends a reminder and stores expired shares. A share that is gone or already answered returns `409`.

## Scheduled payments

`routes/scheduledPayments.js` · JWT. Errors are `{ msg }`.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/scheduled-payments` | — | The user's scheduled payments |
| POST | `/scheduled-payments` | see below | The new payment |
| PUT | `/scheduled-payments/:id` | any subset of the fields, or just `{ status }` | The updated payment |
| DELETE | `/scheduled-payments/:id` | — | Deletes the payment; transactions it already created stay |

```json
{
  "name": "Rent",
  "type": "expense",
  "amount": "900.00",
  "period": "monthly",
  "paymentMethod": "account",
  "AccountId": 2,
  "CardId": null,
  "CategoryId": 7,
  "description": "Apartment",
  "startDate": "2027-01-01",
  "endDate": null,
  "occurrences": null,
  "specificDay": 1
}
```

- Note the **capitalized** `AccountId`, `CardId` and `CategoryId` keys in this router.
- `period` is `daily`, `weekly`, `bi-weekly`, `monthly`, `quarterly` or `yearly`. `endDate` `null` or `""` means no end.
- `PUT` only writes the keys you send. `{ "status": "paused" }` pauses (occurrences already due are recorded first); `{ "status": "active" }` resumes and skips what fell due during a pause the user made, or catches up after a pause caused by an error.
- Changing `startDate` re-anchors the next due date, never into the past. `paymentMethod`, when sent, can't be empty.
- Someone else's payment answers **`401 Not authorized`** on `PUT` and `DELETE` (not 404 like elsewhere), which makes the web client log out.

## Stats

`routes/stats.js` · JWT. Transfers and isolated accounts are left out of every total.

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/stats/summary` | `period=all\|YYYY\|YYYY-MM`, or `from` + `to` (they win) | `{ totals, transfers, categories, incomeCategories, incomeVsExpense, paymentMethods, perCard, budgetAmount, incomeMethods }` |
| GET | `/stats/categories-timeline` | `period` or `from` + `to`, `categoryIds=1,2,3` (default: all expense categories) | Spending per category per day or month; a parent's line includes its subcategories |
| GET | `/stats/export` | `period` or `from` + `to` | XLSX download with sheets Transactions, Overview, IncomeVsExpenses, Categories, BudgetVsActual (filled for a single month) and PerCard. The file name is in `Content-Disposition`. |
| GET | `/stats/top-tags` | `days=30` (1–365) | Spending per tag, biggest first; a transaction with two tags counts for both |
| GET | `/stats/net-worth` | — | `{ current, includesInvestments, changeMonth, changeYear, history }` (last 12 month closes) |

An invalid period answers `400 { message: "Invalid period" }`.

```bash
curl -H "Authorization: Bearer $TOKEN" -OJ \
  'http://localhost:4000/api/stats/export?period=2026-12'
```

## Notifications

`routes/notifications.js` · JWT. The in-app bell.

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/notifications` | `limit=20`, `before=<id>` to page back | Newest first |
| GET | `/notifications/unread-count` | — | How many are unread |
| POST | `/notifications/read-all` | — | Marks all as read |
| POST | `/notifications/:id/read` | — | Marks one as read |

Read notifications older than 90 days are deleted by a daily job.

## Investments

`routes/investments.js` · JWT + investments access (super admins, or users a super admin granted access; re-checked in the database, otherwise `403`). Closed beta on Finnhub's free plan; search and quotes need `FINNHUB_API_KEY`.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/investments/search` | `?q=` | Matching stocks and ETFs from the local symbol catalog |
| GET | `/investments/quote/:providerSymbol` | — | The latest quote (cached for `QUOTE_TTL_SECONDS`) |
| GET | `/investments` | — | Holdings with value, cost and profit/loss in the user's currency, plus totals |
| GET | `/investments/history` | `?range=1m\|3m\|6m\|1y\|all` (default `3m`) | `{ range, points }`: daily value and cost |
| POST | `/investments` | `{ providerSymbol, date?, shares?, pricePerShare?, amount?, amountCurrency?, note? }` | `201`: adds the holding with its first purchase |
| DELETE | `/investments/:id` | — | `204`: deletes the holding and its movements |
| GET | `/investments/:id/purchases` | — | The holding's movements |
| POST | `/investments/:id/purchases` | `{ type?, date?, shares?, pricePerShare?, amount?, amountCurrency?, note? }` | `201` with the movement |
| PUT | `/investments/purchases/:purchaseId` | same fields | The updated movement |
| DELETE | `/investments/purchases/:purchaseId` | — | `204` |

- `type` is `buy` (default), `sell` or `dividend`. A dividend needs only `amount`.
- Give any two of `shares`, `pricePerShare` and `amount`; the third is worked out. `amountCurrency` is `user` (default, the user's currency) or `quote` (the asset's currency).
- Amounts are stored in both currencies with the FX rate of the day, so profit/loss includes exchange-rate changes. Dates can't be in the future.

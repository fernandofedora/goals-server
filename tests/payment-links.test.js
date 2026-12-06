import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { ScheduledPayment, Transaction } from '../src/models/index.js';
import {
  createAccount,
  createCard,
  createCategory,
  createUser,
} from './helpers.js';

let me;
let other;

beforeAll(async () => {
  const a = await createUser();
  const b = await createUser();
  me = {
    ...a,
    food: await createCategory(a.user, 'Comida'),
    salary: await createCategory(a.user, 'Salario', 'income'),
    card: await createCard(a.user),
    bank: await createAccount(a.user),
  };
  other = {
    ...b,
    food: await createCategory(b.user, 'Comida'),
    card: await createCard(b.user),
    bank: await createAccount(b.user),
  };
});

describe('transactions: payment method, card/account and category', () => {
  const expense = (extra) => ({
    type: 'expense',
    description: 'Café',
    amount: 3.5,
    date: '2026-03-10',
    categoryId: me.food.id,
    paymentMethod: 'cash',
    ...extra,
  });
  const post = (body) =>
    request(app).post('/api/transactions').set(me.auth).send(body);

  it.each([
    ['no method', { paymentMethod: undefined }, 'PAYMENT_METHOD_INVALID'],
    ['an empty method', { paymentMethod: '' }, 'PAYMENT_METHOD_INVALID'],
    ['an unknown method', { paymentMethod: 'bitcoin' }, 'PAYMENT_METHOD_INVALID'],
    ['card without a card', { paymentMethod: 'card' }, 'CARD_REQUIRED'],
    ['account without an account', { paymentMethod: 'account' }, 'ACCOUNT_REQUIRED'],
  ])('rejects %s', async (_, extra, code) => {
    const res = await post(expense(extra));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
  });

  it("rejects another user's card, account or category, and saves nothing", async () => {
    const before = await Transaction.count({ where: { UserId: me.user.id } });
    const cases = [
      [{ paymentMethod: 'card', cardId: other.card.id }, 'CARD_NOT_FOUND'],
      [{ paymentMethod: 'account', accountId: other.bank.id }, 'ACCOUNT_NOT_FOUND'],
      // A cash income may carry the card it pays: that id is checked too.
      [{ paymentMethod: 'cash', cardId: other.card.id }, 'CARD_NOT_FOUND'],
      [{ categoryId: other.food.id }, 'CATEGORY_NOT_FOUND'],
      [{ paymentMethod: 'card', cardId: 999999 }, 'CARD_NOT_FOUND'],
    ];
    for (const [extra, code] of cases) {
      const res = await post(expense(extra));
      expect(res.status, code).toBe(400);
      expect(res.body.code).toBe(code);
    }
    expect(await Transaction.count({ where: { UserId: me.user.id } })).toBe(before);
    expect(await Transaction.count({ where: { CardId: other.card.id } })).toBe(0);
    expect(await Transaction.count({ where: { AccountId: other.bank.id } })).toBe(0);
  });

  it('accepts own card, own account, cash, a cash card payment and no category', async () => {
    for (const extra of [
      { paymentMethod: 'card', cardId: me.card.id },
      { paymentMethod: 'account', accountId: me.bank.id },
      { paymentMethod: 'cash' },
      { type: 'income', categoryId: me.salary.id, paymentMethod: 'cash', cardId: me.card.id },
      { categoryId: null },
    ]) {
      const res = await post(expense(extra));
      expect(res.status, JSON.stringify(extra)).toBe(200);
    }
  });

  it("PUT can't move a transaction to another user's card", async () => {
    const created = await post(expense({ paymentMethod: 'card', cardId: me.card.id }));
    const res = await request(app)
      .put(`/api/transactions/${created.body.id}`)
      .set(me.auth)
      .send(expense({ paymentMethod: 'card', cardId: other.card.id }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CARD_NOT_FOUND');
    expect((await Transaction.findByPk(created.body.id)).CardId).toBe(me.card.id);
  });
});

describe('scheduled payments: method, partial PUT and end date', () => {
  const payment = (extra) => ({
    name: 'Internet',
    type: 'expense',
    amount: 45,
    period: 'monthly',
    CategoryId: me.food.id,
    startDate: '2030-01-05',
    paymentMethod: 'account',
    AccountId: me.bank.id,
    ...extra,
  });
  const post = (body) =>
    request(app).post('/api/scheduled-payments').set(me.auth).send(body);
  const put = (id, body, auth = me.auth) =>
    request(app).put(`/api/scheduled-payments/${id}`).set(auth).send(body);

  // Built lazily: the table is read before beforeAll creates the users.
  it.each([
    ['an unknown method', () => ({ paymentMethod: 'bitcoin' })],
    ['card without a card', () => ({ paymentMethod: 'card', AccountId: null })],
    ["another user's card", () => ({ paymentMethod: 'card', CardId: other.card.id })],
    ["another user's account", () => ({ AccountId: other.bank.id })],
  ])('POST rejects %s', async (_, extra) => {
    expect((await post(payment(extra()))).status).toBe(400);
  });

  it('pause and resume keep the account, end date and every other field', async () => {
    const { body } = await post(payment({ endDate: '2030-12-05', specificDay: 5 }));
    const before = (await ScheduledPayment.findByPk(body.id)).get({ plain: true });

    expect((await put(body.id, { status: 'paused' })).status).toBe(200);
    expect((await put(body.id, { status: 'active' })).status).toBe(200);

    const after = (await ScheduledPayment.findByPk(body.id)).get({ plain: true });
    for (const key of ['AccountId', 'paymentMethod', 'endDate', 'specificDay', 'amount', 'name', 'nextDueDate']) {
      expect(after[key], key).toEqual(before[key]);
    }
  });

  it("PUT rejects an empty method or another user's account and changes nothing", async () => {
    const { body } = await post(payment());
    for (const change of [
      { paymentMethod: '' },
      { paymentMethod: null },
      { paymentMethod: 'account', AccountId: other.bank.id },
    ]) {
      expect((await put(body.id, change)).status).toBe(400);
    }
    const row = await ScheduledPayment.findByPk(body.id);
    expect(row.paymentMethod).toBe('account');
    expect(row.AccountId).toBe(me.bank.id);
  });

  it("another user can't edit the payment", async () => {
    const { body } = await post(payment());
    expect((await put(body.id, { status: 'paused' }, other.auth)).status).toBe(401);
  });

  it('end date is optional and can be set or cleared', async () => {
    const created = await post(payment());
    expect(created.status).toBe(200);
    expect((await ScheduledPayment.findByPk(created.body.id)).endDate).toBeNull();

    expect((await put(created.body.id, { endDate: '2030-06-05' })).status).toBe(200);
    expect((await ScheduledPayment.findByPk(created.body.id)).endDate).toBe('2030-06-05');

    expect((await put(created.body.id, { endDate: '' })).status).toBe(200);
    expect((await ScheduledPayment.findByPk(created.body.id)).endDate).toBeNull();
  });

  it('rejects an end date before the start date', async () => {
    expect((await post(payment({ endDate: '2030-01-04' }))).status).toBe(400);
    const { body } = await post(payment({ endDate: '2030-03-05' }));
    expect((await put(body.id, { startDate: '2030-04-05' })).status).toBe(400);
  });
});

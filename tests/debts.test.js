import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { Category, Debt, DebtPayment, Transaction, User } from '../src/models/index.js';
import { debtProgress } from '../src/utils/debtProgress.js';
import { createCategory, createUser } from './helpers.js';

describe('debtProgress', () => {
  const debt = {
    principalAmount: '1000.00',
    initialPaid: '100.00',
    startDate: '2026-01-01',
    dueDate: null,
  };

  it('adds the amount repaid before recording the debt', () => {
    expect(debtProgress(debt, { manual: 400 }, '2026-02-01')).toMatchObject({
      paid: 500,
      remaining: 500,
      progressPercent: 50,
      paidOff: false,
      status: null,
    });
  });

  it('is paid off when nothing remains, with or without a due date', () => {
    expect(debtProgress(debt, { manual: 900 }, '2026-02-01')).toMatchObject({
      remaining: 0,
      paidOff: true,
      status: 'completed',
      suggestedMonthly: 0,
    });
  });

  it('adds linked transactions and reports what was paid beyond the debt', () => {
    expect(debtProgress(debt, { manual: 400, auto: 600 }, '2026-02-01')).toMatchObject({
      paid: 1100,
      remaining: 0,
      overpaid: 100,
      totalManual: 400,
      totalAuto: 600,
      progressPercent: 100,
      paidOff: true,
    });
  });

  it('reports the status against the due date', () => {
    // 100 days, day 50: 500 expected, 100 paid.
    const dated = { ...debt, dueDate: '2026-04-11' };
    expect(debtProgress(dated, {}, '2026-02-20').status).toBe('behind');
  });
});

describe('/api/debts', () => {
  let user;
  let auth;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
    ({ user, auth } = await createUser());
  });
  afterEach(() => vi.useRealTimers());

  const create = (body = {}, headers = auth) =>
    request(app)
      .post('/api/debts')
      .set(headers)
      .send({
        name: 'Préstamo a María',
        direction: 'owed_to_me',
        principalAmount: 100,
        ...body,
      });

  const pay = (publicId, body = {}, headers = auth) =>
    request(app)
      .post(`/api/debts/${publicId}/payments`)
      .set(headers)
      .send({ amount: 25, date: '2026-01-10', ...body });

  it('creates a debt with defaults and no internal ids', async () => {
    const res = await create({ counterpartyName: '  María  ' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Préstamo a María',
      direction: 'owed_to_me',
      counterpartyName: 'María',
      startDate: '2026-01-01',
      dueDate: null,
      status: 'active',
    });
    expect(res.body.publicId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).not.toHaveProperty('id');
    expect(res.body).not.toHaveProperty('UserId');
    expect(res.body.progress).toMatchObject({ paid: 0, remaining: 100 });
  });

  it('rejects invalid data', async () => {
    expect((await create({ name: '' })).status).toBe(400);
    expect((await create({ direction: 'other' })).status).toBe(400);
    expect((await create({ principalAmount: 0 })).status).toBe(400);
    expect((await create({ principalAmount: 'abc' })).status).toBe(400);
    expect((await create({ initialPaid: -1 })).status).toBe(400);
    expect((await create({ initialPaid: 150 })).status).toBe(400);
    expect((await create({ dueDate: '10/01/2026' })).status).toBe(400);
    expect(
      (await create({ startDate: '2026-02-01', dueDate: '2026-01-15' })).status,
    ).toBe(400);
  });

  it('lists only the user’s debts, filtered by direction', async () => {
    await create();
    await create({ name: 'Tarjeta de Juan', direction: 'i_owe' });
    const other = await createUser();
    await create({ name: 'Ajena' }, other.auth);

    const all = await request(app).get('/api/debts').set(auth);
    expect(all.body.map((d) => d.name).sort()).toEqual([
      'Préstamo a María',
      'Tarjeta de Juan',
    ]);
    const owe = await request(app).get('/api/debts?direction=i_owe').set(auth);
    expect(owe.body.map((d) => d.name)).toEqual(['Tarjeta de Juan']);
    expect(
      (await request(app).get('/api/debts?direction=x').set(auth)).status,
    ).toBe(400);
  });

  it('records payments until the debt is paid off', async () => {
    const { body: debt } = await create({ initialPaid: 20 });
    expect((await pay(debt.publicId, { amount: 50 })).status).toBe(201);
    expect((await pay(debt.publicId, { amount: 30, date: '2026-01-20' })).status).toBe(201);

    const { body: summary } = await request(app)
      .get(`/api/debts/${debt.publicId}/summary`)
      .set(auth);
    expect(summary).toMatchObject({
      paid: 100,
      remaining: 0,
      paidOff: true,
      status: 'completed',
    });
    expect(summary.payments.map((p) => p.date)).toEqual([
      '2026-01-20',
      '2026-01-10',
    ]);
    expect(summary.payments[0]).not.toHaveProperty('UserId');
  });

  it('rejects a payment above the remaining balance', async () => {
    const { body: debt } = await create({ initialPaid: 50 });
    expect((await pay(debt.publicId, { amount: 50.01 })).status).toBe(400);
    expect((await pay(debt.publicId, { amount: 0 })).status).toBe(400);
    expect((await pay(debt.publicId, { date: 'ayer' })).status).toBe(400);
    expect((await pay(debt.publicId, { amount: 50 })).status).toBe(201);
  });

  it('validates payment edits against the rest of the balance', async () => {
    const { body: debt } = await create();
    const { body: p1 } = await pay(debt.publicId, { amount: 60 });
    await pay(debt.publicId, { amount: 30 });

    const edit = (body) =>
      request(app).put(`/api/debts/payments/${p1.id}`).set(auth).send(body);
    expect((await edit({ amount: 71, date: '2026-01-10' })).status).toBe(400);
    expect((await edit({ amount: 'x', date: '2026-01-10' })).status).toBe(400);
    const ok = await edit({ amount: 70, date: '2026-01-11', note: 'efectivo' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ date: '2026-01-11', note: 'efectivo' });
    expect(Number(ok.body.amount)).toBe(70);
  });

  it('does not lower the amount below what was already paid', async () => {
    const { body: debt } = await create();
    await pay(debt.publicId, { amount: 60 });
    const put = (body) =>
      request(app)
        .put(`/api/debts/${debt.publicId}`)
        .set(auth)
        .send({ name: debt.name, ...body });
    expect((await put({ principalAmount: 50 })).status).toBe(400);
    const ok = await put({ principalAmount: 80, status: 'archived' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'archived', direction: 'owed_to_me' });
    expect(ok.body.progress.remaining).toBe(20);
  });

  it('keeps other users out of a debt and its payments', async () => {
    const { body: debt } = await create();
    const { body: payment } = await pay(debt.publicId);
    const other = await createUser();
    const as = (req) => req.set(other.auth);

    expect((await as(request(app).get(`/api/debts/${debt.publicId}`))).status).toBe(404);
    expect((await as(request(app).get(`/api/debts/${debt.publicId}/summary`))).status).toBe(404);
    expect(
      (await as(request(app).put(`/api/debts/${debt.publicId}`)).send({
        name: 'x',
        principalAmount: 1,
      })).status,
    ).toBe(404);
    expect((await pay(debt.publicId, {}, other.auth)).status).toBe(404);
    expect(
      (await as(request(app).put(`/api/debts/payments/${payment.id}`)).send({
        amount: 1,
        date: '2026-01-10',
      })).status,
    ).toBe(404);
    expect((await as(request(app).delete(`/api/debts/payments/${payment.id}`))).status).toBe(404);
    expect((await as(request(app).delete(`/api/debts/${debt.publicId}`))).status).toBe(404);
  });

  it('deletes a debt together with its payments', async () => {
    const { body: debt } = await create();
    await pay(debt.publicId);
    const row = await Debt.findOne({ where: { publicId: debt.publicId } });
    const res = await request(app).delete(`/api/debts/${debt.publicId}`).set(auth);
    expect(res.status).toBe(200);
    expect(await Debt.findByPk(row.id)).toBeNull();
    expect(await DebtPayment.count({ where: { debtId: row.id } })).toBe(0);
  });

  it('lets a super admin delete a user who has debts', async () => {
    const { body: debt } = await create();
    await pay(debt.publicId);
    const admin = await createUser();
    await admin.user.update({ isSuperAdmin: true });
    const res = await request(app)
      .delete(`/api/admin/users/${user.id}`)
      .set(admin.auth);
    expect(res.status).toBe(200);
    expect(await User.findByPk(user.id)).toBeNull();
    expect(await Debt.count({ where: { UserId: user.id } })).toBe(0);
  });
});

describe('/api/debts with a linked category', () => {
  let user;
  let auth;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    ({ user, auth } = await createUser());
  });
  afterEach(() => vi.useRealTimers());

  const create = (body = {}, headers = auth) =>
    request(app)
      .post('/api/debts')
      .set(headers)
      .send({
        name: 'Préstamo del banco',
        direction: 'i_owe',
        principalAmount: 1000,
        startDate: '2026-02-01',
        ...body,
      });

  const tx = (category, amount, date, extra = {}) =>
    Transaction.create({
      type: category.type,
      description: `Pago ${date}`,
      amount,
      date,
      paymentMethod: 'cash',
      CategoryId: category.id,
      UserId: user.id,
      ...extra,
    });

  const summary = (publicId) =>
    request(app).get(`/api/debts/${publicId}/summary`).set(auth);

  it('counts expenses of the category and its subcategories from the start date', async () => {
    const loans = await createCategory(user, 'Préstamos', 'expense');
    const bank = await createCategory(user, 'Banco', 'expense', { parentId: loans.id });
    const { body: debt } = await create({ linkedCategoryId: loans.id });
    expect(debt.linkedCategory).toMatchObject({ id: loans.id, name: 'Préstamos' });

    await tx(loans, 100, '2026-02-10');
    await tx(bank, 50, '2026-02-15');
    await tx(loans, 999, '2026-01-31'); // before the debt started
    const salary = await createCategory(user, 'Sueldo', 'income');
    await tx(salary, 500, '2026-02-10'); // another category

    const { body } = await summary(debt.publicId);
    expect(body).toMatchObject({ totalAuto: 150, totalManual: 0, paid: 150, remaining: 850 });
    expect(body.autoTransactions.map((t) => [Number(t.amount), t.date, t.source])).toEqual([
      [50, '2026-02-15', 'auto'],
      [100, '2026-02-10', 'auto'],
    ]);

    const list = await request(app).get('/api/debts').set(auth);
    expect(list.body[0].progress).toMatchObject({ totalAuto: 150, remaining: 850 });
  });

  it('counts income for a debt owed to the user', async () => {
    const back = await createCategory(user, 'Devoluciones', 'income');
    const { body: debt } = await create({
      direction: 'owed_to_me',
      name: 'Préstamo a María',
      linkedCategoryId: back.id,
    });
    await tx(back, 300, '2026-02-20');
    expect((await summary(debt.publicId)).body.totalAuto).toBe(300);
  });

  it('rejects a category of another user or of the wrong type', async () => {
    const other = await createUser();
    const foreign = await createCategory(other.user, 'Ajena', 'expense');
    expect((await create({ linkedCategoryId: foreign.id })).status).toBe(403);

    const income = await createCategory(user, 'Ingresos', 'income');
    const res = await create({ linkedCategoryId: income.id });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('El tipo de la categoría no coincide con la deuda');
    expect((await create({ linkedCategoryId: 'x' })).status).toBe(400);
  });

  it('does not let two active debts count the same transactions', async () => {
    const loans = await createCategory(user, 'Préstamos', 'expense');
    const car = await createCategory(user, 'Carro', 'expense', { parentId: loans.id });
    const { body: first } = await create({ linkedCategoryId: loans.id });

    expect((await create({ linkedCategoryId: loans.id })).status).toBe(409);
    // A subcategory of the linked one would be counted twice as well.
    expect((await create({ linkedCategoryId: car.id })).status).toBe(409);

    // Archived debts do not count, so the category is free again...
    await request(app)
      .put(`/api/debts/${first.publicId}`)
      .set(auth)
      .send({ name: first.name, principalAmount: 1000, status: 'archived' });
    const { body: second } = await create({ linkedCategoryId: car.id });
    expect(second.linkedCategoryId).toBe(car.id);

    // ...until the first one is reactivated.
    const back = await request(app)
      .put(`/api/debts/${first.publicId}`)
      .set(auth)
      .send({ name: first.name, principalAmount: 1000, status: 'active' });
    expect(back.status).toBe(409);
  });

  it('keeps the link on updates that do not send it, and drops it with null', async () => {
    const loans = await createCategory(user, 'Préstamos', 'expense');
    const { body: debt } = await create({ linkedCategoryId: loans.id });
    const put = (body) =>
      request(app)
        .put(`/api/debts/${debt.publicId}`)
        .set(auth)
        .send({ name: debt.name, principalAmount: 1000, ...body });

    expect((await put({})).body.linkedCategoryId).toBe(loans.id);
    // Switching direction would leave an expense category on an income debt.
    expect((await put({ direction: 'owed_to_me' })).status).toBe(400);
    const cleared = await put({ linkedCategoryId: null });
    expect(cleared.body.linkedCategoryId).toBeNull();
    expect(cleared.body.linkedCategory).toBeNull();
  });

  it('caps manual payments by what the transactions already paid', async () => {
    const loans = await createCategory(user, 'Préstamos', 'expense');
    const { body: debt } = await create({ linkedCategoryId: loans.id });
    await tx(loans, 700, '2026-02-10');
    const pay = (amount) =>
      request(app)
        .post(`/api/debts/${debt.publicId}/payments`)
        .set(auth)
        .send({ amount, date: '2026-02-20' });
    expect((await pay(300.01)).status).toBe(400);
    const { body: payment } = await pay(300);
    expect(payment.id).toBeDefined();

    const edit = await request(app)
      .put(`/api/debts/payments/${payment.id}`)
      .set(auth)
      .send({ amount: 301, date: '2026-02-20' });
    expect(edit.status).toBe(400);
  });

  it('reports transactions beyond the debt as overpaid', async () => {
    const loans = await createCategory(user, 'Préstamos', 'expense');
    const { body: debt } = await create({ linkedCategoryId: loans.id });
    await tx(loans, 1200, '2026-02-10');
    const { body } = await summary(debt.publicId);
    expect(body).toMatchObject({ paid: 1200, remaining: 0, overpaid: 200, paidOff: true, progressPercent: 100 });
  });

  it('keeps the debt when its category is deleted', async () => {
    const loans = await createCategory(user, 'Préstamos', 'expense');
    const { body: debt } = await create({ linkedCategoryId: loans.id });
    const res = await request(app).delete(`/api/categories/${loans.id}`).set(auth);
    expect(res.status).toBe(200);
    expect(await Category.findByPk(loans.id)).toBeNull();
    const { body } = await request(app).get(`/api/debts/${debt.publicId}`).set(auth);
    expect(body.linkedCategoryId).toBeNull();
    expect(body.progress.totalAuto).toBe(0);
  });
});

// A slow request can time out on the client after the server already saved
// it; the retry must not save it twice.
describe('/api/debts retries after a lost response', () => {
  let user;
  let auth;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    ({ user, auth } = await createUser());
  });
  afterEach(() => vi.useRealTimers());

  const create = (body = {}, headers = auth) =>
    request(app)
      .post('/api/debts')
      .set(headers)
      .send({ name: 'Préstamo a Juan', direction: 'owed_to_me', principalAmount: 100, ...body });

  const pay = (publicId, body = {}, headers = auth) =>
    request(app)
      .post(`/api/debts/${publicId}/payments`)
      .set(headers)
      .send({ amount: 25, date: '2026-03-02', ...body });

  it('returns the debt the first attempt created instead of a second one', async () => {
    const key = randomUUID();
    const first = await create({ publicId: key });
    expect(first.status).toBe(201);
    expect(first.body.publicId).toBe(key);

    const retry = await create({ publicId: key });
    expect(retry.status).toBe(200);
    expect(retry.body.publicId).toBe(key);
    expect(await Debt.count({ where: { UserId: user.id } })).toBe(1);
  });

  it('accepts an upper-case key and stores it lower-case', async () => {
    const key = randomUUID();
    const res = await create({ publicId: key.toUpperCase() });
    expect(res.status).toBe(201);
    expect(res.body.publicId).toBe(key);
    expect((await create({ publicId: key })).status).toBe(200);
  });

  it('replays even when the first attempt took the linked category', async () => {
    const category = await createCategory(user, 'Devolución Juan', 'income');
    const key = randomUUID();
    const body = { publicId: key, linkedCategoryId: category.id };
    expect((await create(body)).status).toBe(201);
    const retry = await create(body);
    expect(retry.status).toBe(200);
    expect(retry.body.linkedCategory).toMatchObject({ id: category.id });
  });

  it('keeps creating new debts without a key, and rejects a malformed one', async () => {
    expect((await create()).status).toBe(201);
    expect((await create()).status).toBe(201);
    expect(await Debt.count({ where: { UserId: user.id } })).toBe(2);
    expect((await create({ publicId: 'not-a-uuid' })).status).toBe(400);
    expect((await create({ publicId: 42 })).status).toBe(400);
  });

  it("does not reveal or return another user's debt for a reused key", async () => {
    const key = randomUUID();
    await create({ publicId: key });
    const stranger = await createUser();
    const res = await create({ publicId: key }, stranger.auth);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Datos inválidos');
    expect(await Debt.count({ where: { UserId: stranger.user.id } })).toBe(0);
  });

  it('returns the payment the first attempt recorded, even if it settled the debt', async () => {
    const { body: debt } = await create();
    const requestId = randomUUID();
    const first = await pay(debt.publicId, { amount: 100, requestId });
    expect(first.status).toBe(201);

    const retry = await pay(debt.publicId, { amount: 100, requestId });
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body).not.toHaveProperty('requestId');
    const dbDebt = await Debt.findOne({ where: { publicId: debt.publicId } });
    expect(await DebtPayment.count({ where: { debtId: dbDebt.id } })).toBe(1);

    // Without the key the same payment is a new one, and now too high.
    expect((await pay(debt.publicId, { amount: 100 })).status).toBe(400);
  });

  it('rejects a payment key used on another debt or by another user', async () => {
    const { body: a } = await create();
    const { body: b } = await create({ name: 'Otra' });
    const requestId = randomUUID();
    await pay(a.publicId, { requestId });
    expect((await pay(b.publicId, { requestId })).status).toBe(400);

    const stranger = await createUser();
    const { body: c } = await create({}, stranger.auth);
    expect((await pay(c.publicId, { requestId }, stranger.auth)).status).toBe(400);
    expect((await pay(a.publicId, { requestId: 'nope' })).status).toBe(400);
  });

  it('handles two attempts that race with the same key', async () => {
    const key = randomUUID();
    const [x, y] = await Promise.all([create({ publicId: key }), create({ publicId: key })]);
    expect([x.status, y.status].sort()).toEqual([200, 201]);
    expect(await Debt.count({ where: { UserId: user.id } })).toBe(1);
  });

  it('records one payment when two attempts race with the same key', async () => {
    const { body: debt } = await create();
    const requestId = randomUUID();
    const [x, y] = await Promise.all([
      pay(debt.publicId, { requestId }),
      pay(debt.publicId, { requestId }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 201]);
    expect(await DebtPayment.count({ where: { requestId } })).toBe(1);
  });
});

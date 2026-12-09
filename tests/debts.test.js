import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { Debt, DebtPayment, User } from '../src/models/index.js';
import { debtProgress } from '../src/utils/debtProgress.js';
import { createUser } from './helpers.js';

describe('debtProgress', () => {
  const debt = {
    principalAmount: '1000.00',
    initialPaid: '100.00',
    startDate: '2026-01-01',
    dueDate: null,
  };

  it('adds the amount repaid before recording the debt', () => {
    expect(debtProgress(debt, 400, '2026-02-01')).toMatchObject({
      paid: 500,
      remaining: 500,
      progressPercent: 50,
      paidOff: false,
      status: null,
    });
  });

  it('is paid off when nothing remains, with or without a due date', () => {
    expect(debtProgress(debt, 900, '2026-02-01')).toMatchObject({
      remaining: 0,
      paidOff: true,
      status: 'completed',
      suggestedMonthly: 0,
    });
  });

  it('reports the status against the due date', () => {
    // 100 days, day 50: 500 expected, 100 paid.
    const dated = { ...debt, dueDate: '2026-04-11' };
    expect(debtProgress(dated, 0, '2026-02-20').status).toBe('behind');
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

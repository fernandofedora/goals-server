import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { Account, Card, ScheduledPayment, Transaction } from '../src/models/index.js';
import { createAccount, createCard, createUser } from './helpers.js';

// Deleting an account/card used to SET NULL its links and leave transactions
// with paymentMethod 'account'/'card' but no id (#35, same data as #79).
const CASES = [
  ['/api/accounts', createAccount, Account, 'account', 'AccountId', 'ACCOUNT_IN_USE'],
  ['/api/cards', createCard, Card, 'card', 'CardId', 'CARD_IN_USE'],
];

describe.each(CASES)('%s in use', (base, create, Model, method, field, code) => {
  const addTransaction = (user, item) =>
    Transaction.create({
      type: 'expense',
      amount: 10,
      date: '2026-11-01',
      description: 'Compra',
      paymentMethod: method,
      [field]: item.id,
      UserId: user.id,
    });
  const addScheduled = (user, item) =>
    ScheduledPayment.create({
      name: 'Pago',
      type: 'expense',
      amount: 10,
      period: 'monthly',
      startDate: '2026-01-01',
      nextDueDate: '2027-01-01',
      paymentMethod: method,
      [field]: item.id,
      UserId: user.id,
    });

  it('reports what points at it', async () => {
    const { user, auth } = await createUser();
    const item = await create(user);
    await addTransaction(user, item);
    await addTransaction(user, item);
    await addScheduled(user, item);

    const res = await request(app).get(`${base}/${item.id}/usage`).set(auth);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ transactions: 2, scheduledPayments: 1 });
  });

  it('refuses to delete it while transactions point at it', async () => {
    const { user, auth } = await createUser();
    const item = await create(user);
    const tx = await addTransaction(user, item);

    const res = await request(app).delete(`${base}/${item.id}`).set(auth);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code, transactions: 1, scheduledPayments: 0 });
    expect(await Model.findByPk(item.id)).not.toBeNull();
    expect((await tx.reload())[field]).toBe(item.id);
  });

  it('refuses to delete it while a scheduled payment points at it', async () => {
    const { user, auth } = await createUser();
    const item = await create(user);
    await addScheduled(user, item);

    const res = await request(app).delete(`${base}/${item.id}`).set(auth);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code, transactions: 0, scheduledPayments: 1 });
  });

  it('deletes it when nothing points at it', async () => {
    const { user, auth } = await createUser();
    const item = await create(user);

    const usage = await request(app).get(`${base}/${item.id}/usage`).set(auth);
    const res = await request(app).delete(`${base}/${item.id}`).set(auth);

    expect(usage.body).toEqual({ transactions: 0, scheduledPayments: 0 });
    expect(res.status).toBeLessThan(300);
    expect(await Model.findByPk(item.id)).toBeNull();
  });

  it("does not report another user's item", async () => {
    const owner = await createUser();
    const intruder = await createUser();
    const item = await create(owner.user);

    const res = await request(app).get(`${base}/${item.id}/usage`).set(intruder.auth);

    expect(res.status).toBe(404);
  });
});

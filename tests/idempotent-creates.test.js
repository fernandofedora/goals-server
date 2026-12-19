import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import {
  SavingsContribution,
  Transaction,
  TransactionTag,
} from '../src/models/index.js';
import { createCategory, createUser } from './helpers.js';

// A slow request can fail on the client after the server already saved it;
// resending it with the same requestId must not save it twice.

let user;
let auth;
let food;

beforeEach(async () => {
  ({ user, auth } = await createUser());
  food = await createCategory(user, 'Comida');
});

describe('POST /api/transactions with a requestId', () => {
  const createTx = (body = {}, headers = auth) =>
    request(app)
      .post('/api/transactions')
      .set(headers)
      .send({
        type: 'expense',
        description: 'Supermercado',
        amount: 42.5,
        date: '2026-03-10',
        paymentMethod: 'cash',
        categoryId: food.id,
        ...body,
      });

  const count = () => Transaction.count({ where: { UserId: user.id } });

  it('returns the transaction the first attempt saved instead of a second one', async () => {
    const requestId = randomUUID();
    const first = await createTx({ requestId });
    expect(first.status).toBe(200);
    expect(first.body.Category).toMatchObject({ id: food.id });

    const retry = await createTx({ requestId });
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body.Category).toMatchObject({ id: food.id });
    expect(retry.body).not.toHaveProperty('UserId');
    expect(await count()).toBe(1);
  });

  it('does not add the tags twice', async () => {
    const tag = (await request(app).post('/api/tags').set(auth).send({ name: 'Casa', color: '#2563eb' })).body;
    const requestId = randomUUID();
    const first = await createTx({ requestId, tagIds: [tag.id] });
    await createTx({ requestId, tagIds: [tag.id] });
    expect(await TransactionTag.count({ where: { TransactionId: first.body.id } })).toBe(1);
  });

  it('applies a category rule once and replays its result', async () => {
    const transport = await createCategory(user, 'Transporte');
    const rule = await request(app).post('/api/rules').set(auth).send({
      name: 'Uber',
      field: 'description',
      operator: 'contains',
      value: 'uber',
      categoryId: transport.id,
    });
    expect(rule.status).toBeLessThan(300);
    const requestId = randomUUID();
    const body = { requestId, description: 'Uber viaje', categoryId: null };
    const first = await createTx(body);
    expect(first.body.CategoryId).toBe(transport.id);
    const retry = await createTx(body);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body.CategoryId).toBe(transport.id);
    expect(await count()).toBe(1);
  });

  it('still creates one transaction per request without a key', async () => {
    await createTx();
    await createTx();
    expect(await count()).toBe(2);
  });

  it('rejects a malformed key and a key of another user', async () => {
    expect((await createTx({ requestId: 'abc' })).status).toBe(400);
    const requestId = randomUUID();
    await createTx({ requestId });
    const stranger = await createUser();
    const other = await createCategory(stranger.user, 'Otra');
    const res = await createTx({ requestId, categoryId: other.id }, stranger.auth);
    expect(res.status).toBe(400);
    expect(await Transaction.count({ where: { UserId: stranger.user.id } })).toBe(0);
  });

  it('saves one transaction when two attempts race with the same key', async () => {
    const requestId = randomUUID();
    const [a, b] = await Promise.all([createTx({ requestId }), createTx({ requestId })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.id).toBe(b.body.id);
    expect(await count()).toBe(1);
  });

  it('replays a transaction that was split afterwards', async () => {
    const requestId = randomUUID();
    const first = await createTx({ requestId });
    await Transaction.unscoped().update(
      { isSplitContainer: true },
      { where: { id: first.body.id } },
    );
    const retry = await createTx({ requestId });
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
  });
});

describe('POST /api/savings/contributions with a requestId', () => {
  let plan;

  beforeEach(async () => {
    plan = (
      await request(app)
        .post('/api/savings/plans')
        .set(auth)
        .send({ name: 'Viaje', targetAmount: 1000 })
    ).body;
  });

  const contribute = (body = {}, headers = auth) =>
    request(app)
      .post('/api/savings/contributions')
      .set(headers)
      .send({ planId: plan.id, amount: 50, date: '2026-03-01', ...body });

  const count = () => SavingsContribution.count({ where: { planId: plan.id } });

  it('returns the contribution the first attempt saved', async () => {
    const requestId = randomUUID();
    const first = await contribute({ requestId });
    expect(first.status).toBe(200);
    const retry = await contribute({ requestId });
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body).not.toHaveProperty('UserId');
    expect(await count()).toBe(1);
  });

  it('still creates one per request without a key and validates as before', async () => {
    await contribute();
    await contribute();
    expect(await count()).toBe(2);
    expect((await contribute({ amount: 0 })).status).toBe(400);
    expect((await contribute({ requestId: 42 })).status).toBe(400);
  });

  it("keeps other users out: their plan is 403 and a reused key is 400", async () => {
    const stranger = await createUser();
    expect((await contribute({ requestId: randomUUID() }, stranger.auth)).status).toBe(403);
    const requestId = randomUUID();
    await contribute({ requestId });
    expect((await contribute({ requestId }, stranger.auth)).status).toBe(400);
  });

  it('saves one contribution when two attempts race with the same key', async () => {
    const requestId = randomUUID();
    const [a, b] = await Promise.all([contribute({ requestId }), contribute({ requestId })]);
    expect(a.body.id).toBe(b.body.id);
    expect(await count()).toBe(1);
  });
});

import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { removeOrphanContributions } from '../src/config/db.js';
import { SavingsContribution, SavingsPlan } from '../src/models/index.js';
import { createUser } from './helpers.js';

let user;
let auth;

beforeEach(async () => {
  ({ user, auth } = await createUser());
});

const createPlan = async (name = 'Viaje') =>
  (
    await request(app)
      .post('/api/savings/plans')
      .set(auth)
      .send({ name, targetAmount: 1000 })
  ).body;

const contribute = async (planId, body = {}) =>
  (
    await request(app)
      .post('/api/savings/contributions')
      .set(auth)
      .send({ planId, amount: 50, date: '2026-03-01', note: 'Inicial', ...body })
  ).body;

describe('deleting a savings plan (#121)', () => {
  it('deletes its contributions and leaves other plans alone', async () => {
    const plan = await createPlan();
    const other = await createPlan('Auto');
    await contribute(plan.id);
    await contribute(plan.id, { amount: 20 });
    const kept = await contribute(other.id);

    const res = await request(app)
      .delete(`/api/savings/plans/${plan.id}`)
      .set(auth);
    expect(res.status).toBe(200);
    expect(await SavingsPlan.findByPk(plan.id)).toBeNull();
    expect(await SavingsContribution.count({ where: { planId: plan.id } })).toBe(0);
    expect(await SavingsContribution.count({ where: { UserId: user.id, planId: null } })).toBe(0);
    expect(await SavingsContribution.findByPk(kept.id)).not.toBeNull();
  });

  it("can't delete another user's plan", async () => {
    const plan = await createPlan();
    await contribute(plan.id);
    const stranger = await createUser();
    const res = await request(app)
      .delete(`/api/savings/plans/${plan.id}`)
      .set(stranger.auth);
    expect(res.status).toBe(404);
    expect(await SavingsContribution.count({ where: { planId: plan.id } })).toBe(1);
  });

  it('the boot cleanup removes existing orphans only', async () => {
    const plan = await createPlan();
    const kept = await contribute(plan.id);
    const orphan = await SavingsContribution.create({
      amount: 10,
      date: '2026-01-01',
      planId: null,
      UserId: user.id,
    });

    expect(await removeOrphanContributions()).toBeGreaterThanOrEqual(1);
    expect(await SavingsContribution.findByPk(orphan.id)).toBeNull();
    expect(await SavingsContribution.findByPk(kept.id)).not.toBeNull();
  });
});

describe('editing a contribution (#122)', () => {
  let plan;
  let contr;

  beforeEach(async () => {
    plan = await createPlan();
    contr = await contribute(plan.id);
  });

  const edit = (body, headers = auth) =>
    request(app)
      .put(`/api/savings/contributions/${contr.id}`)
      .set(headers)
      .send(body);

  it.each([
    ['negative', -5],
    ['zero', 0],
    ['not a number', 'abc'],
    ['blank', ''],
    ['missing', undefined],
    ['null', null],
    ['too large', 100000000],
  ])('rejects an amount that is %s', async (_, amount) => {
    const res = await edit({ amount, date: '2026-03-02' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Datos inválidos');
  });

  it.each([
    ['blank', ''],
    ['missing', undefined],
    ['in another format', '02/03/2026'],
    ['impossible', '2026-02-31'],
  ])('rejects a date that is %s', async (_, date) => {
    const res = await edit({ amount: 10, date });
    expect(res.status).toBe(400);
  });

  it('rejects a note that is too long or not text', async () => {
    expect((await edit({ amount: 10, date: '2026-03-02', note: 'x'.repeat(256) })).status).toBe(400);
    expect((await edit({ amount: 10, date: '2026-03-02', note: 5 })).status).toBe(400);
  });

  it('leaves the contribution untouched after a rejected edit', async () => {
    await edit({ amount: -5, date: '2026-03-02' });
    const row = await SavingsContribution.findByPk(contr.id);
    expect(Number(row.amount)).toBe(50);
    expect(row.date).toBe('2026-03-01');
  });

  it('saves a valid edit, trims the note and keeps it when omitted', async () => {
    const res = await edit({ amount: '75.5', date: '2026-03-05', note: '  Bono  ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ amount: 75.5, date: '2026-03-05', note: 'Bono' });
    expect(res.body.UserId).toBeUndefined();

    await edit({ amount: 80, date: '2026-03-05' });
    const row = await SavingsContribution.findByPk(contr.id);
    expect(Number(row.amount)).toBe(80);
    expect(row.note).toBe('Bono');
  });

  it('clears the note with null or blank', async () => {
    await edit({ amount: 80, date: '2026-03-05', note: '   ' });
    expect((await SavingsContribution.findByPk(contr.id)).note).toBeNull();
  });

  it("returns 404 for another user's contribution", async () => {
    const stranger = await createUser();
    const res = await edit({ amount: 10, date: '2026-03-02' }, stranger.auth);
    expect(res.status).toBe(404);
  });
});

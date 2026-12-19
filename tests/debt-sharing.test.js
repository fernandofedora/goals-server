import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { Debt, DebtPayment, Notification, User, UserBlock } from '../src/models/index.js';
import { resetRateLimits } from '../src/middleware/rateLimit.js';
import { processDebtShares } from '../src/services/debtShares.js';
import { sendDebtExpiring, sendDebtReceived } from '../src/utils/mail.js';
import { createCategory, createUser } from './helpers.js';

const DAY = 86400000;

let owner;
let debtor;

beforeEach(async () => {
  resetRateLimits();
  vi.mocked(sendDebtReceived).mockClear();
  vi.mocked(sendDebtExpiring).mockClear();
  owner = await createUser();
  debtor = await createUser();
  await owner.user.update({ name: 'Carlos Pérez', currency: 'EUR' });
  await debtor.user.update({ name: 'María José González' });
});

afterEach(() => vi.useRealTimers());

const createDebt = (fields = {}) =>
  request(app)
    .post('/api/debts')
    .set(owner.auth)
    .send({
      name: 'Préstamo',
      direction: 'owed_to_me',
      principalAmount: 300,
      startDate: '2026-01-01',
      note: 'privado',
      ...fields,
    });

const share = (publicId, code = debtor.user.userCode, auth = owner.auth) =>
  request(app).post(`/api/debts/${publicId}/share`).set(auth).send({ code });

const pay = (publicId, auth, fields = {}) =>
  request(app)
    .post(`/api/debts/${publicId}/payments`)
    .set(auth)
    .send({ amount: 50, date: '2026-02-01', note: 'nota del deudor', ...fields });

const notificationsOf = async (userId) =>
  (await Notification.findAll({ where: { UserId: userId }, order: [['id', 'ASC']] })).map(
    (n) => n.type,
  );

async function sharedDebt(fields) {
  const { body: debt } = await createDebt(fields);
  const res = await share(debt.publicId);
  expect(res.status).toBe(200);
  return res.body;
}

const expire = (publicId) =>
  Debt.update(
    { shareExpiresAt: new Date(Date.now() - 1000) },
    { where: { publicId } },
  );

describe('code lookup', () => {
  it('returns only the short name for an exact code', async () => {
    const res = await request(app)
      .get('/api/debts/lookup')
      .query({ code: debtor.user.userCode.toLowerCase() })
      .set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'María G.' });
  });

  it('rejects an unknown code, a malformed one and your own', async () => {
    const lookup = (code) =>
      request(app).get('/api/debts/lookup').query({ code }).set(owner.auth);
    expect((await lookup('ZZZZ-ZZZ2')).status).toBe(404);
    expect((await lookup('nope')).status).toBe(400);
    expect((await lookup(owner.user.userCode)).status).toBe(400);
  });

  it('is rate limited per user', async () => {
    const lookup = () =>
      request(app)
        .get('/api/debts/lookup')
        .query({ code: debtor.user.userCode })
        .set(owner.auth);
    for (let i = 0; i < 20; i += 1) expect((await lookup()).status).toBe(200);
    expect((await lookup()).status).toBe(429);
  });
});

describe('sharing a debt', () => {
  it('runs the whole cycle: share, accept, debtor pays, owner sees amount and date', async () => {
    const debt = await sharedDebt();
    expect(debt.shareStatus).toBe('pending');
    expect(debt.sharedWith).toEqual({ name: 'María G.' });
    expect(debt).not.toHaveProperty('counterpartUserId');
    expect(new Date(debt.shareExpiresAt) - new Date(debt.sharedAt)).toBe(15 * DAY);

    // The debtor sees it as "I owe", without the owner's note.
    const list = await request(app).get('/api/debts/shared').set(debtor.auth);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      publicId: debt.publicId,
      direction: 'i_owe',
      shareStatus: 'pending',
      fromName: 'Carlos P.',
      currency: 'EUR',
    });
    expect(list.body[0]).not.toHaveProperty('note');
    expect(await notificationsOf(debtor.user.id)).toEqual(['debt_received']);
    expect(sendDebtReceived).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDebtReceived).mock.calls[0][0]).toMatchObject({
      fromName: 'Carlos P.',
      amount: 300,
      currency: 'EUR',
    });

    const accepted = await request(app)
      .post(`/api/debts/shared/${debt.publicId}/accept`)
      .set(debtor.auth);
    expect(accepted.status).toBe(200);
    expect(accepted.body.shareStatus).toBe('accepted');
    expect(await notificationsOf(owner.user.id)).toEqual(['debt_accepted']);

    const paid = await pay(debt.publicId, debtor.auth);
    expect(paid.status).toBe(201);

    const ownerView = await request(app)
      .get(`/api/debts/${debt.publicId}/summary`)
      .set(owner.auth);
    expect(ownerView.body.paid).toBe(50);
    expect(ownerView.body.payments).toEqual([
      { amount: '50.00', date: '2026-02-01', mine: false },
    ]);

    const debtorView = await request(app)
      .get(`/api/debts/shared/${debt.publicId}/summary`)
      .set(debtor.auth);
    expect(debtorView.body.payments[0]).toMatchObject({
      mine: true,
      note: 'nota del deudor',
    });
  });

  it('accepts a pending debt with the debtor’s first payment', async () => {
    const debt = await sharedDebt();
    expect((await pay(debt.publicId, debtor.auth)).status).toBe(201);
    expect((await Debt.findOne({ where: { publicId: debt.publicId } })).shareStatus).toBe(
      'accepted',
    );
    expect(await notificationsOf(owner.user.id)).toEqual(['debt_accepted']);
  });

  it('lets only the debtor record and change payments once accepted', async () => {
    const debt = await sharedDebt();
    const { body: payment } = await pay(debt.publicId, debtor.auth);
    expect((await pay(debt.publicId, owner.auth)).status).toBe(403);

    const edit = (auth) =>
      request(app)
        .put(`/api/debts/payments/${payment.id}`)
        .set(auth)
        .send({ amount: 60, date: '2026-02-02' });
    expect((await edit(owner.auth)).status).toBe(404);
    expect((await edit(debtor.auth)).status).toBe(200);

    // The owner's payments from before the share are read-only now.
    const ownerPayment = await DebtPayment.create({
      amount: 10,
      date: '2026-01-15',
      debtId: (await Debt.findOne({ where: { publicId: debt.publicId } })).id,
      UserId: owner.user.id,
    });
    const del = await request(app)
      .delete(`/api/debts/payments/${ownerPayment.id}`)
      .set(owner.auth);
    expect(del.status).toBe(403);
  });

  it('locks amount and direction once accepted, but not the name', async () => {
    const debt = await sharedDebt();
    await request(app).post(`/api/debts/shared/${debt.publicId}/accept`).set(debtor.auth);
    const put = (fields) =>
      request(app)
        .put(`/api/debts/${debt.publicId}`)
        .set(owner.auth)
        .send({ name: 'Préstamo', principalAmount: 300, ...fields });
    expect((await put({ principalAmount: 400 })).status).toBe(409);
    expect((await put({ initialPaid: 20 })).status).toBe(409);
    expect((await put({ direction: 'i_owe' })).status).toBe(409);
    const renamed = await put({ name: 'Préstamo coche', dueDate: '2026-12-31' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('Préstamo coche');
  });

  it('restarts the 15 days and tells the debtor when the owner changes a pending amount', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const debt = await sharedDebt();
    vi.setSystemTime(new Date('2026-03-05T12:00:00Z'));
    const res = await request(app)
      .put(`/api/debts/${debt.publicId}`)
      .set(owner.auth)
      .send({ name: 'Préstamo', principalAmount: 250 });
    expect(res.status).toBe(200);
    expect(res.body.shareExpiresAt).toBe('2026-03-20T12:00:00.000Z');
    expect(await notificationsOf(debtor.user.id)).toEqual([
      'debt_received',
      'debt_amount_changed',
    ]);
  });

  it('only shares active debts I am owed, without a linked category', async () => {
    const { body: iOwe } = await createDebt({ direction: 'i_owe' });
    expect((await share(iOwe.publicId)).status).toBe(400);

    const category = await createCategory(owner.user, 'Préstamos', 'income');
    const { body: linked } = await createDebt({ linkedCategoryId: category.id });
    expect((await share(linked.publicId)).status).toBe(400);

    const { body: own } = await createDebt();
    expect((await share(own.publicId, owner.user.userCode)).status).toBe(400);
    expect((await share(own.publicId, 'ZZZZ-ZZZ2')).status).toBe(404);

    const debt = await sharedDebt();
    expect((await share(debt.publicId)).status).toBe(409);
    const link = await request(app)
      .put(`/api/debts/${debt.publicId}`)
      .set(owner.auth)
      .send({ name: 'Préstamo', principalAmount: 300, linkedCategoryId: category.id });
    expect(link.status).toBe(409);
  });

  it('keeps third users out', async () => {
    const debt = await sharedDebt();
    const other = await createUser();
    expect(
      (await request(app).get(`/api/debts/${debt.publicId}`).set(other.auth)).status,
    ).toBe(404);
    expect(
      (await request(app).post(`/api/debts/shared/${debt.publicId}/accept`).set(other.auth))
        .status,
    ).toBe(409);
    expect((await pay(debt.publicId, other.auth)).status).toBe(404);
    expect(
      (await request(app).get(`/api/debts/shared/${debt.publicId}/summary`).set(other.auth))
        .status,
    ).toBe(404);
    // The debtor can't use the owner's routes either.
    expect(
      (await request(app).get(`/api/debts/${debt.publicId}`).set(debtor.auth)).status,
    ).toBe(404);
  });

  it('rate limits sharing per user', async () => {
    const { body: debt } = await createDebt();
    for (let i = 0; i < 10; i += 1) {
      const res = await share(debt.publicId, 'ZZZZ-ZZZ2');
      expect(res.status).toBe(404);
    }
    expect((await share(debt.publicId, 'ZZZZ-ZZZ2')).status).toBe(429);
  });
});

describe('declining, cancelling, revoking', () => {
  it('declines, and the same debt can’t go back to that person', async () => {
    const debt = await sharedDebt();
    const res = await request(app)
      .post(`/api/debts/shared/${debt.publicId}/decline`)
      .set(debtor.auth)
      .send({});
    expect(res.status).toBe(200);
    expect((await request(app).get('/api/debts/shared').set(debtor.auth)).body).toEqual([]);
    expect(await notificationsOf(owner.user.id)).toEqual(['debt_declined']);
    const own = await request(app).get(`/api/debts/${debt.publicId}`).set(owner.auth);
    expect(own.body.shareStatus).toBe('declined');
    expect((await share(debt.publicId)).status).toBe(409);
    // Someone else is fine.
    const other = await createUser();
    expect((await share(debt.publicId, other.user.userCode)).status).toBe(200);
  });

  it('declining with a block hides you from lookup and sharing until unblocked', async () => {
    const debt = await sharedDebt();
    await request(app)
      .post(`/api/debts/shared/${debt.publicId}/decline`)
      .set(debtor.auth)
      .send({ block: true });
    expect(
      await UserBlock.count({ where: { blockerId: debtor.user.id, blockedId: owner.user.id } }),
    ).toBe(1);

    const lookup = await request(app)
      .get('/api/debts/lookup')
      .query({ code: debtor.user.userCode })
      .set(owner.auth);
    // Exactly what an unknown code gets: the block is not revealed.
    const unknown = await request(app)
      .get('/api/debts/lookup')
      .query({ code: 'ZZZZ-ZZZ2' })
      .set(owner.auth);
    expect(lookup.status).toBe(404);
    expect(lookup.body).toEqual(unknown.body);
    const { body: another } = await createDebt();
    const refused = await share(another.publicId);
    expect(refused.status).toBe(404);
    expect(refused.body).toEqual(unknown.body);

    const unblock = await request(app)
      .delete(`/api/user/blocks/${owner.user.publicId}`)
      .set(debtor.auth);
    expect(unblock.status).toBe(200);
    expect((await share(another.publicId)).status).toBe(200);
  });

  it('cancels a pending share and revokes an accepted one, keeping payments', async () => {
    const pending = await sharedDebt();
    const cancel = await request(app)
      .delete(`/api/debts/${pending.publicId}/share`)
      .set(owner.auth);
    expect(cancel.body.shareStatus).toBe('cancelled');
    expect((await request(app).get('/api/debts/shared').set(debtor.auth)).body).toEqual([]);

    const accepted = await sharedDebt({ name: 'Otro' });
    await pay(accepted.publicId, debtor.auth);
    const revoke = await request(app)
      .delete(`/api/debts/${accepted.publicId}/share`)
      .set(owner.auth);
    expect(revoke.body.shareStatus).toBe('revoked');
    expect(revoke.body.progress.paid).toBe(50);
    expect((await pay(accepted.publicId, debtor.auth)).status).toBe(404);
    expect(await notificationsOf(debtor.user.id)).toEqual([
      'debt_received',
      'debt_cancelled',
      'debt_received',
      'debt_revoked',
    ]);
    // Not shared any more: nothing to cancel, and the owner manages it again.
    expect(
      (await request(app).delete(`/api/debts/${accepted.publicId}/share`).set(owner.auth))
        .status,
    ).toBe(409);
    expect((await pay(accepted.publicId, owner.auth, { amount: 10 })).status).toBe(201);
  });
});

describe('expiry', () => {
  it('hides an expired share from the debtor before the daily job runs', async () => {
    const debt = await sharedDebt();
    await expire(debt.publicId);
    expect((await request(app).get('/api/debts/shared').set(debtor.auth)).body).toEqual([]);
    expect(
      (await request(app).post(`/api/debts/shared/${debt.publicId}/accept`).set(debtor.auth))
        .status,
    ).toBe(409);
    expect((await pay(debt.publicId, debtor.auth)).status).toBe(404);
    const own = await request(app).get(`/api/debts/${debt.publicId}`).set(owner.auth);
    expect(own.body.shareStatus).toBe('expired');
    // The owner can send it again.
    const again = await share(debt.publicId);
    expect(again.status).toBe(200);
    expect(again.body.shareStatus).toBe('pending');
  });

  it('expires 15 days after sending, never accepting on its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const debt = await sharedDebt();
    vi.setSystemTime(new Date('2026-03-16T12:00:01Z'));
    const own = await request(app).get(`/api/debts/${debt.publicId}`).set(owner.auth);
    expect(own.body.shareStatus).toBe('expired');
  });

  it('processDebtShares reminds once on day 12, then stores the expiry and tells the owner', async () => {
    const sent = new Date('2026-03-01T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(sent);
    const debt = await sharedDebt();
    vi.useRealTimers();

    // Day 11: nothing yet.
    await processDebtShares(new Date(sent.getTime() + 11 * DAY));
    expect(await notificationsOf(debtor.user.id)).toEqual(['debt_received']);

    // Day 12: one reminder, and running again doesn't repeat it.
    await processDebtShares(new Date(sent.getTime() + 12 * DAY));
    await processDebtShares(new Date(sent.getTime() + 13 * DAY));
    expect(await notificationsOf(debtor.user.id)).toEqual(['debt_received', 'debt_expiring']);
    const reminder = await Notification.findOne({
      where: { UserId: debtor.user.id, type: 'debt_expiring' },
    });
    expect(reminder.data).toMatchObject({ debtPublicId: debt.publicId, daysLeft: 3 });
    expect(
      vi.mocked(sendDebtExpiring).mock.calls.filter((c) => c[0].user.id === debtor.user.id),
    ).toHaveLength(1);

    // Day 15 and a bit: stored as expired, owner told once.
    await processDebtShares(new Date(sent.getTime() + 15 * DAY + 1000));
    await processDebtShares(new Date(sent.getTime() + 16 * DAY));
    expect((await Debt.findOne({ where: { publicId: debt.publicId } })).shareStatus).toBe(
      'expired',
    );
    expect(await notificationsOf(owner.user.id)).toEqual(['debt_expired']);
  });
});

describe('deleting', () => {
  it('tells the debtor when the owner deletes a shared debt', async () => {
    const debt = await sharedDebt();
    await request(app).delete(`/api/debts/${debt.publicId}`).set(owner.auth);
    expect(await notificationsOf(debtor.user.id)).toEqual(['debt_received', 'debt_cancelled']);
  });

  it('keeps the owner’s history when an admin deletes the debtor', async () => {
    const debt = await sharedDebt();
    await pay(debt.publicId, debtor.auth);
    const admin = await createUser();
    await admin.user.update({ isSuperAdmin: true });
    const res = await request(app)
      .delete(`/api/admin/users/${debtor.user.id}`)
      .set(admin.auth);
    expect(res.status).toBe(200);
    expect(await User.findByPk(debtor.user.id)).toBeNull();

    const row = await Debt.findOne({ where: { publicId: debt.publicId } });
    expect(row.counterpartUserId).toBeNull();
    expect(row.shareStatus).toBe('revoked');
    const payments = await DebtPayment.findAll({ where: { debtId: row.id } });
    expect(payments).toHaveLength(1);
    expect(payments[0].UserId).toBeNull();
    const summary = await request(app)
      .get(`/api/debts/${debt.publicId}/summary`)
      .set(owner.auth);
    expect(summary.body.paid).toBe(50);
  });
});

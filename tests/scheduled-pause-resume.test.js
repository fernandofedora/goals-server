import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { ScheduledPayment, Transaction } from '../src/models/index.js';
import {
  processScheduledPayments,
  resumeDueDate,
} from '../src/services/scheduledPayments.js';
import { createUser } from './helpers.js';

// Dates are in 2027 so scheduled-payments.test.js, which processes every due
// payment as of 2026-03-15, never touches these.

const setToday = (iso) => vi.setSystemTime(new Date(`${iso}T12:00:00`));

describe('resumeDueDate', () => {
  const monthly = { period: 'monthly', startDate: '2027-01-10' };

  it('keeps every missed occurrence after an error pause', () => {
    const p = { ...monthly, nextDueDate: '2027-02-10', pauseReason: 'error', pausedAt: '2027-02-12' };
    expect(resumeDueDate(p, '2027-06-01')).toBe('2027-02-10');
  });

  it('skips what fell due during a user pause and continues on or after today', () => {
    const p = { ...monthly, nextDueDate: '2027-03-10', pauseReason: 'user', pausedAt: '2027-02-20' };
    expect(resumeDueDate(p, '2027-06-01')).toBe('2027-06-10');
    expect(resumeDueDate(p, '2027-06-10')).toBe('2027-06-10');
    expect(resumeDueDate(p, '2027-03-01')).toBe('2027-03-10');
  });

  it('leaves an occurrence due before the pause pending', () => {
    const p = { ...monthly, nextDueDate: '2027-02-10', pauseReason: 'user', pausedAt: '2027-02-20' };
    expect(resumeDueDate(p, '2027-06-01')).toBe('2027-02-10');
  });

  it('treats a completed payment and an old pause without reason like the user’s', () => {
    const completed = { ...monthly, nextDueDate: '2027-02-10', pauseReason: 'completed', pausedAt: '2027-04-01' };
    const legacy = { ...monthly, nextDueDate: '2027-02-10', pauseReason: null, pausedAt: null };
    expect(resumeDueDate(completed, '2027-06-01')).toBe('2027-06-10');
    expect(resumeDueDate(legacy, '2027-06-01')).toBe('2027-06-10');
  });

  it('works for short periods over a long pause', () => {
    const p = { period: 'daily', startDate: '2027-01-01', nextDueDate: '2027-01-05', pauseReason: 'user', pausedAt: '2027-01-05' };
    expect(resumeDueDate(p, '2028-01-01')).toBe('2028-01-01');
  });
});

describe('pausing and resuming a scheduled payment (#77)', () => {
  let user;
  let auth;

  beforeAll(() => {
    // Only Date: faking timers would hang the MySQL driver.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterAll(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    setToday('2027-03-15');
    ({ user, auth } = await createUser());
  });

  const schedule = (fields = {}) =>
    ScheduledPayment.create({
      name: 'Renta',
      type: 'expense',
      amount: 300,
      period: 'monthly',
      startDate: '2027-01-10',
      endDate: null,
      nextDueDate: '2027-04-10',
      paymentMethod: 'cash',
      UserId: user.id,
      ...fields,
    });

  const setStatus = (p, status) =>
    request(app).put(`/api/scheduled-payments/${p.id}`).set(auth).send({ status });

  const datesOf = async (p) =>
    (
      await Transaction.findAll({
        where: { ScheduledPaymentId: p.id },
        order: [['date', 'ASC']],
      })
    ).map((t) => t.date);

  it('does not record what fell due while the user had it paused', async () => {
    const p = await schedule();
    const paused = await setStatus(p, 'paused');
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ status: 'paused', pauseReason: 'user', pausedAt: '2027-03-15' });

    setToday('2027-07-20');
    const resumed = await setStatus(p, 'active');
    expect(resumed.body).toMatchObject({
      status: 'active',
      pauseReason: null,
      pausedAt: null,
      nextDueDate: '2027-08-10',
    });
    expect(await datesOf(p)).toEqual([]);
  });

  it('records the occurrence due on the day it is resumed', async () => {
    const p = await schedule();
    await setStatus(p, 'paused');
    setToday('2027-06-10');
    const resumed = await setStatus(p, 'active');
    expect(await datesOf(p)).toEqual(['2027-06-10']);
    expect(resumed.body.nextDueDate).toBe('2027-07-10');
  });

  it('records what was already due before pausing it', async () => {
    // The server was asleep: March 10 is due and not recorded yet.
    const p = await schedule({ nextDueDate: '2027-03-10' });
    await setStatus(p, 'paused');
    expect(await datesOf(p)).toEqual(['2027-03-10']);

    setToday('2027-06-01');
    const resumed = await setStatus(p, 'active');
    expect(await datesOf(p)).toEqual(['2027-03-10']);
    expect(resumed.body.nextDueDate).toBe('2027-06-10');
  });

  it('catches up every missed occurrence after an error pause', async () => {
    const p = await schedule({
      nextDueDate: '2027-03-10',
      status: 'paused',
      pauseReason: 'error',
      pausedAt: '2027-03-10',
    });
    setToday('2027-05-12');
    const resumed = await setStatus(p, 'active');
    expect(await datesOf(p)).toEqual(['2027-03-10', '2027-04-10', '2027-05-10']);
    expect(resumed.body).toMatchObject({ status: 'active', nextDueDate: '2027-06-10', pauseReason: null });
  });

  it('skips to today when resuming a payment paused before this change', async () => {
    const p = await schedule({ nextDueDate: '2027-01-10', status: 'paused' });
    const resumed = await setStatus(p, 'active');
    expect(await datesOf(p)).toEqual([]);
    expect(resumed.body.nextDueDate).toBe('2027-04-10');
  });

  it('marks a payment that reached its end as completed', async () => {
    const p = await schedule({ nextDueDate: '2027-02-10', endDate: '2027-03-01' });
    await processScheduledPayments({ paymentId: p.id });
    await p.reload();
    expect(p).toMatchObject({ status: 'paused', pauseReason: 'completed', pausedAt: '2027-03-15' });
    expect(await datesOf(p)).toEqual(['2027-02-10']);
  });

  it('marks a payment paused by a failure as an error', async () => {
    const p = await schedule({ nextDueDate: '2027-03-10' });
    const spy = vi.spyOn(Transaction, 'create').mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await processScheduledPayments({ paymentId: p.id });
    spy.mockRestore();
    await p.reload();
    expect(p).toMatchObject({ status: 'paused', pauseReason: 'error', pausedAt: '2027-03-15' });
  });

  it('leaves edits that do not change the status alone', async () => {
    const p = await schedule();
    await setStatus(p, 'paused');
    const res = await request(app)
      .put(`/api/scheduled-payments/${p.id}`)
      .set(auth)
      .send({ name: 'Renta nueva' });
    expect(res.body).toMatchObject({ status: 'paused', pauseReason: 'user', pausedAt: '2027-03-15' });
  });

  it('only processes the payment it was asked for', async () => {
    const mine = await schedule({ nextDueDate: '2027-03-10' });
    const other = await schedule({ nextDueDate: '2027-03-10' });
    await processScheduledPayments({ paymentId: mine.id });
    expect(await datesOf(mine)).toEqual(['2027-03-10']);
    expect(await datesOf(other)).toEqual([]);
  });
});

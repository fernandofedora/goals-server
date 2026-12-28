import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { User } from '../src/models/index.js';
import {
  DASHBOARD_CARD_IDS,
  parseDashboardLayout,
  readDashboardLayout,
} from '../src/utils/dashboardLayout.js';
import { createUser } from './helpers.js';

const put = (auth, layout) =>
  request(app).put('/api/user/me/dashboard-layout').set(auth).send({ layout });

describe('dashboard layout (#126)', () => {
  it('is null until the user saves one', async () => {
    const { auth } = await createUser();
    const me = await request(app).get('/api/user/me').set(auth);
    expect(me.status).toBe(200);
    expect(me.body.dashboardLayout).toBeNull();
  });

  it('saves the order and visibility and returns them in /user/me', async () => {
    const { auth } = await createUser();
    const layout = [
      { id: 'debts', visible: true },
      { id: 'netWorth', visible: false },
      { id: 'cardUsage', visible: true },
    ];
    const res = await put(auth, layout);
    expect(res.status).toBe(200);
    expect(res.body.dashboardLayout).toEqual(layout);
    const me = await request(app).get('/api/user/me').set(auth);
    expect(me.body.dashboardLayout).toEqual(layout);
  });

  it('drops unknown and repeated ids', async () => {
    const { auth } = await createUser();
    const res = await put(auth, [
      { id: 'debts', visible: true },
      { id: 'notACard', visible: true },
      { id: 'debts', visible: false },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.dashboardLayout).toEqual([{ id: 'debts', visible: true }]);
  });

  it('goes back to the default with null', async () => {
    const { user, auth } = await createUser();
    await put(auth, [{ id: 'debts', visible: false }]);
    const res = await put(auth, null);
    expect(res.status).toBe(200);
    expect(res.body.dashboardLayout).toBeNull();
    await user.reload();
    expect(user.dashboardLayout).toBeNull();
  });

  it.each([
    ['a string', 'debts'],
    ['an object', { id: 'debts', visible: true }],
    ['a missing body', undefined],
    ['an item without visible', [{ id: 'debts' }]],
    ['a non-boolean visible', [{ id: 'debts', visible: 'yes' }]],
    ['a non-string id', [{ id: 3, visible: true }]],
    ['a null item', [null]],
    ['too many items', Array.from({ length: 51 }, () => ({ id: 'debts', visible: true }))],
  ])('rejects %s', async (_, layout) => {
    const { user, auth } = await createUser();
    const res = await put(auth, layout);
    expect(res.status).toBe(400);
    await user.reload();
    expect(user.dashboardLayout).toBeNull();
  });

  it('needs a session', async () => {
    const res = await request(app)
      .put('/api/user/me/dashboard-layout')
      .send({ layout: [] });
    expect(res.status).toBe(401);
  });

  it('only changes the caller', async () => {
    const a = await createUser();
    const b = await createUser();
    await put(a.auth, [{ id: 'debts', visible: false }]);
    const other = await User.findByPk(b.user.id);
    expect(other.dashboardLayout).toBeNull();
  });

  it('reads a broken stored value as no layout', () => {
    expect(readDashboardLayout('not json')).toBeNull();
    expect(readDashboardLayout('{"id":"debts"}')).toBeNull();
    expect(readDashboardLayout(null)).toBeNull();
  });

  it('keeps every known card', () => {
    const all = DASHBOARD_CARD_IDS.map((id) => ({ id, visible: true }));
    expect(parseDashboardLayout(all)).toEqual(all);
  });
});

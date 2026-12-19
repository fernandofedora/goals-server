import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { backfillUserCodes, sequelize } from '../src/config/db.js';
import { Notification, User, UserBlock } from '../src/models/index.js';
import { cleanupNotifications, notify } from '../src/utils/notify.js';
import { generateUserCode, normalizeUserCode, shortName } from '../src/utils/userCode.js';
import { createUser } from './helpers.js';

describe('user codes', () => {
  it('generates XXXX-XXXX without look-alike characters', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateUserCode();
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(code).not.toMatch(/[01OI]/);
    }
  });

  it('normalizes what people type', () => {
    expect(normalizeUserCode('abcd-efgh')).toBe('ABCD-EFGH');
    expect(normalizeUserCode(' ab cd ef gh ')).toBe('ABCD-EFGH');
    expect(normalizeUserCode('ABCDEFGH')).toBe('ABCD-EFGH');
    expect(normalizeUserCode('ABCD-EFG')).toBeNull();
    expect(normalizeUserCode('ABCD-EFG0')).toBeNull();
    expect(normalizeUserCode('ABCD-EFGI')).toBeNull();
    expect(normalizeUserCode(12345678)).toBeNull();
  });

  it('shows another user as first name and last initial', () => {
    expect(shortName('María José González')).toBe('María G.');
    expect(shortName('Ana')).toBe('Ana');
    expect(shortName('  ')).toBe('');
  });

  it('gives every new user a code and returns it in /user/me', async () => {
    const { user, auth } = await createUser();
    expect(user.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const me = await request(app).get('/api/user/me').set(auth);
    expect(me.body.userCode).toBe(user.userCode);
  });

  it('regenerates the code on request', async () => {
    const { user, auth } = await createUser();
    const res = await request(app).post('/api/user/me/code/regenerate').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.userCode).not.toBe(user.userCode);
    await user.reload();
    expect(user.userCode).toBe(res.body.userCode);
  });

  it('backfills users created before codes existed', async () => {
    const { user } = await createUser();
    await sequelize.query('UPDATE Users SET userCode = NULL WHERE id = ?', {
      replacements: [user.id],
    });
    expect(await backfillUserCodes()).toBeGreaterThanOrEqual(1);
    await user.reload();
    expect(user.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });
});

describe('/api/notifications', () => {
  let user;
  let auth;

  beforeEach(async () => {
    ({ user, auth } = await createUser());
  });

  it('lists the user’s notifications newest first with the unread count', async () => {
    await notify(user.id, 'debt_received', { debtName: 'Préstamo' });
    await notify(user.id, 'debt_accepted', { debtName: 'Otro' });
    const res = await request(app).get('/api/notifications').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.unreadCount).toBe(2);
    expect(res.body.items.map((n) => n.type)).toEqual(['debt_accepted', 'debt_received']);
    expect(res.body.items[0].data).toEqual({ debtName: 'Otro' });
    expect(res.body.items[0]).not.toHaveProperty('UserId');
  });

  it('pages back with ?before', async () => {
    const created = [];
    for (let i = 0; i < 3; i += 1) created.push(await notify(user.id, 'debt_received', { i }));
    const res = await request(app)
      .get(`/api/notifications?limit=1&before=${created[2].id}`)
      .set(auth);
    expect(res.body.items.map((n) => n.id)).toEqual([created[1].id]);
  });

  it('marks one or all as read', async () => {
    const a = await notify(user.id, 'debt_received');
    await notify(user.id, 'debt_received');
    const one = await request(app).post(`/api/notifications/${a.id}/read`).set(auth);
    expect(one.body.readAt).toBeTruthy();
    expect(one.body.unreadCount).toBe(1);
    await request(app).post('/api/notifications/read-all').set(auth);
    const count = await request(app).get('/api/notifications/unread-count').set(auth);
    expect(count.body.unreadCount).toBe(0);
  });

  it("keeps other users' notifications out of reach", async () => {
    const stranger = await createUser();
    const n = await notify(stranger.user.id, 'debt_received');
    expect((await request(app).post(`/api/notifications/${n.id}/read`).set(auth)).status).toBe(404);
    const list = await request(app).get('/api/notifications').set(auth);
    expect(list.body.items).toEqual([]);
    await n.reload();
    expect(n.readAt).toBeNull();
  });

  it('cleans up read notifications older than 90 days only', async () => {
    const old = new Date(Date.now() - 91 * 86400000);
    const oldRead = await notify(user.id, 'debt_received');
    await oldRead.update({ readAt: old });
    const oldUnread = await notify(user.id, 'debt_received');
    const recentRead = await notify(user.id, 'debt_received');
    await recentRead.update({ readAt: new Date() });
    await cleanupNotifications();
    expect(await Notification.findByPk(oldRead.id)).toBeNull();
    expect(await Notification.findByPk(oldUnread.id)).not.toBeNull();
    expect(await Notification.findByPk(recentRead.id)).not.toBeNull();
  });
});

describe('/api/user/blocks', () => {
  it('lists and removes the people the user blocked', async () => {
    const { user, auth } = await createUser();
    const other = await createUser();
    await other.user.update({ name: 'Pedro Pérez' });
    await UserBlock.create({ blockerId: user.id, blockedId: other.user.id });

    const list = await request(app).get('/api/user/blocks').set(auth);
    expect(list.body).toEqual([
      expect.objectContaining({ publicId: other.user.publicId, name: 'Pedro P.' }),
    ]);

    const res = await request(app).delete(`/api/user/blocks/${other.user.publicId}`).set(auth);
    expect(res.status).toBe(200);
    expect(await UserBlock.count({ where: { blockerId: user.id } })).toBe(0);
    expect((await request(app).delete(`/api/user/blocks/${other.user.publicId}`).set(auth)).status).toBe(404);
  });

  it("can't remove someone else's block", async () => {
    const a = await createUser();
    const b = await createUser();
    const c = await createUser();
    await UserBlock.create({ blockerId: a.user.id, blockedId: b.user.id });
    const res = await request(app).delete(`/api/user/blocks/${b.user.publicId}`).set(c.auth);
    expect(res.status).toBe(404);
    expect(await UserBlock.count({ where: { blockerId: a.user.id } })).toBe(1);
  });

  it('admin delete removes notifications and blocks both ways', async () => {
    const admin = await createUser();
    await admin.user.update({ isSuperAdmin: true });
    const target = await createUser();
    const other = await createUser();
    await notify(target.user.id, 'debt_received');
    await UserBlock.create({ blockerId: target.user.id, blockedId: other.user.id });
    await UserBlock.create({ blockerId: other.user.id, blockedId: target.user.id });
    const res = await request(app).delete(`/api/admin/users/${target.user.id}`).set(admin.auth);
    expect(res.status).toBe(200);
    expect(await User.findByPk(target.user.id)).toBeNull();
    expect(await Notification.count({ where: { UserId: target.user.id } })).toBe(0);
    expect(await UserBlock.count({ where: { blockedId: target.user.id } })).toBe(0);
  });
});

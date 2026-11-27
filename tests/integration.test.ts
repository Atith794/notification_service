import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import webpush from 'web-push';
import { randomUUID } from 'node:crypto';
import { AndroidFcmService, fcmRetryDelay, type FcmSender } from '../src/fcm.js';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import type { ServerEvents, ClientEvents, NotificationPayload, StatePayload } from '../src/contracts.js';
import type { Config } from '../src/config.js';
import { createTokenVerifier } from '../src/auth.js';
import { initializeDatabase, Notification, NotificationType, Group, PushSubscription, FcmDevice } from '../src/models.js';
import { createRuntime } from '../src/app.js';

// These fixtures sign tokens only for tests. The running service has no signing key or auth endpoints.
let mongo: MongoMemoryServer;
let privateKey: CryptoKey;
let folder: string;
let config: Config;
let runtime: ReturnType<typeof createRuntime>;
let baseUrl: string;
let adminToken: string;
let aliceToken: string;
let bobToken: string;
const clients: Socket<ServerEvents, ClientEvents>[] = [];
const scopes = ['notifications:write', 'notifications:send', 'notifications:broadcast', 'groups:write'];

async function tokenFor(sub: string, scope: string[] = [], expiresIn = 600, overrides: Record<string, unknown> = {}) {
  return new SignJWT({ scope: scope.join(' '), ...overrides })
    .setProtectedHeader({ alg: 'RS256' }).setSubject(sub)
    .setIssuer(config.AUTH_ISSUER).setAudience(config.AUTH_AUDIENCE)
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + expiresIn).sign(privateKey);
}
async function eventually(check: () => Promise<boolean> | boolean, timeout = 6000): Promise<void> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Condition did not become true before timeout');
}
async function connect(token: string, acknowledge = true) {
  const notifications: NotificationPayload[] = [];
  const states: StatePayload[] = [];
  const socket: Socket<ServerEvents, ClientEvents> = io(baseUrl, {
    autoConnect: false, forceNew: true, reconnection: false, auth: { token }, transports: ['websocket'],
  });
  clients.push(socket);
  socket.on('notification:receive', (payload, ack) => {
    notifications.push(payload);
    if (acknowledge) ack({ ok: true, notificationId: payload.id });
  });
  socket.on('notification:state', state => states.push(state));
  const ready = new Promise<void>((resolve, reject) => {
    socket.once('session:ready', () => resolve());
    socket.once('connect_error', reject);
  });
  socket.connect();
  await ready;
  return { socket, notifications, states };
}
const authorized = (token: string) => ({ Authorization: `Bearer ${token}` });
async function definition(type: 'Individual' | 'Group' | 'General' = 'Individual', expiration = 60, token = adminToken, users?: string[]) {
  const response = await request(runtime.app).post('/api/notification-types').set(authorized(token)).send({
    description: 'Integration fixture', title: 'Test title', message: 'Test body', type, expiration_time: expiration,
    ...(users === undefined ? {} : { users_list: users }),
  });
  expect(response.status).toBe(201);
  return response.body.data.id as string;
}
async function dispatch(id: string, body: object, token = adminToken) {
  return request(runtime.app).post(`/api/notification-types/${id}/dispatch`).set(authorized(token)).send(body);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: {
    // Use TCP only; Unix socket files are restricted in some CI/container environments.
    args: ['--nounixsocket', '--setParameter', 'diagnosticDataCollectionEnabled=false', '--setParameter', 'ttlMonitorSleepSecs=1'],
  } });
  const keys = await generateKeyPair('RS256', { extractable: true });
  privateKey = keys.privateKey;
  folder = await mkdtemp(join(tmpdir(), 'notification-tests-'));
  const pemPath = join(folder, 'public.pem');
  await writeFile(pemPath, await exportSPKI(keys.publicKey));
  config = {
    NODE_ENV: 'test', PORT: 0, MONGODB_URI: mongo.getUri(), ALLOWED_ORIGINS: 'http://localhost:5173',
    AUTH_ISSUER: 'https://auth.test/', AUTH_AUDIENCE: 'notification-service', AUTH_PUBLIC_KEY_PATH: pemPath,
    RETRY_INTERVAL_MS: 150, ACK_TIMEOUT_MS: 100, MAX_RECIPIENTS: 1000, TRUST_PROXY_HOPS: 0,
  };
  await initializeDatabase(config.MONGODB_URI);
  adminToken = await tokenFor('sender', scopes);
  aliceToken = await tokenFor('alice'); bobToken = await tokenFor('bob');
}, 120000);
beforeEach(async () => {
  await Notification.deleteMany({}); await NotificationType.deleteMany({}); await Group.deleteMany({}); await PushSubscription.deleteMany({}); await FcmDevice.deleteMany({});
  delete config.FCM_ENABLED; delete config.FCM_PROJECT_ID; delete config.FCM_ANDROID_PACKAGE_NAME;
  runtime = createRuntime(config, await createTokenVerifier(config));
  baseUrl = `http://127.0.0.1:${await runtime.listen(0)}`;
});
afterEach(async () => {
  for (const socket of clients.splice(0)) socket.disconnect();
  if (runtime) await runtime.close();
});
afterAll(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

describe('authentication and ownership', () => {
  it('rejects missing, malformed, expired, wrong-audience, wrong-issuer, and forged JWTs', async () => {
    const wrongAudience = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject('alice')
      .setIssuer(config.AUTH_ISSUER).setAudience('other').setExpirationTime('10m').sign(privateKey);
    const wrongIssuer = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject('alice')
      .setIssuer('https://wrong.test/').setAudience(config.AUTH_AUDIENCE).setExpirationTime('10m').sign(privateKey);
    const foreign = await generateKeyPair('RS256');
    const forged = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setSubject('alice')
      .setIssuer(config.AUTH_ISSUER).setAudience(config.AUTH_AUDIENCE).setExpirationTime('10m').sign(foreign.privateKey);
    for (const token of ['', 'garbage', await tokenFor('alice', [], -10), wrongAudience, wrongIssuer, forged]) {
      const response = await request(runtime.app).get('/api/notifications').set(authorized(token));
      expect(response.status).toBe(401);
    }
  });
  it('rejects invalid socket tokens and disallowed WebSocket origins', async () => {
    for (const options of [{ auth: { token: 'invalid' } }, { auth: { token: aliceToken }, extraHeaders: { Origin: 'https://evil.test' } }]) {
      const socket: Socket<ServerEvents, ClientEvents> = io(baseUrl, { ...options, forceNew: true, reconnection: false, transports: ['websocket'] });
      clients.push(socket);
      const error = await new Promise<Error>(resolve => socket.once('connect_error', resolve));
      expect(error).toBeInstanceOf(Error);
      expect(socket.connected).toBe(false);
    }
  });
  it('requires scopes and definition ownership; verified admin role can override', async () => {
    const denied = await request(runtime.app).post('/api/notification-types').set(authorized(aliceToken)).send({});
    expect(denied.status).toBe(403);
    const id = await definition();
    expect((await dispatch(id, { user_id: 'alice' }, await tokenFor('other', scopes))).status).toBe(403);
    const admin = await tokenFor('admin', [], 600, { roles: ['notification_admin'] });
    expect((await dispatch(id, { user_id: 'alice' }, admin)).status).toBe(202);
  });
  it('requires a separate broadcast permission', async () => {
    const sender = await tokenFor('sender', ['notifications:write', 'notifications:send']);
    const id = await definition('General', 60, sender);
    expect((await dispatch(id, {}, sender)).status).toBe(403);
  });
  it('rejects spoofed ownership fields and invalid inputs', async () => {
    const response = await request(runtime.app).post('/api/groups').set(authorized(adminToken))
      .send({ Group_Name: 'Test', users_list: ['alice'], created_user_id: 'alice' });
    expect(response.status).toBe(400);
    expect((await request(runtime.app).get('/api/notifications?before=bad').set(authorized(aliceToken))).status).toBe(400);
    expect((await request(runtime.app).post('/api/notification-types').set(authorized(adminToken))
      .send({ description: 'x', title: 'x', message: 'x', type: 'Individual', expiration_time: 0 })).status).toBe(400);
  });
});

describe('dispatch and delivery', () => {
  it('sends only to the Individual recipient and records a matching acknowledgment', async () => {
    const alice = await connect(aliceToken); const bob = await connect(bobToken);
    const id = await definition();
    expect((await dispatch(id, { user_id: 'alice' })).status).toBe(202);
    await eventually(() => Notification.exists({ notification_id: id, user_id: 'alice', is_sent: true }).then(Boolean));
    expect(alice.notifications).toHaveLength(1); expect(bob.notifications).toHaveLength(0);
    const row = await Notification.findOne({ notification_id: id });
    expect(row?.is_viewed).toBe(false); expect(row?.sent_at).toBeInstanceOf(Date);
  });
  it('uses one recipient row across tabs and accepts one ACK when another tab is silent', async () => {
    const first = await connect(aliceToken); const second = await connect(aliceToken, false);
    const id = await definition(); await dispatch(id, { user_id: 'alice' });
    await eventually(() => second.notifications.length === 1 && second.states.some(state => state.is_sent));
    expect(first.notifications[0]?.id).toBe(second.notifications[0]?.id);
    expect(await Notification.countDocuments({ notification_id: id })).toBe(1);
    expect((await Notification.findOne({ notification_id: id }))?.is_sent).toBe(true);
  });
  it('retries unacknowledged notifications with the same ID and ignores wrong receipt IDs', async () => {
    const alice = await connect(aliceToken, false);
    alice.socket.on('notification:receive', (_payload, ack) => ack({ ok: true, notificationId: new mongoose.Types.ObjectId().toString() }));
    const id = await definition(); await dispatch(id, { user_id: 'alice' });
    await eventually(() => alice.notifications.length >= 2);
    expect(new Set(alice.notifications.map(item => item.id)).size).toBe(1);
    expect((await Notification.findOne({ notification_id: id }))?.is_sent).toBe(false);
  });
  it('persists offline Individual recipients and delivers after reconnect', async () => {
    const id = await definition(); await dispatch(id, { user_id: 'alice' });
    expect((await Notification.findOne({ notification_id: id }))?.is_sent).toBe(false);
    const alice = await connect(aliceToken);
    await eventually(() => alice.notifications.length === 1);
    await eventually(() => Notification.exists({ notification_id: id, is_sent: true }).then(Boolean));
    alice.socket.disconnect();
    const nextTab = await connect(aliceToken);
    const inbox = await request(runtime.app).get('/api/notifications').set(authorized(aliceToken));
    expect(inbox.body.data[0].id).toBe(alice.notifications[0]?.id);
    expect(nextTab.notifications).toHaveLength(0); // already ACKed: hydrate through REST
  });
  it('deduplicates group membership, checks ownership, and keeps offline group recipients', async () => {
    const result = await request(runtime.app).post('/api/groups').set(authorized(adminToken))
      .send({ Group_Name: 'Team', users_list: ['alice', 'alice', 'bob'] });
    expect(result.status).toBe(201); expect(result.body.data.users_list).toEqual(['alice', 'bob']);
    const groupId = result.body.data.id;
    const outsider = await tokenFor('other', scopes);
    expect((await request(runtime.app).patch(`/api/groups/${groupId}/members`).set(authorized(outsider)).send({ add: ['other'] })).status).toBe(403);
    const otherDef = await definition('Group', 60, outsider);
    expect((await dispatch(otherDef, { group_id: groupId }, outsider)).status).toBe(403);
    const alice = await connect(aliceToken);
    const id = await definition('Group'); await dispatch(id, { group_id: groupId });
    await eventually(() => alice.notifications.length === 1);
    expect(await Notification.countDocuments({ notification_id: id })).toBe(2);
    const bob = await connect(bobToken);
    await eventually(() => bob.notifications.length === 1);
    const patch = await request(runtime.app).patch(`/api/groups/${groupId}/members`).set(authorized(adminToken)).send({ add: ['carol'], remove: ['alice'] });
    expect(patch.body.data.users_list).toEqual(['bob', 'carol']);
    expect(await Notification.countDocuments({ notification_id: id, user_id: 'carol' })).toBe(0);
  });
  it('snapshots only online users for General, deduplicates tabs, and never adds later arrivals', async () => {
    await connect(aliceToken); await connect(aliceToken);
    const id = await definition('General');
    const first = await dispatch(id, {});
    expect(first.body.data.targeted_count).toBe(1);
    await connect(bobToken);
    await dispatch(id, {});
    expect(await Notification.countDocuments({ notification_id: id })).toBe(1);
    expect(await Notification.countDocuments({ notification_id: id, user_id: 'bob' })).toBe(0);
    const empty = await definition('General');
    for (const socket of clients) socket.disconnect();
    await eventually(() => runtime.delivery.onlineUserIds().length === 0);
    expect((await dispatch(empty, {})).body.data.targeted_count).toBe(0);
  });
  it('replays an unacknowledged General record if a snapshot recipient reconnects', async () => {
    const alice = await connect(aliceToken, false);
    const id = await definition('General'); await dispatch(id, {});
    await eventually(() => alice.notifications.length === 1);
    alice.socket.disconnect();
    const returned = await connect(aliceToken);
    await eventually(() => returned.notifications.length >= 1);
    expect(returned.notifications[0]?.id).toBe(alice.notifications[0]?.id);
  });
  it('makes concurrent duplicate dispatch requests idempotent and rejects retargeting', async () => {
    const id = await definition();
    const results = await Promise.all(Array.from({ length: 6 }, () => dispatch(id, { user_id: 'alice' })));
    expect(results.map(result => result.status)).toEqual([202, 202, 202, 202, 202, 202]);
    expect(await Notification.countDocuments({ notification_id: id })).toBe(1);
    expect((await dispatch(id, { user_id: 'bob' })).status).toBe(409);
    expect((await dispatch(id, { group_id: new mongoose.Types.ObjectId().toString() })).status).toBe(400);
  });
  it('recovers partially persisted fan-out after a service restart with the original snapshot', async () => {
    const id = await definition('General');
    const expiry = new Date(Date.now() + 60000);
    await NotificationType.updateOne({ _id: id }, { $set: {
      dispatch_state: 'Dispatching', target_key: 'General', recipient_ids: ['alice', 'bob'],
      dispatched_at: new Date(), expires_at: expiry,
    } });
    await Notification.create({ notification_id: id, user_id: 'alice', expires_at: expiry });
    await runtime.close();
    runtime = createRuntime(config, await createTokenVerifier(config));
    baseUrl = `http://127.0.0.1:${await runtime.listen(0)}`;
    await eventually(() => Notification.countDocuments({ notification_id: id }).then(n => n === 2));
    expect((await NotificationType.findById(id))?.recipient_ids).toEqual(['alice', 'bob']);
    expect((await NotificationType.findById(id))?.dispatch_state).toBe('Dispatched');
  });
});

describe('General definitions with a supplied recipient list', () => {
  it('delivers to listed online/offline users, deduplicates tabs and IDs, and excludes an unlisted online user', async () => {
    const alice = await connect(aliceToken);
    const aliceTab = await connect(aliceToken);
    const outsider = await connect(await tokenFor('carol'));
    const id = await definition('General', 60, adminToken, ['alice', 'bob', 'alice']);
    const stored = await NotificationType.findById(id);
    expect(stored?.users_list).toEqual(['alice', 'bob']);
    expect(await Notification.countDocuments({ notification_id: id })).toBe(0); // creation only defines the audience
    const result = await dispatch(id, {});
    expect(result.status).toBe(202);
    expect(result.body.data.targeted_count).toBe(2);
    expect(result.body.data.persisted_count).toBe(2);
    await eventually(() => Notification.exists({ notification_id: id, user_id: 'alice', is_sent: true }).then(Boolean));
    await eventually(() => aliceTab.notifications.some(item => item.notification_id === id));
    expect(alice.notifications[0]?.id).toBe(aliceTab.notifications[0]?.id);
    expect((await Notification.findOne({ notification_id: id, user_id: 'bob' }))?.is_sent).toBe(false);
    expect(outsider.notifications).toHaveLength(0);
    expect(await Notification.countDocuments({ notification_id: id, user_id: 'carol' })).toBe(0);
    const bob = await connect(bobToken);
    await eventually(() => bob.notifications.some(item => item.notification_id === id));
    await eventually(() => Notification.exists({ notification_id: id, user_id: 'bob', is_sent: true }).then(Boolean));
    expect(await Notification.countDocuments({ notification_id: id })).toBe(2);
  });
  it('persists all listed users when everybody is offline and does not add an unlisted later arrival', async () => {
    const id = await definition('General', 60, adminToken, ['alice', 'bob']);
    expect(runtime.delivery.onlineUserIds()).toEqual([]);
    const result = await dispatch(id, {});
    expect(result.body.data.targeted_count).toBe(2);
    expect(await Notification.countDocuments({ notification_id: id, is_sent: false })).toBe(2);
    const carol = await connect(await tokenFor('carol'));
    await runtime.tick();
    expect(carol.notifications).toHaveLength(0);
    expect(await Notification.countDocuments({ notification_id: id, user_id: 'carol' })).toBe(0);
    const alice = await connect(aliceToken);
    await eventually(() => alice.notifications.some(item => item.notification_id === id));
  });
  it('retains the configured audience across a restart and preserves assigned records on retry', async () => {
    const id = await definition('General', 60, adminToken, ['alice', 'bob']);
    await runtime.close();
    runtime = createRuntime(config, await createTokenVerifier(config));
    baseUrl = `http://127.0.0.1:${await runtime.listen(0)}`;
    await connect(await tokenFor('carol'));
    expect((await dispatch(id, {})).body.data.targeted_count).toBe(2);
    const idsBefore = (await Notification.find({ notification_id: id }).sort({ user_id: 1 })).map(row => String(row._id));
    const expiryBefore = (await NotificationType.findById(id))?.expires_at;
    await connect(aliceToken);
    const again = await dispatch(id, {});
    expect(again.body.data.users_list).toEqual(['alice', 'bob']);
    expect(again.body.data.targeted_count).toBe(2);
    expect((await Notification.find({ notification_id: id }).sort({ user_id: 1 })).map(row => String(row._id))).toEqual(idsBefore);
    expect((await NotificationType.findById(id))?.expires_at).toEqual(expiryBefore);
    const listed = await request(runtime.app).get('/api/notification-types').set(authorized(adminToken));
    expect(listed.body.data.find((item: { id: string }) => item.id === id).users_list).toEqual(['alice', 'bob']);
  });
  it('expires offline General assignments before they can be replayed', async () => {
    const id = await definition('General', 1, adminToken, ['alice']);
    const result = await dispatch(id, {});
    await eventually(() => Date.now() >= Date.parse(result.body.data.expires_at));
    const alice = await connect(aliceToken); await runtime.tick();
    expect(alice.notifications).toHaveLength(0);
    const inbox = await request(runtime.app).get('/api/notifications').set(authorized(aliceToken));
    expect(inbox.body.data).toEqual([]);
    expect(inbox.body.unread_count).toBe(0);
    expect((await Notification.findOne({ notification_id: id }))?.is_sent).toBe(false);
  });
  it('rejects empty/malformed lists and users_list on other notification types', async () => {
    const base = { description: 'x', title: 'x', message: 'x', expiration_time: 60, type: 'General' };
    for (const users_list of [[], null, 'alice', [''], [' alice'], ['a'.repeat(129)], ['bob\n'], Array(10001).fill('alice')]) {
      expect((await request(runtime.app).post('/api/notification-types').set(authorized(adminToken)).send({ ...base, users_list })).status).toBe(400);
    }
    for (const type of ['Individual', 'Group']) {
      expect((await request(runtime.app).post('/api/notification-types').set(authorized(adminToken)).send({ ...base, type, users_list: ['alice'] })).status).toBe(400);
    }
    expect(await NotificationType.countDocuments()).toBe(0);
  });
  it('enforces MAX_RECIPIENTS at creation after deduplicating the supplied list', async () => {
    const previousMaximum = config.MAX_RECIPIENTS;
    config.MAX_RECIPIENTS = 1;
    try {
      const body = { description: 'x', title: 'x', message: 'x', expiration_time: 60, type: 'General' };
      const tooLarge = await request(runtime.app).post('/api/notification-types').set(authorized(adminToken)).send({ ...body, users_list: ['alice', 'bob'] });
      expect(tooLarge.status).toBe(413); expect(tooLarge.body.error.code).toBe('TOO_MANY_RECIPIENTS');
      const deduplicated = await request(runtime.app).post('/api/notification-types').set(authorized(adminToken)).send({ ...body, users_list: ['alice', 'alice'] });
      expect(deduplicated.status).toBe(201); expect(deduplicated.body.data.users_list).toEqual(['alice']);
    } finally { config.MAX_RECIPIENTS = previousMaximum; }
  });
  it('still requires broadcast permission when a General definition specifies users', async () => {
    const sender = await tokenFor('sender', ['notifications:write', 'notifications:send']);
    const id = await definition('General', 60, sender, ['alice']);
    expect((await dispatch(id, {}, sender)).status).toBe(403);
    expect(await Notification.countDocuments({ notification_id: id })).toBe(0);
  });
  it('rejects dispatch-time audience overrides so only the creation-time list is used', async () => {
    const id = await definition('General', 60, adminToken, ['alice']);
    expect((await dispatch(id, { users_list: ['bob'] })).status).toBe(400);
    expect((await NotificationType.findById(id))?.dispatch_state).toBe('Draft');
    expect((await dispatch(id, {})).body.data.targeted_count).toBe(1);
    expect((await Notification.find({ notification_id: id })).map(row => row.user_id)).toEqual(['alice']);
  });
});

describe('viewed state and expiration', () => {
  it('restricts REST and socket viewed mutations to the recipient and synchronizes tabs', async () => {
    const alice = await connect(aliceToken); const tab = await connect(aliceToken); const bob = await connect(bobToken);
    const id = await definition(); await dispatch(id, { user_id: 'alice' });
    await eventually(() => alice.notifications.length === 1);
    const recipientId = alice.notifications[0]!.id;
    expect((await request(runtime.app).patch(`/api/notifications/${recipientId}/viewed`).set(authorized(bobToken)).send({})).status).toBe(404);
    const denied = await bob.socket.timeout(1000).emitWithAck('notification:view', { id: recipientId });
    expect(denied.ok).toBe(false);
    const viewed = await alice.socket.timeout(1000).emitWithAck('notification:view', { id: recipientId });
    expect(viewed.ok).toBe(true);
    await eventually(() => tab.states.some(state => state.id === recipientId && state.is_viewed));
    const second = await request(runtime.app).patch(`/api/notifications/${recipientId}/viewed`).set(authorized(aliceToken)).send({});
    expect(second.status).toBe(200);
    const unread = await request(runtime.app).get('/api/notifications/unread-count').set(authorized(aliceToken));
    expect(unread.body.data.unread_count).toBe(0);
    const bobInbox = await request(runtime.app).get('/api/notifications').set(authorized(bobToken));
    expect(bobInbox.body.data).toEqual([]);
  });
  it('never emits or lists expired notifications and rejects expired viewed mutations', async () => {
    const id = await definition(); await dispatch(id, { user_id: 'alice' });
    const row = (await Notification.findOne({ notification_id: id }))!;
    await Notification.updateOne({ _id: row._id }, { $set: { expires_at: new Date(Date.now() - 1) } });
    const alice = await connect(aliceToken); await runtime.tick();
    expect(alice.notifications).toHaveLength(0);
    const inbox = await request(runtime.app).get('/api/notifications').set(authorized(aliceToken));
    expect(inbox.body.data).toEqual([]); expect(inbox.body.unread_count).toBe(0);
    expect((await request(runtime.app).patch(`/api/notifications/${row._id}/viewed`).set(authorized(aliceToken)).send({})).status).toBe(404);
  });
  it('disconnects authenticated sockets when their access token expires', async () => {
    const shortLived = await tokenFor('temporary', [], 2);
    const client = await connect(shortLived);
    let expired = false; client.socket.on('auth:expired', () => { expired = true; });
    await eventually(() => !client.socket.connected, 4000);
    expect(expired).toBe(true);
    expect(runtime.delivery.onlineUserIds()).not.toContain('temporary');
  });
  it('has original collections plus browser and Android registrations', async () => {
    const collections = await mongoose.connection.db!.listCollections().toArray();
    expect(collections.map(collection => collection.name).filter(name => !name.startsWith('system.')).sort())
      .toEqual(['Fcm_devices', 'Groups', 'Notification', 'Notification_type', 'Push_subscriptions']);
  });
});


describe('socket-first Web Push fallback', () => {
  const keys = webpush.generateVAPIDKeys();
  const browserKeys = { p256dh: keys.publicKey, auth: Buffer.alloc(16, 1).toString('base64url') };
  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-browser';
  const secret = 'a'.repeat(43);
  let send: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    config.VAPID_PUBLIC_KEY = keys.publicKey;
    config.VAPID_PRIVATE_KEY = keys.privateKey;
    config.VAPID_SUBJECT = 'mailto:test@example.com';
    send = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  });
  afterEach(() => {
    send.mockRestore();
    delete config.VAPID_PUBLIC_KEY; delete config.VAPID_PRIVATE_KEY; delete config.VAPID_SUBJECT;
  });
  const subscribe = (token = aliceToken, binding_secret = secret, url = endpoint) => request(runtime.app)
    .post('/api/push/subscriptions').set(authorized(token)).send({ endpoint: url, binding_secret, keys: browserKeys });
  it('binds subscriptions to token identity and requires proof to transfer between users', async () => {
    expect((await subscribe()).status).toBe(201);
    expect((await subscribe(bobToken, 'b'.repeat(43))).status).toBe(409);
    expect((await subscribe(bobToken)).status).toBe(201);
    expect((await PushSubscription.findOne())?.user_id).toBe('bob');
    expect((await subscribe(aliceToken, secret, 'https://127.0.0.1/internal')).status).toBe(400);
    expect((await request(runtime.app).post('/api/push/subscriptions').send({})).status).toBe(401);
    const deleted = await request(runtime.app).delete('/api/push/subscriptions').set(authorized(bobToken)).send({ endpoint, binding_secret: secret });
    expect(deleted.status).toBe(204); expect(await PushSubscription.countDocuments()).toBe(0);
  });
  it('suppresses push when a connected socket confirms receipt, even with another silent tab', async () => {
    await subscribe(); await connect(aliceToken); await connect(aliceToken, false);
    const id = await definition(); await dispatch(id, { user_id: 'alice' }); await runtime.delivery.pumpUser('alice');
    expect((await Notification.findOne({ notification_id: id }))?.is_sent).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  it('falls back immediately for offline users, stores provider acceptance, and keeps the inbox pending', async () => {
    await subscribe(); const id = await definition(); await dispatch(id, { user_id: 'alice' }); await runtime.delivery.pumpUser('alice');
    expect(send).toHaveBeenCalledTimes(1);
    const row = (await Notification.findOne({ notification_id: id }))!;
    expect(row.push_accepted).toHaveLength(1); expect(row.push_accepted_at).toBeInstanceOf(Date);
    expect(row.is_sent).toBe(false); expect(row.is_viewed).toBe(false);
    const payload = JSON.parse(send.mock.calls[0]![1] as string);
    expect(payload.user_id).toBe('alice'); expect(payload.id).toBe(String(row._id)); expect(payload.message).toBeUndefined();
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0) } });
    await runtime.tick(); expect(send).toHaveBeenCalledTimes(1);
    const alice = await connect(aliceToken);
    await eventually(() => alice.notifications.length === 1);
  });
  it('uses push only after the socket ACK timeout, including wrong receipt IDs', async () => {
    await subscribe(); const alice = await connect(aliceToken, false);
    alice.socket.on('notification:receive', (_item, ack) => {
      expect(send).not.toHaveBeenCalled();
      ack({ ok: true, notificationId: 'wrong' });
    });
    const id = await definition(); await dispatch(id, { user_id: 'alice' }); await runtime.delivery.pumpUser('alice');
    expect(send).toHaveBeenCalledTimes(1);
    expect((await Notification.findOne({ notification_id: id }))?.is_sent).toBe(false);
  });
  it('removes expired subscriptions on 410 and retries transient push failures later', async () => {
    await subscribe(); send.mockRejectedValueOnce({ statusCode: 410 });
    const first = await definition(); await dispatch(first, { user_id: 'alice' }); await runtime.delivery.pumpUser('alice');
    expect(await PushSubscription.countDocuments()).toBe(0);
    await subscribe(); send.mockRejectedValueOnce({ statusCode: 503 });
    const second = await definition(); await dispatch(second, { user_id: 'alice' }); await runtime.delivery.pumpUser('alice');
    const row = (await Notification.findOne({ notification_id: second }))!;
    expect(row.push_accepted).toHaveLength(0); expect(row.push_retry_at!.getTime()).toBeGreaterThan(Date.now());
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0), push_retry_at: new Date(0) } });
    await runtime.tick(); expect((await Notification.findById(row._id))?.push_accepted).toHaveLength(1);
  });
  it('never pushes expired recipients or viewed records', async () => {
    await subscribe(); const id = await definition();
    // Create the assignment without starting delivery.
    const def = (await NotificationType.findById(id))!;
    await Notification.create({ user_id: 'alice', notification_id: def._id, expires_at: new Date(Date.now() - 1) });
    await runtime.tick(); expect(send).not.toHaveBeenCalled();
  });
});


describe('Android FCM, always after socket delivery', () => {
  const install = randomUUID();
  const proof = 'b'.repeat(43);
  const deviceToken = 'android-fixture-token-1234567890';
  let send: ReturnType<typeof vi.fn<FcmSender>>;
  const register = (body: object = {}, token = aliceToken) => request(runtime.app).post('/api/fcm/devices')
    .set(authorized(token)).send({ platform: 'android', installation_id: install, registration_token: deviceToken, binding_secret: proof, ...body });
  const deliver = async (user = 'alice') => {
    const id = await definition();
    expect((await dispatch(id, { user_id: user })).status).toBe(202);
    await runtime.delivery.pumpUser(user);
    return (await Notification.findOne({ notification_id: id }))!;
  };
  beforeEach(async () => {
    await runtime.close();
    config.FCM_ENABLED = true; config.FCM_PROJECT_ID = 'notification-test-project'; config.FCM_ANDROID_PACKAGE_NAME = 'com.test.app';
    send = vi.fn<FcmSender>().mockResolvedValue('projects/notification-test-project/messages/test');
    runtime = createRuntime(config, await createTokenVerifier(config), { fcmSender: send });
    baseUrl = `http://127.0.0.1:${await runtime.listen(0)}`;
  });
  it('registers only Android, uses JWT identity, and never exposes tokens or proof', async () => {
    expect((await register()).status).toBe(201);
    expect((await FcmDevice.findOne())?.user_id).toBe('alice');
    const list = await request(runtime.app).get('/api/fcm/devices').set(authorized(aliceToken));
    expect(list.body.data).toHaveLength(1); expect(JSON.stringify(list.body)).not.toContain(deviceToken); expect(JSON.stringify(list.body)).not.toContain(proof);
    for (const platform of ['ios', 'web', 'Android']) expect((await register({ platform })).status).toBe(400);
    expect((await register({ user_id: 'bob' })).status).toBe(400);
    expect((await register({ registration_token: 'short' })).status).toBe(400);
    expect((await request(runtime.app).post('/api/fcm/devices').send({})).status).toBe(401);
  });
  it('requires installation proof for reassignment and refreshes a token without duplicate devices', async () => {
    await register();
    expect((await register({ binding_secret: 'c'.repeat(43) }, bobToken)).status).toBe(409);
    expect((await register({ registration_token: deviceToken+'-rotated' })).status).toBe(201);
    expect(await FcmDevice.countDocuments()).toBe(1);
    expect((await register({ registration_token: deviceToken+'-rotated' }, bobToken)).status).toBe(201);
    expect((await FcmDevice.findOne())?.user_id).toBe('bob');
    expect((await register({ installation_id: randomUUID(), registration_token: deviceToken+'-rotated' })).status).toBe(409);
    await deliver('alice'); expect(send).not.toHaveBeenCalled();
    await deliver('bob'); expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ token: deviceToken+'-rotated' });
  });
  it('unregisters only the authenticated owner with matching installation proof', async () => {
    await register();
    const remove = (token: string, secret: string) => request(runtime.app).delete(`/api/fcm/devices/${install}`).set(authorized(token)).send({ binding_secret: secret });
    expect((await remove(bobToken, proof)).status).toBe(204); expect(await FcmDevice.countDocuments()).toBe(1);
    expect((await remove(aliceToken, 'z'.repeat(43))).status).toBe(204); expect(await FcmDevice.countDocuments()).toBe(1);
    expect((await remove(aliceToken, proof)).status).toBe(204); expect(await FcmDevice.countDocuments()).toBe(0);
    await deliver(); expect(send).not.toHaveBeenCalled();
  });
  it('suppresses FCM after any valid socket ACK, even with a silent second socket', async () => {
    await register(); await connect(aliceToken); await connect(aliceToken, false);
    const row = await deliver(); expect(row.is_sent).toBe(true); expect(send).not.toHaveBeenCalled();
  });
  it('uses FCM for an offline Android installation with generic content and bounded expiry', async () => {
    await register(); const row = await deliver();
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0]![0];
    expect(message).toMatchObject({ token: deviceToken, notification: { title: 'New notification' }, data: { id: String(row._id), user_id: 'alice' }, android: { restrictedPackageName: 'com.test.app', priority: 'high', notification: { channelId: 'notifications' } } });
    expect(message.android!.ttl).toBeGreaterThan(0); expect(message.android!.ttl).toBeLessThanOrEqual(60000);
    expect(message).not.toHaveProperty('apns'); expect(JSON.stringify(message)).not.toContain('Test body');
    expect(row.fcm_accepted).toHaveLength(1); expect(row.fcm_accepted_at).toBeInstanceOf(Date);
    expect(row.is_sent).toBe(false); expect(row.is_viewed).toBe(false);
    const inbox = await request(runtime.app).get('/api/notifications').set(authorized(aliceToken));
    expect(inbox.body.data[0].fcm_accepted_count).toBe(1);
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0) } });
    await runtime.tick(); expect(send).toHaveBeenCalledTimes(1);
    // Acceptance survives a runtime restart and does not create another provider request.
    await runtime.close(); runtime = createRuntime(config, await createTokenVerifier(config), { fcmSender: send });
    baseUrl = `http://127.0.0.1:${await runtime.listen(0)}`;
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0) } });
    await runtime.tick(); expect(send).toHaveBeenCalledTimes(1);
  });
  it('waits for the socket timeout before using FCM', async () => {
    await register(); const alice = await connect(aliceToken, false);
    alice.socket.on('notification:receive', () => expect(send).not.toHaveBeenCalled());
    const start = Date.now(); await deliver();
    expect(Date.now()-start).toBeGreaterThanOrEqual(config.ACK_TIMEOUT_MS-10);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('ignores invalid socket receipts and falls back only for the assigned user', async () => {
    await register(); const alice = await connect(aliceToken, false);
    alice.socket.on('notification:receive', (_item, ack) => ack({ ok: true, notificationId: 'wrong' }));
    await deliver(); expect(send).toHaveBeenCalledTimes(1);
    await deliver('bob'); expect(send).toHaveBeenCalledTimes(1);
  });
  it('removes invalid/unregistered tokens, but not a freshly rotated token from an old in-flight failure', async () => {
    await register(); send.mockRejectedValueOnce({ code: 'messaging/registration-token-not-registered' });
    await deliver(); expect(await FcmDevice.countDocuments()).toBe(0);
    await register();
    send.mockImplementationOnce(async () => {
      expect((await register({ registration_token: deviceToken+'-new' })).status).toBe(201);
      throw { code: 'messaging/invalid-registration-token' };
    });
    await deliver(); expect(await FcmDevice.countDocuments()).toBe(1);
    expect((await FcmDevice.findOne().select('+registration_token'))?.registration_token).toBe(deviceToken+'-new');
  });
  it('backs off transient errors, preserves valid devices, and retries pending rows', async () => {
    await register(); send.mockRejectedValueOnce({ code: 'messaging/server-unavailable', httpResponse: { headers: { 'retry-after': '120' } } });
    const row = await deliver();
    expect(row.fcm_retry_at!.getTime()).toBeGreaterThanOrEqual(Date.now()+119000);
    expect(row.fcm_accepted).toHaveLength(0); expect(await FcmDevice.countDocuments()).toBe(1);
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0) } });
    await runtime.tick(); expect(send).toHaveBeenCalledTimes(1);
    await FcmDevice.updateMany({}, { $set: { next_attempt_at: new Date(0) } });
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0), fcm_retry_at: new Date(0) } });
    await runtime.tick(); expect(send).toHaveBeenCalledTimes(2);
    expect((await Notification.findById(row._id))?.fcm_accepted).toHaveLength(1);
  });
  it('does not delete tokens for generic invalid-argument failures', async () => {
    await register(); send.mockRejectedValueOnce({ code: 'messaging/invalid-argument' });
    const row = await deliver(); expect(await FcmDevice.countDocuments()).toBe(1); expect(row.fcm_last_error_code).toBe('messaging/invalid-argument');
  });
  it('sends to multiple Android devices and skips accepted devices on partial retries', async () => {
    await register(); await register({ installation_id: randomUUID(), registration_token: deviceToken+'-second' });
    send.mockRejectedValueOnce({ code: 'messaging/server-unavailable' });
    const row = await deliver(); expect(send).toHaveBeenCalledTimes(2); expect(row.fcm_accepted).toHaveLength(1);
    await FcmDevice.updateMany({}, { $set: { next_attempt_at: new Date(0) } });
    await Notification.updateOne({ _id: row._id }, { $set: { next_attempt_at: new Date(0), fcm_retry_at: new Date(0) } });
    await runtime.tick(); expect(send).toHaveBeenCalledTimes(3);
    expect((await Notification.findById(row._id))?.fcm_accepted).toHaveLength(2);
  });
  it('handles browser and Android fallback independently and suppresses both after socket receipt', async () => {
    const vapid = webpush.generateVAPIDKeys();
    config.VAPID_PUBLIC_KEY=vapid.publicKey; config.VAPID_PRIVATE_KEY=vapid.privateKey; config.VAPID_SUBJECT='mailto:test@example.com';
    const push=vi.spyOn(webpush,'sendNotification').mockResolvedValue({statusCode:201,body:'',headers:{}});
    try {
      await PushSubscription.create({user_id:'alice',endpoint:'https://fcm.googleapis.com/fcm/send/mixed',binding_hash:'fixture',keys:{p256dh:vapid.publicKey,auth:Buffer.alloc(16,1).toString('base64url')}});
      await register(); await deliver(); expect(push).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledTimes(1);
      await connect(aliceToken); await deliver(); expect(push).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledTimes(1);
    } finally { push.mockRestore(); delete config.VAPID_PUBLIC_KEY; delete config.VAPID_PRIVATE_KEY; delete config.VAPID_SUBJECT; }
  });
  it('leaves expired and viewed rows without Android fallback', async () => {
    await register(); const id = await definition();
    await Notification.create({user_id:'alice',notification_id:id,expires_at:new Date(Date.now()-1)});
    const viewed=await Notification.create({user_id:'alice',notification_id:await definition(),expires_at:new Date(Date.now()+60000),is_viewed:true});
    await runtime.tick(); expect(send).not.toHaveBeenCalled(); expect((await Notification.findById(viewed._id))?.is_viewed).toBe(true);
  });
  it('keeps socket delivery working when FCM is disabled', async () => {
    await runtime.close(); config.FCM_ENABLED=false;
    runtime=createRuntime(config,await createTokenVerifier(config),{fcmSender:send}); baseUrl=`http://127.0.0.1:${await runtime.listen(0)}`;
    expect((await register()).status).toBe(503);
    await connect(aliceToken); const row=await deliver(); expect(row.is_sent).toBe(true); expect(send).not.toHaveBeenCalled();
  });
  it('implements Retry-After seconds/date and at least one-minute retry intervals', () => {
    expect(fcmRetryDelay({headers:{'retry-after':'120'}},1)).toBeGreaterThanOrEqual(120000);
    expect(fcmRetryDelay({headers:{'retry-after':new Date(Date.now()+180000).toUTCString()}},1)).toBeGreaterThan(178000);
    expect(fcmRetryDelay({},1)).toBeGreaterThanOrEqual(60000);
  });
});

describe('seven-day retention and reuse', () => {
  const DAY = 86400000;
  async function expiredDefinition(type: 'Individual' | 'General' | 'Group' = 'Individual') {
    const id = await definition(type, 60, adminToken, type === 'General' ? ['alice', 'bob'] : undefined);
    if (type === 'Group') {
      const group = await Group.create({Group_Name:'reuse fixture',created_user_id:'sender',users_list:['alice','bob']});
      await dispatch(id,{group_id:String(group._id)});
    } else await dispatch(id, type === 'Individual' ? {user_id:'alice'} : {});
    const expiry = new Date(Date.now()-DAY);
    await NotificationType.updateOne({_id:id},{$set:{expires_at:expiry}});
    await Notification.updateMany({notification_id:id},{$set:{expires_at:expiry,is_sent:true,is_viewed:true}});
    return id;
  }
  it('reuses an expired notification with the previous recipient snapshot and new IDs/state', async () => {
    const id=await expiredDefinition('General');
    const old = await Notification.find({notification_id:id}).lean();
    const result=await request(runtime.app).post(`/api/notification-types/${id}/reuse`).set(authorized(adminToken)).send({expiration_time:3600});
    expect(result.status).toBe(202); const next=result.body.data;
    expect(next.id).not.toBe(id); expect(next.reuse_source_id).toBe(id); expect(next.targeted_count).toBe(2);
    expect(Date.parse(next.expires_at)-Date.now()).toBeGreaterThan(3590000);
    const recipients=await Notification.find({notification_id:next.id}).lean();
    expect(recipients.map(r=>r.user_id).sort()).toEqual(['alice','bob']);
    expect(recipients.every(r=>!r.is_sent&&!r.is_viewed&&r.fcm_accepted.length===0&&r.push_accepted.length===0)).toBe(true);
    expect(recipients.every(r=>old.every(o=>String(o._id)!==String(r._id)))).toBe(true);
    expect((await NotificationType.findById(id))?.expires_at!.getTime()).toBeLessThan(Date.now());
    // A late ACK/view action for the old ID cannot affect the new delivery.
    expect((await request(runtime.app).patch(`/api/notifications/${old[0]!._id}/viewed`).set(authorized(aliceToken)).send({})).status).toBe(404);
  });
  it('accepts replacement users for all original types without adding old recipients', async () => {
    for(const type of ['Individual','Group','General'] as const){
      const id=await expiredDefinition(type);
      const response=await request(runtime.app).post(`/api/notification-types/${id}/reuse`).set(authorized(adminToken)).send({expiration_time:300,users_list:['bob','cary','bob']});
      expect(response.status).toBe(202);expect(response.body.data.type).toBe(type);
      expect(response.body.data.users_list).toEqual(['bob','cary']);
      expect((await Notification.find({notification_id:response.body.data.id})).map(r=>r.user_id).sort()).toEqual(['bob','cary']);
    }
  });
  it('requires creator access and sending/broadcast permissions', async () => {
    const id=await expiredDefinition('General');
    const body={expiration_time:300};
    expect((await request(runtime.app).post(`/api/notification-types/${id}/reuse`).set(authorized(await tokenFor('outsider',scopes))).send(body)).status).toBe(403);
    expect((await request(runtime.app).post(`/api/notification-types/${id}/reuse`).set(authorized(await tokenFor('sender',['notifications:write','notifications:send']))).send(body)).status).toBe(403);
    expect((await request(runtime.app).post(`/api/notification-types/${id}/reuse`).send(body)).status).toBe(401);
  });
  it('rejects active/draft sources, invalid expiry and audiences, and closed reuse windows', async () => {
    const draft=await definition();
    const call=(id:string,body:object)=>request(runtime.app).post(`/api/notification-types/${id}/reuse`).set(authorized(adminToken)).send(body);
    expect((await call(draft,{expiration_time:60})).status).toBe(409);
    await dispatch(draft,{user_id:'alice'});expect((await call(draft,{expiration_time:60})).status).toBe(409);
    const id=await expiredDefinition();
    for(const body of [{expiration_time:0},{expiration_time:2592001},{expiration_time:60,users_list:[]},{expiration_time:60,user_id:'bob'}])expect((await call(id,body)).status).toBe(400);
    await NotificationType.updateOne({_id:id},{$set:{expires_at:new Date(Date.now()-8*DAY)}});
    expect([404,410]).toContain((await call(id,{expiration_time:60})).status);
  });
  it('lists retained expired definitions for their creator and fetches active content only for recipients', async () => {
    const id=await expiredDefinition();
    const list=await request(runtime.app).get('/api/notification-types?status=expired').set(authorized(adminToken));
    expect(list.body.data.some((r:{id:string,is_expired:boolean})=>r.id===id&&r.is_expired)).toBe(true);
    const active=await definition();await dispatch(active,{user_id:'alice'});
    const row=(await Notification.findOne({notification_id:active}))!;
    const content=await request(runtime.app).get(`/api/notifications/${row._id}`).set(authorized(aliceToken));
    expect(content.status).toBe(200);expect(content.body.data.message).toBe('Test body');expect(content.headers['cache-control']).toBe('no-store');
    expect((await request(runtime.app).get(`/api/notifications/${row._id}`).set(authorized(bobToken))).status).toBe(404);
  });
  it('uses database TTL indexes to delete both definitions and recipient rows after expiry plus seven days', async () => {
    const id=await expiredDefinition();
    await NotificationType.updateOne({_id:id},{$set:{expires_at:new Date(Date.now()-8*DAY)}});
    await Notification.updateMany({notification_id:id},{$set:{expires_at:new Date(Date.now()-8*DAY)}});
    const retained=await expiredDefinition();
    const defIndex=(await NotificationType.collection.indexes()).find(i=>i.name==='expired_definition_retention');
    expect(defIndex?.expireAfterSeconds).toBe(604800);
    expect((await Notification.collection.indexes()).find(i=>i.name==='expired_notification_retention')?.expireAfterSeconds).toBe(604800);
    await eventually(async()=>!await NotificationType.exists({_id:id})&&!await Notification.exists({notification_id:id}),6000);
    expect(await NotificationType.exists({_id:retained})).toBeTruthy();
    expect(await Notification.exists({notification_id:retained})).toBeTruthy();
  });
});

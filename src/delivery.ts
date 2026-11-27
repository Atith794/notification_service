import { randomUUID } from 'node:crypto';
import type { AndroidFcmService } from './fcm.js';
import { Server, type Socket } from 'socket.io';
import { ZodError } from 'zod';
import type { ClientEvents, ServerEvents, SocketData, ReceiptAck } from './contracts.js';
import type { Config } from './config.js';
import type { VerifyToken } from './auth.js';
import { isActive } from './auth.js';
import { AppError } from './errors.js';
import { Notification, NotificationType } from './models.js';
import { sendPushFallback } from './push.js';
import { notificationPayload, statePayload } from './serializers.js';
import { objectId, viewBody } from './validation.js';

export type NotificationServer = Server<ClientEvents, ServerEvents, Record<string, never>, SocketData>;
type NotificationSocket = Socket<ClientEvents, ServerEvents, Record<string, never>, SocketData>;
export const userRoom = (id: string) => `user:${id}`;

export class DeliveryService {
  private activePumps = 0;
  private waitingPumps: (() => void)[] = [];
  private pumping = new Map<string, Promise<void>>();
  constructor(public io: NotificationServer, private config: Config, verify: VerifyToken, private fcm?: AndroidFcmService) {
    io.use(async (socket, next) => {
      try {
        socket.data.principal = await verify(socket.handshake.auth?.token);
        next();
      } catch (error) {
        const failure = error as AppError;
        const denied = new Error(failure.message) as Error & { data: { code: string } };
        denied.data = { code: failure.code ?? 'TOKEN_INVALID' };
        next(denied);
      }
    });
    io.on('connection', socket => { void this.onConnection(socket).catch(() => socket.disconnect(true)); });
  }

  onlineUserIds(): string[] {
    return [...new Set([...this.io.sockets.sockets.values()]
      .filter(s => s.connected && isActive(s.data.principal)).map(s => s.data.principal.userId))];
  }
  private socketsFor(userId: string): NotificationSocket[] {
    const members = this.io.sockets.adapter.rooms.get(userRoom(userId));
    return [...(members ?? [])].map(id => this.io.sockets.sockets.get(id))
      .filter((s): s is NotificationSocket => Boolean(s?.connected && isActive(s.data.principal)));
  }
  private expire(socket: NotificationSocket): void {
    socket.emit('auth:expired');
    socket.disconnect(true);
  }
  private async onConnection(socket: NotificationSocket): Promise<void> {
    if (!isActive(socket.data.principal)) return this.expire(socket);
    const { userId, expiresAt } = socket.data.principal;
    await socket.join(userRoom(userId)); // There is deliberately no client-controlled join event.

    // Re-arm for long-lived tokens rather than overflowing Node's maximum timeout.
    let expiryTimer: NodeJS.Timeout;
    const armExpiry = () => {
      const remaining = expiresAt * 1000 - Date.now();
      if (remaining <= 0) return this.expire(socket);
      expiryTimer = setTimeout(armExpiry, Math.min(remaining, 2_147_483_647));
      expiryTimer.unref();
    };
    armExpiry();
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    let windowStart = Date.now();
    let packetCount = 0;
    socket.use((_packet, next) => {
      if (!isActive(socket.data.principal)) {
        this.expire(socket);
        return next(new Error('TOKEN_EXPIRED'));
      }
      if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); packetCount = 0; }
      if (++packetCount > 60) { socket.disconnect(true); return; }
      next();
    });
    socket.on('notification:view', async (input, ack) => {
      if (typeof ack !== 'function') return;
      try {
        const { id } = viewBody.parse(input);
        ack({ ok: true, data: await this.markViewed(userId, id) });
      } catch (error) {
        const failure = error instanceof AppError ? error
          : new AppError(error instanceof ZodError ? 400 : 500,
            error instanceof ZodError ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR', 'Could not mark notification as viewed');
        ack({ ok: false, error: { code: failure.code, message: failure.message } });
      }
    });
    socket.emit('session:ready', { user_id: userId, expires_at: new Date(expiresAt * 1000).toISOString() });
    await this.pumpUser(userId);
  }

  private broadcastState(userId: string, state: ReturnType<typeof statePayload>): void {
    for (const socket of this.socketsFor(userId)) socket.emit('notification:state', state);
  }

  async markViewed(userId: string, id: string) {
    objectId.parse(id);
    const filter = { _id: id, user_id: userId, expires_at: { $gt: new Date() } };
    let row = await Notification.findOneAndUpdate({ ...filter, is_viewed: false },
      { $set: { is_viewed: true, viewed_at: new Date() } }, { returnDocument: 'after' });
    row ??= await Notification.findOne(filter);
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Notification does not exist or has expired');
    const state = statePayload(row);
    this.broadcastState(userId, state);
    return state;
  }

  private async recordReceipt(socket: NotificationSocket, id: string, receipt: ReceiptAck): Promise<void> {
    if (!socket.connected || !isActive(socket.data.principal)
      || receipt?.ok !== true || receipt.notificationId !== id) return;
    const row = await Notification.findOneAndUpdate({
      _id: id, user_id: socket.data.principal.userId, is_sent: false, expires_at: { $gt: new Date() },
    }, { $set: { is_sent: true, sent_at: new Date() } }, { returnDocument: 'after' });
    if (row) this.broadcastState(row.user_id, statePayload(row));
  }

  pumpUser(userId: string): Promise<void> {
    const existing = this.pumping.get(userId);
    if (existing) return existing;
    const promise = this.withSlot(userId).finally(() => this.pumping.delete(userId));
    this.pumping.set(userId, promise);
    return promise;
  }

  private async withSlot(userId: string): Promise<void> {
    if (this.activePumps >= 10) await new Promise<void>(resolve => this.waitingPumps.push(resolve));
    else this.activePumps++;
    try { await this.deliverPending(userId); }
    finally {
      const next = this.waitingPumps.shift();
      if (next) next(); else this.activePumps--;
    }
  }

  private async deliverPending(userId: string): Promise<void> {
    const candidates = await Notification.find({
      user_id: userId, is_sent: false, expires_at: { $gt: new Date() }, next_attempt_at: { $lte: new Date() },
    }).sort({ next_attempt_at: 1, _id: 1 }).limit(100).select('_id').lean();
    for (const candidate of candidates) {
      const now = new Date();
      const leaseOwner = randomUUID();
      const row = await Notification.findOneAndUpdate({
        _id: candidate._id, user_id: userId, is_sent: false,
        expires_at: { $gt: now }, next_attempt_at: { $lte: now },
        $or: [{ delivery_lease_until: { $exists: false } }, { delivery_lease_until: { $lte: now } }],
      }, {
        $inc: { attempts: 1 },
        $set: { delivery_lease_owner: leaseOwner, delivery_lease_until: new Date(now.getTime() + 120000), next_attempt_at: new Date(now.getTime() + Math.max(this.config.RETRY_INTERVAL_MS, this.config.ACK_TIMEOUT_MS + 100)) },
      }, { returnDocument: 'after' });
      if (!row) continue;
      const heartbeat = setInterval(() => {
        void Notification.updateOne({ _id: row._id, delivery_lease_owner: leaseOwner },
          { $set: { delivery_lease_until: new Date(Date.now() + 120000) } })
          .catch(() => console.error('Delivery lease heartbeat failed'));
      }, 30000);
      heartbeat.unref();
      try {
        const definition = await NotificationType.findById(row.notification_id).lean();
        if (!definition || row.expires_at.getTime() <= Date.now()) continue;
        const payload = notificationPayload(row, definition);
        // Wait independently for all tabs. Any valid persisted ACK suppresses fallback.
        await Promise.all(this.socketsFor(userId).map(socket => new Promise<void>(resolve => {
          socket.timeout(this.config.ACK_TIMEOUT_MS).emit('notification:receive', payload, (error, receipt) => {
            if (error) return resolve();
            void this.recordReceipt(socket, payload.id, receipt)
              .catch(() => { console.error('Receipt persistence failed; delivery will retry'); })
              .finally(resolve);
          });
        })));
        const latest = await Notification.findById(row._id).lean();
        if (latest && !latest.is_sent) {
          // Both channels are fallbacks for registered destinations; they never precede socket ACK checks.
          // Settle independently so one provider failure cannot prevent the other destination type.
          await Promise.allSettled([
            sendPushFallback(this.config, latest),
            this.fcm?.sendFallback(latest) ?? Promise.resolve(),
          ]).then(results => {
            if (results.some(result => result.status === 'rejected')) console.error('Fallback persistence failed; worker will retry');
          });
        }
      } finally {
        clearInterval(heartbeat);
        await Notification.updateOne({ _id: row._id, delivery_lease_owner: leaseOwner }, { $unset: { delivery_lease_until: 1, delivery_lease_owner: 1 } });
      }
    }
  }

  async pumpOnlineUsers(): Promise<void> {
    const users = await Notification.distinct('user_id', {
      is_sent: false, expires_at: { $gt: new Date() }, next_attempt_at: { $lte: new Date() },
    });
    // Include offline recipients; their subscriptions are the fallback channel.
    await Promise.all(users.map(userId => this.pumpUser(userId)));
  }
  async drain(): Promise<void> { await Promise.allSettled(this.pumping.values()); }
}

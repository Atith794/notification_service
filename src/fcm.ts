import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { applicationDefault, deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type Message } from 'firebase-admin/messaging';
import type { Config } from './config.js';
import { principal } from './auth.js';
import { AppError } from './errors.js';
import { FcmDevice, Notification, type RecipientNotification } from './models.js';

export type FcmSender = (message: Message) => Promise<string>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const installationId = z.string().uuid();
const bindingSecret = z.string().regex(/^[A-Za-z0-9_-]{43,64}$/);
const deviceBody = z.object({
  platform: z.literal('android'), // No iOS FCM enrollment in this phase.
  installation_id: installationId,
  registration_token: z.string().min(20).max(4096).regex(/^[A-Za-z0-9_:\-]+$/),
  binding_secret: bindingSecret,
}).strict();

// Admin SDK versions expose HTTP headers differently. Respect Retry-After when available.
export function fcmRetryDelay(error: unknown, attempts: number, now = Date.now()): number {
  const e = error as { httpResponse?: { headers?: Record<string, string> }; response?: { headers?: Record<string, string> }; headers?: Record<string, string> };
  const headers = e?.httpResponse?.headers ?? e?.response?.headers ?? e?.headers;
  const value = headers?.['retry-after'] ?? headers?.['Retry-After'];
  const numeric = value !== undefined && /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : NaN;
  const date = value ? Date.parse(value) - now : NaN;
  const advised = Number.isFinite(numeric) ? numeric : Number.isFinite(date) ? Math.max(0, date) : 0;
  const backoff = Math.min(3600000, 60000 * 2 ** Math.min(Math.max(0, attempts - 1), 6));
  return Math.max(advised, backoff) + Math.floor(Math.random() * 6000);
}
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && /^[a-z-]+\/[a-z-]+$/.test(code) ? code : 'messaging/unknown-error';
}
const invalidTokenCodes = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

export class AndroidFcmService {
  private app?: App;
  private sender?: FcmSender;
  private projectBlockedUntil = 0;
  readonly enabled: boolean;

  constructor(private config: Config, sender?: FcmSender) {
    this.enabled = config.FCM_ENABLED === true;
    if (!this.enabled) return;
    if (!config.FCM_PROJECT_ID || !config.FCM_ANDROID_PACKAGE_NAME) {
      throw new Error('FCM requires FCM_PROJECT_ID and FCM_ANDROID_PACKAGE_NAME');
    }
    if (sender) this.sender = sender;
    else {
      // ADC uses a workload identity on Google Cloud, or GOOGLE_APPLICATION_CREDENTIALS elsewhere.
      // This is separate from the existing application's JWT authentication.
      this.app = initializeApp({ credential: applicationDefault(), projectId: config.FCM_PROJECT_ID }, `android-notifications-${randomUUID()}`);
      this.sender = message => getMessaging(this.app!).send(message);
    }
  }

  routes(): Router {
    const router = Router();
    router.get('/fcm/config', (_req, res) => res.json({ data: {
      enabled: this.enabled, platforms: ['android'],
      android_package_name: this.config.FCM_ANDROID_PACKAGE_NAME ?? null,
      channel_id: this.config.FCM_ANDROID_CHANNEL_ID ?? 'notifications',
    } }));
    router.post('/fcm/devices', async (req, res) => {
      if (!this.enabled) throw new AppError(503, 'FCM_DISABLED', 'Enable and configure Android FCM on the server first');
      const body = deviceBody.parse(req.body);
      const userId = principal(req).userId;
      const proof = hash(body.binding_secret);
      const tokenHash = hash(body.registration_token);
      const existing = await FcmDevice.findOne({ installation_id: body.installation_id }).select('+binding_hash').lean();
      if (existing && existing.binding_hash !== proof) {
        throw new AppError(409, 'DEVICE_BOUND', 'Installation binding proof does not match');
      }
      if ((!existing || existing.user_id !== userId) && await FcmDevice.countDocuments({ user_id: userId }) >= 10) {
        throw new AppError(409, 'DEVICE_LIMIT', 'Remove an old Android installation before adding another');
      }
      try {
        const row = await FcmDevice.findOneAndUpdate({ installation_id: body.installation_id, binding_hash: proof }, {
          $set: {
            user_id: userId, platform: 'android', registration_token: body.registration_token, token_hash: tokenHash,
            // Re-registering an unchanged token must not bypass a provider cooldown.
            ...(!existing || existing.token_hash !== tokenHash ? { next_attempt_at: new Date() } : {}),
          },
          $setOnInsert: { binding_hash: proof },
        }, { upsert: true, returnDocument: 'after', runValidators: true });
        res.status(201).json({ data: { id: String(row!._id), installation_id: body.installation_id, platform: 'android', registered: true } });
      } catch (error) {
        if ((error as { code?: number }).code === 11000) throw new AppError(409, 'DEVICE_CONFLICT', 'Token or installation already belongs to another binding');
        throw error;
      }
    });
    router.get('/fcm/devices', async (req, res) => {
      const rows = await FcmDevice.find({ user_id: principal(req).userId, platform: 'android' }).sort({ updatedAt: -1 }).limit(10).lean();
      res.json({ data: rows.map(row => ({ id: String(row._id), installation_id: row.installation_id, platform: row.platform, updated_at: row.updatedAt.toISOString() })) });
    });
    router.delete('/fcm/devices/:installationId', async (req, res) => {
      const id = installationId.parse(req.params.installationId);
      const body = z.object({ binding_secret: bindingSecret }).strict().parse(req.body);
      await FcmDevice.deleteOne({ installation_id: id, user_id: principal(req).userId, binding_hash: hash(body.binding_secret) });
      res.status(204).end();
    });
    return router;
  }

  async sendFallback(row: RecipientNotification): Promise<void> {
    if (!this.enabled || !this.sender || row.is_sent || row.is_viewed || row.expires_at.getTime() <= Date.now()
      || (row.fcm_retry_at && row.fcm_retry_at.getTime() > Date.now()) || this.projectBlockedUntil > Date.now()) return;
    const devices = await FcmDevice.find({ user_id: row.user_id, platform: 'android', next_attempt_at: { $lte: new Date() } })
      .select('+registration_token').limit(10).lean();
    if (!devices.length) return;
    const updated = await Notification.findOneAndUpdate({ _id: row._id, is_sent: false, is_viewed: false, expires_at: { $gt: new Date() } },
      { $inc: { fcm_attempts: 1 } }, { returnDocument: 'after' }).lean();
    if (!updated) return;
    for (const device of devices) {
      const current = await Notification.findById(row._id).lean();
      if (!current || current.is_sent || current.is_viewed || current.expires_at.getTime() <= Date.now()
        || this.projectBlockedUntil > Date.now()
        || (row.delivery_lease_owner && row.delivery_lease_owner !== current.delivery_lease_owner)) return;
      if ((current.fcm_accepted ?? []).includes(String(device._id))) continue;
      // Don't send to a token that rotated or a device which switched accounts while waiting for socket ACKs.
      if (!await FcmDevice.exists({ _id: device._id, user_id: row.user_id, platform: 'android', token_hash: device.token_hash })) continue;
      const message: Message = {
        token: device.registration_token,
        // Keep lock-screen content generic. Full content remains in the authenticated inbox.
        notification: { title: 'New notification', body: 'Open the app to view your notification.' },
        data: {
          id: String(row._id), notification_id: String(row.notification_id), user_id: row.user_id,
          expires_at: row.expires_at.toISOString(),
        },
        android: {
          priority: 'high', restrictedPackageName: this.config.FCM_ANDROID_PACKAGE_NAME!,
          ttl: Math.min(2419200000, Math.max(0, row.expires_at.getTime() - Date.now())),
          notification: {
            channelId: this.config.FCM_ANDROID_CHANNEL_ID ?? 'notifications',
            tag: `notification-${row._id}`, visibility: 'private',
          },
        },
        // No APNs payload or iOS device enrollment is implemented.
      };
      try {
        await this.sender(message);
      } catch (error) {
        const code = errorCode(error);
        console.error('Android FCM attempt failed', code); // Never log registration tokens/credentials/payloads.
        if (invalidTokenCodes.has(code)) {
          // Compare token hash too: an old send must never delete a newly refreshed registration.
          await FcmDevice.deleteOne({ _id: device._id, token_hash: device.token_hash, user_id: row.user_id });
          await Notification.updateOne({ _id: row._id }, { $set: { fcm_last_error_code: code } });
          continue;
        }
        const retryAt = new Date(Date.now() + fcmRetryDelay(error, updated.fcm_attempts ?? 1));
        await FcmDevice.updateOne({ _id: device._id, token_hash: device.token_hash, user_id: row.user_id }, { $max: { next_attempt_at: retryAt } });
        await Notification.updateOne({ _id: row._id }, { $max: { fcm_retry_at: retryAt }, $set: { fcm_last_error_code: code } });
        if (['messaging/message-rate-exceeded', 'messaging/quota-exceeded', 'messaging/mismatched-credential', 'messaging/authentication-error'].includes(code)) {
          this.projectBlockedUntil = Math.max(this.projectBlockedUntil, retryAt.getTime());
        }
        // Generic invalid-argument can describe a payload problem: never delete a token based on it.
        continue;
      }
      // Provider acceptance is recorded separately. It never sets is_sent or is_viewed.
      await Notification.updateOne({ _id: row._id }, {
        $addToSet: { fcm_accepted: String(device._id) }, $set: { fcm_accepted_at: new Date() },
      });
    }
  }

  async close(): Promise<void> { if (this.app) await deleteApp(this.app); }
}

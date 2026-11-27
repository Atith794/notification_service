import { createHash } from 'node:crypto';
import webpush from 'web-push';
import { Router } from 'express';
import { z } from 'zod';
import type { Config } from './config.js';
import { PushSubscription, Notification, type RecipientNotification } from './models.js';
import { principal } from './auth.js';
import { AppError } from './errors.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const pushEnabled = (config: Config) => Boolean(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY && config.VAPID_SUBJECT);
const bindingBody = z.object({ endpoint: z.string().url().max(4096), binding_secret: z.string().regex(/^[A-Za-z0-9_-]{43,64}$/) });
const subscriptionBody = bindingBody.extend({
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]+$/).refine(s => { const b = Buffer.from(s, 'base64url'); return b.length === 65 && b[0] === 4; }),
    auth: z.string().regex(/^[A-Za-z0-9_-]+$/).refine(s => Buffer.from(s, 'base64url').length === 16),
  }).strict(),
}).strict();

export function pushRoutes(config: Config): Router {
  const router = Router();
  router.get('/push/config', (_req, res) => res.json({ data: { enabled: pushEnabled(config), public_key: config.VAPID_PUBLIC_KEY ?? null } }));
  router.post('/push/subscriptions', async (req, res) => {
    if (!pushEnabled(config)) throw new AppError(503, 'PUSH_DISABLED', 'Configure VAPID keys first');
    const body = subscriptionBody.parse(req.body);
    const endpoint = new URL(body.endpoint);
    const hosts = (config.PUSH_ENDPOINT_HOSTS ?? 'fcm.googleapis.com,updates.push.services.mozilla.com,web.push.apple.com').split(',').map(s => s.trim());
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password || endpoint.hash || !hosts.includes(endpoint.hostname)) {
      throw new AppError(400, 'INVALID_PUSH_ENDPOINT', 'Endpoint must belong to a configured browser push host');
    }
    const userId = principal(req).userId;
    const bindingHash = hash(body.binding_secret);
    const existing = await PushSubscription.findOne({ endpoint: body.endpoint });
    if (existing && existing.binding_hash !== bindingHash) throw new AppError(409, 'SUBSCRIPTION_BOUND', 'Browser binding proof does not match');
    if ((!existing || existing.user_id !== userId) && await PushSubscription.countDocuments({ user_id: userId }) >= 10) {
      throw new AppError(409, 'SUBSCRIPTION_LIMIT', 'Remove an old browser subscription first');
    }
    // An endpoint cannot be reassigned by another account without browser-held binding proof.
    try {
      await PushSubscription.findOneAndUpdate({ endpoint: body.endpoint, binding_hash: bindingHash },
        { $set: { user_id: userId, keys: body.keys }, $setOnInsert: { binding_hash: bindingHash } }, { upsert: true, runValidators: true });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new AppError(409, 'SUBSCRIPTION_BOUND', 'Subscription changed concurrently; retry');
      throw error;
    }
    res.status(201).json({ data: { registered: true } });
  });
  router.delete('/push/subscriptions', async (req, res) => {
    const body = bindingBody.strict().parse(req.body);
    await PushSubscription.deleteOne({ endpoint: body.endpoint, binding_hash: hash(body.binding_secret), user_id: principal(req).userId });
    res.status(204).end();
  });
  return router;
}

export async function sendPushFallback(config: Config, row: RecipientNotification): Promise<void> {
  if (!pushEnabled(config) || row.is_viewed || row.expires_at.getTime() <= Date.now() || (row.push_retry_at && row.push_retry_at.getTime() > Date.now())) return;
  const subscriptions = await PushSubscription.find({ user_id: row.user_id }).limit(10).lean();
  let failed = false;
  for (const sub of subscriptions) {
    const key = hash(sub.endpoint);
    const current = await Notification.findById(row._id).lean();
    if (!current || current.is_sent || current.is_viewed || current.expires_at.getTime() <= Date.now()) return;
    if ((current.push_accepted ?? []).includes(key)) continue;
    // Re-check ownership before sending, since this browser may have switched accounts.
    if (!await PushSubscription.exists({ _id: sub._id, user_id: row.user_id })) continue;
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.keys!.p256dh!, auth: sub.keys!.auth! } }, JSON.stringify({
        id: String(row._id), user_id: row.user_id, expires_at: row.expires_at.toISOString(),
      }), {
        vapidDetails: { subject: config.VAPID_SUBJECT!, publicKey: config.VAPID_PUBLIC_KEY!, privateKey: config.VAPID_PRIVATE_KEY! },
        TTL: Math.max(0, Math.floor((row.expires_at.getTime() - Date.now()) / 1000)),
        timeout: 5000, topic: String(row._id), urgency: 'normal',
      });
      // Provider acceptance is NOT a browser receipt and does NOT set is_sent/is_viewed.
      await Notification.updateOne({ _id: row._id }, { $addToSet: { push_accepted: key }, $set: { push_accepted_at: new Date() } });
    } catch (error) {
      const code = (error as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await PushSubscription.deleteOne({ _id: sub._id, user_id: row.user_id });
      else { failed = true; console.error('Web Push attempt failed; will retry', code ?? 'network'); }
    }
  }
  if (failed) await Notification.updateOne({ _id: row._id }, { $set: { push_retry_at: new Date(Date.now() + Math.min(300000, 10000 * 2 ** Math.min(row.attempts, 5))) } });
}

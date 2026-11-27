import { Router } from 'express';
import { z } from 'zod';
import { NotificationType, Notification, Group } from './models.js';
import { principal, requireOwner, requireScope } from './auth.js';
import { AppError } from './errors.js';
import { definitionBody, objectId, createGroupBody, membershipBody, pageQuery, inboxQuery, userId } from './validation.js';
import { definitionPayload, notificationPayload } from './serializers.js';
import type { DispatchService } from './dispatch.js';
import type { DeliveryService } from './delivery.js';
import type { Config } from './config.js';

export function createRoutes(config: Config, dispatch: DispatchService, delivery: DeliveryService): Router {
  const router = Router();
  router.post('/notification-types', async (req, res) => {
    const actor = principal(req);
    requireScope(actor, 'notifications:write');
    const body = definitionBody.parse(req.body);
    if (body.users_list && body.users_list.length > config.MAX_RECIPIENTS) {
      throw new AppError(413, 'TOO_MANY_RECIPIENTS', `Maximum recipient list size: ${config.MAX_RECIPIENTS}`);
    }
    const definition = await NotificationType.create({ ...body, created_user_id: actor.userId });
    res.status(201).json({ data: definitionPayload(definition) });
  });
  router.get('/notification-types', async (req, res) => {
    const actor = principal(req);
    requireScope(actor, 'notifications:write');
    const { limit, before, status } = pageQuery.extend({ status: z.enum(['all', 'active', 'expired']).default('all') }).parse(req.query);
    const now = new Date();
    const retentionCutoff = new Date(now.getTime() - 604800000);
    const rows = await NotificationType.find({
      ...(status === 'expired' ? { expires_at: { $gt: retentionCutoff, $lte: now } }
        : status === 'active' ? { expires_at: { $gt: now } }
        : { $or: [{ expires_at: { $exists: false } }, { expires_at: null }, { expires_at: { $gt: retentionCutoff } }] }),
      ...(!actor.admin ? { created_user_id: actor.userId } : {}),
      ...(before ? { _id: { $lt: before } } : {}),
    }).sort({ _id: -1 }).limit(limit + 1).lean();
    res.json({ data: rows.slice(0, limit).map(definitionPayload), next_cursor: rows.length > limit ? String(rows[limit - 1]!._id) : null });
  });
  router.post('/notification-types/:id/dispatch', async (req, res) => {
    const id = objectId.parse(req.params.id);
    res.status(202).json({ data: await dispatch.dispatch(principal(req), id, req.body) });
  });

  // Reuse creates a new generation; old receipts and provider acceptance never carry forward.
  router.post('/notification-types/:id/reuse', async (req, res) => {
    const actor = principal(req);
    requireScope(actor, 'notifications:write');
    requireScope(actor, 'notifications:send');
    const id = objectId.parse(req.params.id);
    const body = z.object({
      expiration_time: z.number().int().min(1).max(2592000),
      users_list: z.array(userId).min(1).max(10000).transform(ids => [...new Set(ids)]).optional(),
    }).strict().parse(req.body);
    const source = await NotificationType.findById(id).lean();
    if (!source) throw new AppError(404, 'NOT_FOUND', 'Notification definition not found');
    requireOwner(actor, source.created_user_id);
    if (source.type === 'General') requireScope(actor, 'notifications:broadcast');
    const now = Date.now();
    if (!source.expires_at || source.expires_at.getTime() > now) throw new AppError(409, 'NOT_EXPIRED', 'Only expired, previously dispatched notifications can be reused');
    if (source.expires_at.getTime() + 604800000 <= now) throw new AppError(410, 'REUSE_WINDOW_CLOSED', 'The seven-day reuse period has ended');
    const recipients = body.users_list ?? [...source.recipient_ids];
    if (!recipients.length) throw new AppError(400, 'EMPTY_AUDIENCE', 'Supply users_list because the original dispatch had no recipients');
    if (recipients.length > config.MAX_RECIPIENTS) throw new AppError(413, 'TOO_MANY_RECIPIENTS', 'Recipient list exceeds MAX_RECIPIENTS');
    const copy = await NotificationType.create({
      description: source.description, title: source.title, message: source.message, type: source.type,
      expiration_time: body.expiration_time, users_list: recipients,
      created_user_id: actor.userId, reuse_source_id: source._id,
    });
    // The immutable reuse audience is used for all original types, including Individual/Group.
    res.status(202).json({ data: await dispatch.dispatch(actor, String(copy._id), {}) });
  });

  router.post('/groups', async (req, res) => {
    const actor = principal(req);
    requireScope(actor, 'groups:write');
    const body = createGroupBody.parse(req.body);
    const members = [...new Set(body.users_list)];
    if (members.length > config.MAX_RECIPIENTS) throw new AppError(400, 'GROUP_TOO_LARGE', 'Group exceeds MAX_RECIPIENTS');
    const group = await Group.create({ ...body, users_list: members, created_user_id: actor.userId });
    res.status(201).json({ data: groupPayload(group) });
  });
  router.get('/groups', async (req, res) => {
    const actor = principal(req);
    const { limit, before } = pageQuery.parse(req.query);
    const rows = await Group.find({
      ...(!actor.admin ? { $or: [{ created_user_id: actor.userId }, { users_list: actor.userId }] } : {}),
      ...(before ? { _id: { $lt: before } } : {}),
    }).sort({ _id: -1 }).limit(limit + 1).lean();
    res.json({ data: rows.slice(0, limit).map(groupPayload), next_cursor: rows.length > limit ? String(rows[limit - 1]!._id) : null });
  });
  router.patch('/groups/:id/members', async (req, res) => {
    const actor = principal(req);
    requireScope(actor, 'groups:write');
    const id = objectId.parse(req.params.id);
    const body = membershipBody.parse(req.body);
    for (let attempt = 0; attempt < 3; attempt++) {
      const group = await Group.findById(id);
      if (!group) throw new AppError(404, 'NOT_FOUND', 'Group not found');
      requireOwner(actor, group.created_user_id);
      const members = new Set(group.users_list);
      for (const userId of body.add) members.add(userId);
      for (const userId of body.remove) members.delete(userId);
      if (members.size > config.MAX_RECIPIENTS) throw new AppError(400, 'GROUP_TOO_LARGE', 'Group exceeds MAX_RECIPIENTS');
      const updated = await Group.findOneAndUpdate({ _id: id, __v: group.__v },
        { $set: { users_list: [...members] }, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true });
      if (updated) { res.json({ data: groupPayload(updated) }); return; }
    }
    throw new AppError(409, 'CONCURRENT_UPDATE', 'Membership changed concurrently; retry the request');
  });

  router.get('/notifications/unread-count', async (req, res) => {
    const unreadCount = await Notification.countDocuments({
      user_id: principal(req).userId, is_viewed: false, expires_at: { $gt: new Date() },
    });
    res.json({ data: { unread_count: unreadCount } });
  });
  router.get('/notifications', async (req, res) => {
    const userId = principal(req).userId;
    const { limit, before, unread } = inboxQuery.parse(req.query);
    const rows = await Notification.find({
      user_id: userId, expires_at: { $gt: new Date() },
      ...(unread === 'true' ? { is_viewed: false } : {}),
      ...(before ? { _id: { $lt: before } } : {}),
    }).sort({ _id: -1 }).limit(limit + 1).lean();
    const page = rows.slice(0, limit);
    const definitions = await NotificationType.find({ _id: { $in: page.map(row => row.notification_id) } }).lean();
    const byId = new Map(definitions.map(definition => [String(definition._id), definition]));
    const items = page.flatMap(row => {
      const definition = byId.get(String(row.notification_id));
      return definition && row.expires_at.getTime() > Date.now() ? [notificationPayload(row, definition)] : [];
    });
    const unreadCount = await Notification.countDocuments({ user_id: userId, is_viewed: false, expires_at: { $gt: new Date() } });
    res.json({ data: items, unread_count: unreadCount, next_cursor: rows.length > limit ? String(page.at(-1)!._id) : null });
  });
  router.get('/notifications/:id', async (req, res) => {
    const row = await Notification.findOne({ _id: objectId.parse(req.params.id), user_id: principal(req).userId, expires_at: { $gt: new Date() } }).lean();
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Notification unavailable');
    const definition = await NotificationType.findById(row.notification_id).lean();
    if (!definition) throw new AppError(404, 'NOT_FOUND', 'Notification unavailable');
    res.set('Cache-Control', 'no-store').json({ data: notificationPayload(row, definition) });
  });
  router.patch('/notifications/:id/viewed', async (req, res) => {
    z.object({}).strict().parse(req.body ?? {});
    res.json({ data: await delivery.markViewed(principal(req).userId, objectId.parse(req.params.id)) });
  });
  return router;
}

function groupPayload(group: { _id: unknown; Group_Name: string; created_user_id: string; users_list: string[]; createdAt: Date; updatedAt: Date }) {
  return {
    id: String(group._id), Group_Name: group.Group_Name, created_user_id: group.created_user_id,
    users_list: group.users_list, created_at: group.createdAt.toISOString(), updated_at: group.updatedAt.toISOString(),
  };
}

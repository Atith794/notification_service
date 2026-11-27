import { Notification, NotificationType, Group, type Definition } from './models.js';
import type { Principal } from './contracts.js';
import type { Config } from './config.js';
import type { DeliveryService } from './delivery.js';
import { requireOwner, requireScope } from './auth.js';
import { AppError } from './errors.js';
import { dispatchBody } from './validation.js';
import { definitionPayload } from './serializers.js';

export class DispatchService {
  private active = new Map<string, Promise<void>>();
  constructor(private config: Config, private delivery: DeliveryService) {}

  async dispatch(actor: Principal, id: string, input: unknown) {
    const body = dispatchBody.parse(input);
    let definition = await NotificationType.findById(id);
    if (!definition) throw new AppError(404, 'NOT_FOUND', 'Definition not found');
    requireOwner(actor, definition.created_user_id);
    requireScope(actor, 'notifications:send');
    if (definition.type === 'General') requireScope(actor, 'notifications:broadcast');
    const targetKey = definition.reuse_source_id && Object.keys(body).length === 0 ? 'Reuse'
      : definition.type === 'Individual' && 'user_id' in body ? `Individual:${body.user_id}`
      : definition.type === 'Group' && 'group_id' in body ? `Group:${body.group_id.toLowerCase()}`
      : definition.type === 'General' && Object.keys(body).length === 0 ? 'General' : null;
    if (!targetKey) throw new AppError(400, 'TARGET_MISMATCH', 'Body must match the definition type');

    if (definition.dispatch_state === 'Draft') {
      let recipients: string[];
      if (definition.reuse_source_id) {
        recipients = [...(definition.users_list ?? [])];
      } else if (definition.type === 'Individual' && 'user_id' in body) {
        recipients = [body.user_id];
      } else if (definition.type === 'Group' && 'group_id' in body) {
        const group = await Group.findById(body.group_id);
        if (!group) throw new AppError(404, 'NOT_FOUND', 'Group not found');
        requireOwner(actor, group.created_user_id);
        recipients = [...new Set(group.users_list)];
      } else {
        // A supplied General audience is authoritative: never add other online users.
        // Missing users_list retains the original online-only behavior for older clients.
        recipients = definition.users_list !== undefined && definition.users_list !== null
          ? [...new Set(definition.users_list)] : this.delivery.onlineUserIds();
      }
      if (recipients.length > this.config.MAX_RECIPIENTS) {
        throw new AppError(413, 'TOO_MANY_RECIPIENTS', `Maximum dispatch size: ${this.config.MAX_RECIPIENTS}`);
      }
      const dispatchedAt = new Date();
      // A single-document compare-and-set freezes recipients before fan-out. No transactions/4th collection needed.
      const claimed = await NotificationType.findOneAndUpdate({ _id: id, dispatch_state: 'Draft' }, {
        $set: {
          dispatch_state: 'Dispatching', target_key: targetKey, recipient_ids: recipients,
          dispatched_at: dispatchedAt,
          expires_at: new Date(dispatchedAt.getTime() + definition.expiration_time * 1000),
        },
      }, { returnDocument: 'after' });
      definition = claimed ?? (await NotificationType.findById(id))!;
    }
    if (definition.target_key !== targetKey) {
      throw new AppError(409, 'ALREADY_DISPATCHED', 'This definition was already dispatched to another target');
    }
    await this.resume(definition);
    const current = (await NotificationType.findById(id).lean())!;
    const count = await Notification.countDocuments({ notification_id: id });
    return { ...definitionPayload(current), persisted_count: count };
  }

  resume(definition: Definition): Promise<void> {
    const key = String(definition._id);
    const running = this.active.get(key);
    if (running) return running;
    const work = this.persistRecipients(definition).finally(() => this.active.delete(key));
    this.active.set(key, work);
    return work;
  }
  private async persistRecipients(definition: Definition): Promise<void> {
    if (definition.dispatch_state !== 'Dispatching') return;
    if (!definition.expires_at || definition.expires_at.getTime() <= Date.now()) {
      await NotificationType.updateOne({ _id: definition._id, dispatch_state: 'Dispatching' }, { $set: { dispatch_state: 'Expired' } });
      return;
    }
    for (let offset = 0; offset < definition.recipient_ids.length; offset += 100) {
      if (definition.expires_at.getTime() <= Date.now()) {
        await NotificationType.updateOne({ _id: definition._id, dispatch_state: 'Dispatching' }, { $set: { dispatch_state: 'Expired' } });
        return;
      }
      await Notification.bulkWrite(definition.recipient_ids.slice(offset, offset + 100).map(userId => ({
        updateOne: {
          filter: { notification_id: definition._id, user_id: userId },
          update: { $setOnInsert: {
            notification_id: definition._id, user_id: userId, is_sent: false, is_viewed: false,
            expires_at: definition.expires_at, next_attempt_at: new Date(), attempts: 0,
          } }, upsert: true,
        },
      })), { ordered: false });
    }
    await NotificationType.updateOne({ _id: definition._id, dispatch_state: 'Dispatching' }, { $set: { dispatch_state: 'Dispatched' } });
    // Return after durable fan-out; slow browsers cannot hold dispatch HTTP open.
    for (const userId of definition.recipient_ids) void this.delivery.pumpUser(userId).catch(() => {
      console.error('Initial delivery failed; background worker will retry');
    });
  }
  async recover(): Promise<void> {
    const definitions = await NotificationType.find({ dispatch_state: 'Dispatching' }).sort({ _id: 1 }).limit(50).lean();
    for (const definition of definitions) {
      try { await this.resume(definition); }
      catch { console.error('Dispatch recovery failed; will retry', String(definition._id)); }
    }
  }
  async drain(): Promise<void> { await Promise.allSettled(this.active.values()); }
}

import type { Definition, RecipientNotification } from './models.js';
import type { NotificationPayload, StatePayload } from './contracts.js';

export function definitionPayload(def: Definition) {
  return {
    reuse_source_id: def.reuse_source_id ? String(def.reuse_source_id) : null,
    is_expired: Boolean(def.expires_at && def.expires_at.getTime() <= Date.now()),
    reusable_until: def.expires_at ? new Date(def.expires_at.getTime() + 604800000).toISOString() : null,
    id: String(def._id), description: def.description, title: def.title, message: def.message,
    expiration_time: def.expiration_time, type: def.type, created_user_id: def.created_user_id,
    users_list: def.users_list ?? null,
    dispatch_state: def.dispatch_state, target_key: def.target_key ?? null,
    targeted_count: def.recipient_ids.length, dispatched_at: def.dispatched_at?.toISOString() ?? null,
    expires_at: def.expires_at?.toISOString() ?? null,
    created_at: def.createdAt.toISOString(), updated_at: def.updatedAt.toISOString(),
  };
}
export function statePayload(row: RecipientNotification): StatePayload {
  return {
    id: String(row._id), is_sent: row.is_sent, is_viewed: row.is_viewed,
    sent_at: row.sent_at?.toISOString() ?? null, viewed_at: row.viewed_at?.toISOString() ?? null,
  };
}
export function notificationPayload(row: RecipientNotification, def: Definition): NotificationPayload {
  return {
    fcm_accepted_at: row.fcm_accepted_at?.toISOString() ?? null,
    fcm_accepted_count: row.fcm_accepted?.length ?? 0,
    fcm_last_error_code: row.fcm_last_error_code ?? null,
    push_accepted_at: row.push_accepted_at?.toISOString() ?? null,
    push_accepted_count: row.push_accepted?.length ?? 0,
    ...statePayload(row), notification_id: String(row.notification_id), title: def.title,
    message: def.message, type: def.type as NotificationPayload['type'],
    expires_at: row.expires_at.toISOString(), created_at: row.createdAt.toISOString(),
  };
}

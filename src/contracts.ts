export type NotificationKind = 'Individual' | 'Group' | 'General';

export interface Principal {
  userId: string;
  expiresAt: number; // JWT exp, seconds since epoch
  scopes: Set<string>;
  admin: boolean;
}

export interface NotificationPayload {
  fcm_accepted_at?: string | null;
  fcm_accepted_count?: number;
  fcm_last_error_code?: string | null;
  push_accepted_at?: string | null;
  push_accepted_count?: number;
  id: string; // recipient record ID; stable across retries/devices
  notification_id: string; // definition ID
  title: string;
  message: string;
  type: NotificationKind;
  expires_at: string;
  created_at: string;
  is_sent: boolean;
  is_viewed: boolean;
  sent_at: string | null;
  viewed_at: string | null;
}

export interface StatePayload {
  id: string;
  is_sent: boolean;
  is_viewed: boolean;
  sent_at: string | null;
  viewed_at: string | null;
}

export type EventAck<T = StatePayload> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export interface ReceiptAck { ok: true; notificationId: string }
export interface ServerEvents {
  'session:ready': (data: { user_id: string; expires_at: string }) => void;
  'auth:expired': () => void;
  'notification:receive': (data: NotificationPayload, ack: (receipt: ReceiptAck) => void) => void;
  'notification:state': (data: StatePayload) => void;
}
export interface ClientEvents {
  'notification:view': (data: { id: string }, ack: (result: EventAck) => void) => void;
}
export interface SocketData { principal: Principal }

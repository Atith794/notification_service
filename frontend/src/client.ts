import { io, type Socket } from 'socket.io-client';
import type { ClientEvents, ServerEvents, NotificationPayload, StatePayload, EventAck } from '../../src/contracts.js';

interface Snapshot {
  items: NotificationPayload[];
  unreadCount: number;
  hasMore: boolean;
  userId: string | null;
}
interface Options {
  applicationUrl: string;
  notificationUrl: string;
  initialToken: string;
  // Supplied by the existing application's auth SDK; it owns refresh credentials and login.
  getFreshAccessToken?: () => Promise<string>;
  onChange: (snapshot: Snapshot) => void;
  onStatus: (message: string) => void;
  onApplicationStatus: (message: string) => void;
  onError: (message: string) => void;
}

export function createRealtimeSession(options: Options) {
  let accessToken = options.initialToken;
  let disposed = false;
  let generation = 0;
  let userId: string | null = null;
  let nextCursor: string | null = null;
  let unreadCount = 0;
  let refreshing: Promise<void> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let countTimer: ReturnType<typeof setTimeout> | undefined;
  let countSequence = 0;
  let paging = false;
  const requests = new Set<AbortController>();
  const items = new Map<string, NotificationPayload>();
  const states = new Map<string, StatePayload>();
  const auth = (callback: (credentials: { token: string }) => void) => callback({ token: accessToken });

  // Independent Managers/transports, even if the URLs are accidentally configured identically.
  const applicationSocket = io(options.applicationUrl, { autoConnect: false, forceNew: true, auth });
  const notificationSocket: Socket<ServerEvents, ClientEvents> = io(options.notificationUrl, {
    autoConnect: false, forceNew: true, auth, reconnection: true,
    reconnectionDelay: 1000, reconnectionDelayMax: 10000, randomizationFactor: 0.5,
  });

  const emitChange = () => {
    if (disposed) return;
    options.onChange({
      items: [...items.values()].filter(item => Date.parse(item.expires_at) > Date.now())
        .sort((a, b) => b.id.localeCompare(a.id)),
      unreadCount, hasMore: nextCursor !== null, userId,
    });
  };
  const mergeState = (previous: StatePayload | undefined, incoming: StatePayload): StatePayload => ({
    ...incoming,
    is_sent: Boolean(previous?.is_sent || incoming.is_sent),
    is_viewed: Boolean(previous?.is_viewed || incoming.is_viewed),
    sent_at: previous?.sent_at ?? incoming.sent_at,
    viewed_at: previous?.viewed_at ?? incoming.viewed_at,
  });
  const upsert = (incoming: NotificationPayload) => {
    if (Date.parse(incoming.expires_at) <= Date.now()) return;
    const state = mergeState(states.get(incoming.id) ?? items.get(incoming.id), incoming);
    states.set(incoming.id, state);
    items.set(incoming.id, { ...incoming, ...state }); // stable ID: retries update the existing row
  };

  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const epoch = generation;
    const controller = new AbortController();
    requests.add(controller);
    try {
      const response = await fetch(`${options.notificationUrl}/api${path}`, {
        ...init, signal: controller.signal,
        headers: { ...init.headers, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      });
      const result = await response.json();
      if (disposed || epoch !== generation) throw new DOMException('Session changed', 'AbortError');
      if (!response.ok) {
        if (response.status === 401) void refreshToken();
        throw new Error(result.error?.message ?? `Request failed: ${response.status}`);
      }
      return result as T;
    } finally { requests.delete(controller); }
  }
  const report = (error: unknown) => {
    if (!disposed && !(error instanceof DOMException && error.name === 'AbortError')) {
      options.onError(error instanceof Error ? error.message : 'Request failed');
    }
  };
  async function refreshCount() {
    const sequence = ++countSequence;
    const result = await api<{ data: { unread_count: number } }>('/notifications/unread-count');
    if (sequence !== countSequence) return;
    unreadCount = result.data.unread_count;
    emitChange();
  }
  function scheduleCount() {
    clearTimeout(countTimer);
    countTimer = setTimeout(() => { void refreshCount().catch(report); }, 100);
  }
  async function loadInbox(more = false) {
    if (paging || (more && !nextCursor)) return;
    const epoch = generation;
    paging = true;
    try {
      const query = more ? `?limit=30&before=${encodeURIComponent(nextCursor!)}` : '?limit=30';
      const result = await api<{ data: NotificationPayload[]; unread_count: number; next_cursor: string | null }>(`/notifications${query}`);
      for (const row of result.data) upsert(row);
      nextCursor = result.next_cursor;
      emitChange();
      scheduleCount();
    } finally { if (epoch === generation) paging = false; }
  }

  function updateToken(token: string) {
    if (disposed) return;
    accessToken = token;
    generation++;
    paging = false;
    for (const request of requests) request.abort();
    clearTimeout(refreshTimer);
    clearTimeout(countTimer);
    // Clear private UI state until a new verified session identifies the user.
    userId = null;
    items.clear(); states.clear(); unreadCount = 0; nextCursor = null;
    emitChange();
    applicationSocket.disconnect().connect();
    notificationSocket.disconnect().connect(); // auth callback reads the current token on every handshake
  }
  function refreshToken(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (refreshing) return refreshing;
    // Pause reconnection with the old credentials until the host supplies a new token.
    notificationSocket.disconnect();
    applicationSocket.disconnect();
    clearTimeout(refreshTimer);
    const epoch = generation;
    refreshing = (async () => {
      if (!options.getFreshAccessToken) throw new Error('Access token expired or was rejected. Supply a valid token from your existing authentication backend.');
      const token = await options.getFreshAccessToken();
      if (!token) throw new Error('Authentication backend did not return an access token');
      if (token === accessToken) throw new Error('Authentication backend returned the same token; supply a new access token.');
      if (!disposed && epoch === generation) updateToken(token);
    })().catch(report).finally(() => { refreshing = undefined; });
    return refreshing;
  }
  function onReady(session: { user_id: string; expires_at: string }) {
    if (userId && userId !== session.user_id) { items.clear(); states.clear(); unreadCount = 0; }
    userId = session.user_id;
    options.onStatus(`Notification socket: connected as ${session.user_id}`);
    void loadInbox().catch(report); // all tabs hydrate already-acknowledged records from REST
    clearTimeout(refreshTimer);
    if (options.getFreshAccessToken) {
      // Refresh 30 seconds early when the token has enough life; avoid an immediate refresh loop.
      const remaining = Date.parse(session.expires_at) - Date.now();
      refreshTimer = setTimeout(() => { void refreshToken(); }, Math.min(Math.max(1000, remaining > 60000 ? remaining - 30000 : remaining), 2_147_483_647));
    }
  }
  const onReceive: ServerEvents['notification:receive'] = (notification, ack) => {
    if (disposed || Date.parse(notification.expires_at) <= Date.now()) return;
    upsert(notification);
    emitChange();
    // Receipt means accepted into this tab's inbox, not read or durably stored on the device.
    ack({ ok: true, notificationId: notification.id });
    scheduleCount();
  };
  const onState = (state: StatePayload) => {
    const merged = mergeState(states.get(state.id) ?? items.get(state.id), state);
    states.set(state.id, merged);
    const item = items.get(state.id);
    if (item) items.set(state.id, { ...item, ...merged });
    emitChange();
    scheduleCount();
  };
  const onExpired = () => { void refreshToken(); };
  const onConnectError = (error: Error & { data?: { code?: string } }) => {
    if (error.data?.code === 'TOKEN_EXPIRED' || error.data?.code === 'TOKEN_INVALID') void refreshToken();
    else options.onStatus(`Notification socket: ${error.message}; retrying network connection`);
  };
  const onDisconnect = (reason: string) => options.onStatus(`Notification socket: disconnected (${reason})`);
  const onAppConnect = () => options.onApplicationStatus('Application socket: connected');
  const onAppDisconnect = () => options.onApplicationStatus('Application socket: disconnected');
  const onAppError = (error: Error) => options.onApplicationStatus(`Application socket: ${error.message}`);
  notificationSocket.on('session:ready', onReady);
  notificationSocket.on('notification:receive', onReceive);
  notificationSocket.on('notification:state', onState);
  notificationSocket.on('auth:expired', onExpired);
  notificationSocket.on('connect_error', onConnectError);
  notificationSocket.on('disconnect', onDisconnect);
  applicationSocket.on('connect', onAppConnect);
  applicationSocket.on('disconnect', onAppDisconnect);
  applicationSocket.on('connect_error', onAppError);
  const expirySweep = setInterval(() => {
    let changed = false;
    for (const [id, item] of items) {
      if (Date.parse(item.expires_at) <= Date.now()) { items.delete(id); states.delete(id); changed = true; }
    }
    if (changed) { emitChange(); scheduleCount(); }
  }, 1000);
  applicationSocket.connect();
  notificationSocket.connect();

  return {
    applicationSocket, notificationSocket, updateToken,
    loadMore: () => loadInbox(true).catch(report),
    async markViewed(id: string) {
      // REST works even during a transient socket outage and is idempotent.
      const result = await api<{ data: StatePayload }>(`/notifications/${encodeURIComponent(id)}/viewed`, { method: 'PATCH', body: '{}' });
      onState(result.data);
    },
    async markViewedOverSocket(id: string) {
      if (!notificationSocket.connected) throw new Error('Socket disconnected; use REST');
      const result = await notificationSocket.timeout(5000).emitWithAck('notification:view', { id }) as EventAck;
      if (!result.ok) throw new Error(result.error.message);
      onState(result.data);
    },
    dispose() {
      if (disposed) return;
      disposed = true; generation++;
      for (const request of requests) request.abort();
      clearInterval(expirySweep); clearTimeout(refreshTimer); clearTimeout(countTimer);
      notificationSocket.off('session:ready', onReady);
      notificationSocket.off('notification:receive', onReceive);
      notificationSocket.off('notification:state', onState);
      notificationSocket.off('auth:expired', onExpired);
      notificationSocket.off('connect_error', onConnectError);
      notificationSocket.off('disconnect', onDisconnect);
      applicationSocket.off('connect', onAppConnect);
      applicationSocket.off('disconnect', onAppDisconnect);
      applicationSocket.off('connect_error', onAppError);
      notificationSocket.disconnect(); applicationSocket.disconnect();
      items.clear(); states.clear(); accessToken = '';
    },
  };
}

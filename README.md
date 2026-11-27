> Latest update: see [../START_HERE.md](../START_HERE.md) for authenticated browser popup content, expiry plus seven-day deletion, and expired-notification reuse. Earlier behavior descriptions below are the baseline.

# Android FCM update — start here

This service builds on the prior Web Push version. Native Android now supports **Socket.IO first, FCM only if no socket confirms receipt**. Native iOS remains socket-only. Browser Web Push is retained.

Read [docs/ANDROID_FCM.md](docs/ANDROID_FCM.md) for Firebase setup, authenticated Android registration endpoints, app integration, logout/token refresh behavior, manual tests and limits. Requests are in [docs/android-fcm.http](docs/android-fcm.http); a framework-neutral registration helper is in `examples/android-device-registration.ts`.

Quick server setup: `npm ci`; add `FCM_ENABLED=true`, `FCM_PROJECT_ID`, `FCM_ANDROID_PACKAGE_NAME`, and server-side ADC credentials to your `.env`; then restart with `npm run dev`. FCM is disabled by default. Preserve existing JWT/MongoDB/Web Push settings. Never include service-account credentials in the app or repository.

The rule remains per user: any successful socket ACK suppresses fallback to that user's other devices. This release adds `Fcm_devices` (five collections in total), FCM acceptance status fields, invalid-token cleanup and durable retry cooldowns. Provider acceptance does not mark a notification viewed or prove device receipt.

No Android app source was supplied. The backend is updated; your Android app must integrate Firebase Messaging, obtain/register its real token, and request notification permission. The existing browser login app needs no change for these new mobile endpoints.

The original baseline documentation below predates this Android addition; the guide above takes precedence for delivery behavior and collection counts.

---

# Web Push update

See [docs/WEB_PUSH.md](docs/WEB_PUSH.md) for the new socket-first fallback, configuration, login app integration, and tests. This version adds a fourth collection, `Push_subscriptions`. The original Vite frontend remains a socket client; the separate login demo includes the new Web Push controls.

# Independent notification service

Node.js + TypeScript + Express + MongoDB/Mongoose + Socket.IO, with a small browser client that opens a separate connection to the existing application backend.

## Assumptions — read first

1. The authentication backend issues **RS256-signed JWT access tokens**. This service verifies them using a public JWKS endpoint or an exported SPKI PEM public key. It has no private signing key, login, registration, refresh endpoint, or runtime token generator.
2. This is a single-tenant service trusting one issuer. JWT `sub` is a stable, case-sensitive user ID shared by both backends. User IDs are strings, not necessarily MongoDB ObjectIds. Supplying a recipient ID selects a destination; it never establishes the caller's identity. Trusted senders may target any valid ID; user existence is not checked because there is no user directory here.
3. **Each definition is immutable and supports one dispatch.** A retry of that dispatch resumes the original recipient snapshot. Create a new definition for a new send, including sending identical content again. This deliberately avoids a fourth dispatch collection. Definition creation itself is not idempotent: retain its returned ID; retry dispatch using that same ID.
4. `expiration_time` is a whole-number **duration in seconds**, from 1 to 2,592,000 (30 days). The server sets the absolute `expires_at` when the dispatch recipient snapshot is claimed. Draft definitions do not expire. All recipient records share the dispatch's expiry.
5. Permission claims come exclusively from the verified JWT. `scope` is a space-separated string; `roles` is an optional string array. The role `notification_admin` grants administrative access. Ordinary recipients need a valid token and no write permissions.
6. Groups are owned by their creator. The creator is not automatically a recipient; include them in `users_list` if desired. Group membership is snapshotted at dispatch; subsequent additions/removals do not change assigned notifications.
7. Start one process, without Node cluster/PM2 cluster mode. Default maximum group/dispatch size is 1,000 unique users; configurable up to 10,000. This bounds the embedded snapshot and single-process work. This implementation is intended for modest initial load.
8. General definitions may include a nonempty `users_list` of intended recipients. Only those users are assigned records, whether online or offline. Omitting this field preserves the original online-only behavior.
9. Notification content is plain text. Browser tokens stay in memory. Production transport uses HTTPS/WSS. The application service remains responsible for its own authentication, event contracts, and refresh flow.

## Architecture

The browser owns two independent Socket.IO Managers/transports: application backend at `http://localhost:3000`, notification backend at `http://localhost:4000`. The notification service makes no requests to the application backend. A hosted JWKS is the only optional runtime dependency on the authentication provider; PEM verification requires no auth-network request.

REST and Socket.IO share the same JWT verification function. After verifying a handshake, the server derives the room `user:<sub>` and joins it itself. There is no client room-join event. All valid sockets in that room receive an attempt; the first valid receipt acknowledgment marks the recipient record sent. Delivery and viewed state updates go to every active socket belonging to the user.

A definition first stores its target, recipient IDs, dispatch timestamp, and expiry in one atomic compare-and-set. The service then upserts one recipient record per user. A database unique index prevents duplicate records for concurrent requests or multiple devices. A periodic worker resumes interrupted fan-out and attempts pending delivery to online users. It also runs after startup and on connection. No MongoDB transaction or replica set is required for this single-server implementation.

General supports two audiences. With `users_list` on the definition, that deduplicated list is authoritative: every listed user receives a recipient record at dispatch, including users who have never connected, and no unlisted online user is added. Without `users_list`, General selects authenticated users with an unexpired notification connection at dispatch time, preserving the original behavior. Both audiences are frozen on the first dispatch. Online recipients receive attempts immediately; assigned offline/unconfirmed recipients receive pending, unexpired records on reconnect. Two tabs still count as one user. See [docs/GENERAL.md](docs/GENERAL.md) for the supplied-list workflow.

## Project structure

```text
notification-service/
  src/
    server.ts          process startup/shutdown
    app.ts             Express, Socket.IO, origins, limits, retry worker
    config.ts          environment validation
    auth.ts            shared JWT verifier and authorization helpers
    contracts.ts       reusable event and payload types
    models.ts          exactly three application collections and indexes
    validation.ts      request validation
    serializers.ts     public response shapes
    routes.ts          REST endpoints
    dispatch.ts        durable recipient snapshots and recoverable fan-out
    delivery.ts        rooms, acknowledgments, retries, viewed state, socket expiry
  frontend/
    index.html
    .env.example
    src/client.ts      independent sockets, inbox, auth refresh bridge, cleanup
    src/main.ts        minimal browser UI
    src/styles.css
  tests/integration.test.ts
  tests/dev-tokens.test.mjs
  scripts/generate-dev-tokens.mjs
  docs/API.md
  docs/TESTING.md
  docs/requests.http
  docs/DEV_TOKENS.md
  docs/GENERAL.md
  .env.example
  .env.development.example
  compose.yaml
  package.json
  package-lock.json
  tsconfig.json
  tsconfig.build.json
```

## Authentication backend configuration

For temporary local testing before the authentication backend is available, run `npm run dev:tokens` and follow [docs/DEV_TOKENS.md](docs/DEV_TOKENS.md). This optional CLI signs tokens for dummy users using a local development key pair and exports a Postman environment. The running service continues to verify tokens normally and has no token-generation endpoint. Keep this development key pair separate from production authentication.

Obtain these values from whoever owns authentication:

| Required value | Configuration/claim |
| --- | --- |
| Token signing algorithm | RS256; the verifier pins this algorithm |
| Exact issuer | `AUTH_ISSUER`, matching `iss`, including any trailing slash |
| Intended audience | `AUTH_AUDIENCE`, contained in `aud` |
| Verification key source | Exactly one of HTTPS `AUTH_JWKS_URL` or `AUTH_PUBLIC_KEY_PATH` |
| Stable user identity | Nonempty `sub`, at most 128 characters |
| Expiration | Required integer NumericDate `exp`; `nbf` is honored when present |
| Permissions | Signed `scope` string; optional `roles: ["notification_admin"]` |

The existing frontend access token must be valid for the notification audience. Ask the issuer to include that audience in the token's `aud` array if the same token must work for both services. Do not disable audience checking to reuse a token intended only for another API. Do not pass an ID token as the API access token.

For JWKS, the issuer publishes the public RSA key with the appropriate `kid`; the access token header must identify the matching key. The `jose` resolver caches JWKS, refreshing according to its cache/cooldown rules. During key rotation retain old public keys until tokens signed with them expire. A PEM source is imported once at startup; restart after replacing the configured public key. Public-key verification needs no shared JWT signing secret.

Example **claim shape only** (obtain a real token from your existing backend):

```json
{
  "sub": "sender-123",
  "iss": "https://auth.example.com/",
  "aud": ["existing-application", "notification-service"],
  "exp": 2000000000,
  "scope": "notifications:write notifications:send groups:write notifications:broadcast"
}
```

Invalid signature/algorithm/issuer/audience, missing required claims, premature `nbf`, malformed tokens, and expired tokens are rejected. Verification fails closed if a required JWKS key cannot be obtained. REST returns 401; Socket.IO returns `connect_error` with `error.data.code`. Verified identity always comes from `sub`, including `created_user_id`; client attempts to supply ownership fields are rejected by strict body validation.

This implementation supports JWTs, not opaque access tokens. Opaque tokens require a trusted authentication-backend introspection adapter implementing `VerifyToken`, with active/expiry/issuer/audience/permission checks. No login flow is needed in this service.

### Authorization matrix

| Action | Permission and ownership |
| --- | --- |
| Create/list definitions | `notifications:write`; list only own definitions |
| Dispatch Individual | `notifications:send` + own definition |
| Dispatch Group | `notifications:send` + own definition + own group |
| Dispatch General | `notifications:send` + `notifications:broadcast` + own definition |
| Create group | `groups:write`; verified caller becomes owner |
| Change membership | `groups:write` + own group |
| List groups | Caller owns the group or is a member |
| Receive/fetch/count/view | Only the verified user's recipient records |
| Administrator | Verified `notification_admin` role bypasses write-scope/ownership checks |

Admin access does **not** allow reading or marking another user's recipient record through recipient APIs/events. Creation of a General definition requires only write permission; dispatch requires the separate broadcast permission. Permissions and JWT claims remain effective until token expiry; immediate revocation/role changes require introspection or a revocation mechanism beyond offline JWT verification.

### Token expiry, updates, and reconnection

REST verifies the current bearer token on every request. Socket handshakes verify `socket.handshake.auth.token`. A server timer emits `auth:expired` and disconnects the socket at `exp`, and inbound events, outbound delivery, and receipt handling also check expiry. Merely having passed the initial handshake does not authorize an expired connection.

Socket.IO handles temporary network reconnection using the latest token supplied by the client's `auth` callback. An explicit server disconnect or an authentication rejection needs an intentional new connection: the example pauses both sockets, asks the existing auth SDK for a fresh access token, updates its in-memory value, and reconnects. No refresh token is sent to this service. The optional auth SDK bridge can refresh about 30 seconds before expiry for longer-lived tokens. If no bridge exists, the UI asks for a replacement token. A failed refresh leaves sockets disconnected instead of looping with expired credentials.

The host app should call `session.updateToken(newAccessToken)` whenever its auth state changes and `session.dispose()` on logout or unmount. In React, create the session once in an app-level effect/provider and return `dispose` as the cleanup; do not create sockets during render or per notification row. If your application already owns its first socket, retain that instance instead of creating another application socket; the demo creates both solely to show the two independent services.

## Collections and additional fields

Mongoose explicitly uses collection names `Notification_type`, `Notification`, and `Groups`. Every document uses `_id` for ID and has `createdAt`/`updatedAt`. The API exposes IDs as `id` and timestamps as ISO strings.

| Collection | Requested fields | Additional fields and purpose |
| --- | --- | --- |
| `Notification_type` | `_id`, `description`, `expiration_time`, `type` | `title`/`message`: visible plain-text content; `created_user_id`: owner; optional `users_list`: configured General recipients including offline users; `dispatch_state`: Draft/Dispatching/Dispatched/Expired; `target_key`: fixed target identity; `recipient_ids`: bounded durable recipient snapshot; `dispatched_at`/`expires_at`: dispatch lifecycle |
| `Notification` | `_id`, `user_id`, `notification_id`, `is_sent=false`, `is_viewed=false` | `expires_at`: indexed recipient expiry copied from dispatch; `sent_at`/`viewed_at`: first state-change time; `attempts`/`next_attempt_at`: persistent retry scheduling |
| `Groups` | `_id`, `Group_Name`, `created_user_id`, `users_list` | Mongoose `__v`: optimistic version used by atomic membership updates to avoid lost concurrent edits |

Mongoose may include its normal `__v` metadata on other document creates as well. No extra application collection is created. MongoDB's internal databases/system collections are unrelated to these three application collections.

The server bounds text lengths, validates IDs and types, deduplicates membership, and rejects unexpected body fields. Indexes cover ownership/listing, membership, active unread counts, due retries, and interrupted dispatch scans. The compound **unique** index `(notification_id, user_id)` is essential. Startup awaits index creation and fails if it cannot establish indexes. In larger deployments, manage index migrations explicitly before accepting traffic.

No TTL deletion is configured: expired records remain available in the database for status/audit purposes, but inbox, unread count, viewed mutations, delivery, and receipt confirmation enforce expiry. Expired notifications do not contribute to unread counts. Add a deliberate retention policy later; MongoDB TTL cleanup must never replace query-time expiry checks. `Dispatched` means fan-out completed, not that all recipients acknowledged; it is not automatically changed when time passes. `Expired` denotes an unfinished fan-out that ran out of time.

## Delivery semantics

`is_sent=true` means **at least one currently authenticated socket of the recipient acknowledged that exact recipient record before it expired, and the service persisted that acknowledgment**. It does not mean all tabs received it, the user read it, the tab stored it durably, or a mobile OS displayed it.

The server sends `notification:receive` to each active socket in the user room, with a Socket.IO acknowledgment callback. An emit alone never sets `is_sent`. The client responds `{ "ok": true, "notificationId": "<recipient-record-id>" }` only after accepting it into its inbox. The server accepts that receipt only from the socket to which it sent the attempt and only for the same ID and user. One silent tab does not block another tab's acknowledgment.

An unconfirmed record is retried while online, at intervals of at least `max(RETRY_INTERVAL_MS, ACK_TIMEOUT_MS + 100)`, until acknowledged or expired. Worker scans are periodic, so actual delay may be longer. Up to 100 due records per online user are processed per pass; the next passes drain the rest. Offline users do not accumulate network attempts. Lost acknowledgments, network disconnects, process failures, or database-write failures can cause repeat events. This provides durable retry behavior, **not exactly-once display or unconditional delivery guarantees**; an offline user can remain offline until expiry.

The browser upserts by recipient `id`, so repeat events update a row rather than append another. It merges sent/viewed flags monotonically to prevent older REST responses or retries reversing a newer state. It hydrates from REST on every connection: records already acknowledged on another device need not be emitted again. The sample intentionally renders an inbox without transient toast popups. If adding toasts, use an account-scoped durable browser store such as IndexedDB keyed by recipient ID to avoid repeated popups across reloads; coordinate tabs with BroadcastChannel or a durable uniqueness constraint if you want a single popup across tabs.

Viewing is an explicit, idempotent action via REST or `notification:view`; receipt alone does not mark viewed. The service persists the first viewed timestamp and broadcasts `notification:state` to all active recipient sockets. On reconnect, REST restores that state. A user who opens an inbox record through REST can mark it viewed before a socket acknowledgment; these two flags intentionally represent different actions.

Expiry is checked before server emissions and again in the browser before rendering; the example removes expired displayed rows on its next one-second sweep. Packets already in transit cannot be recalled. Client clocks should be synchronized. No expired receipt is accepted.

## Install and start

Requires Node.js **22.13+** and MongoDB 7+ (Docker example uses MongoDB 8). The supplied lockfile pins the resolved dependency versions.

```bash
cd notification-service
npm ci
cp .env.example .env
cp frontend/.env.example frontend/.env
```

In PowerShell, use `Copy-Item .env.example .env` and `Copy-Item frontend/.env.example frontend/.env`. Configure the real issuer/audience/JWKS URL or public-key path in `.env`. Never put a signing private key here. No real access token is included in the project.

Start MongoDB (or supply an existing MongoDB URI):

```bash
docker compose up -d mongodb
```

Start the backend:

```bash
npm run dev
```

In another terminal, start the browser frontend:

```bash
npm run frontend
```

Open `http://localhost:5173` and paste an access token issued by your existing backend. Open another tab to simulate another device. Keep the existing application backend at the configured URL; if it is unavailable, its connection will show an error while the notification connection can still work independently. The application backend must allow the frontend origin and handle its own socket authentication.

Build/start the compiled backend and build the browser bundle:

```bash
npm run build
npm start
# Separately, when producing the static frontend:
npm run frontend:build
```

The backend build is in `dist/`; the frontend bundle is in `frontend/dist/`. Host the latter separately. The API server does not serve the frontend.

### Environment variables

| Variable | Default / requirement |
| --- | --- |
| `NODE_ENV` | `development` |
| `PORT` | `4000` |
| `MONGODB_URI` | Required; database connection string |
| `ALLOWED_ORIGINS` | Required comma-separated exact origins, no trailing `/`; localhost example in `.env.example` |
| `AUTH_ISSUER`, `AUTH_AUDIENCE` | Required exact signed claim values |
| `AUTH_JWKS_URL` | HTTPS public JWKS; use exactly one verification source |
| `AUTH_PUBLIC_KEY_PATH` | Optional alternative SPKI PEM file; relative paths resolve from process working directory |
| `RETRY_INTERVAL_MS` | `5000`, minimum `100` |
| `ACK_TIMEOUT_MS` | `3000`, minimum `100` |
| `MAX_RECIPIENTS` | `1000`, maximum `10000`; applies to groups and dispatches |
| `TRUST_PROXY_HOPS` | `0`; set only for a known, fixed trusted reverse-proxy topology |
| Frontend `VITE_APPLICATION_URL` | `http://localhost:3000` |
| Frontend `VITE_NOTIFICATION_URL` | `http://localhost:4000`; origin, without a trailing `/` |

The REST API accepts 256 KB JSON bodies, applies IP and verified-user request limits, and uses Helmet. Socket event packets are limited to 16 KB, with a per-socket inbound packet limit. Origins are checked for HTTP and WebSocket transports; requests without an Origin are allowed for native/API clients but still need valid tokens. Origin restrictions are not authentication. Configure TLS, database authentication, a least-privilege DB account, ingress connection limits, and secret management for the actual deployment. Avoid logging tokens. Configure a trusted proxy count only when direct bypass is blocked; otherwise forged forwarding headers can bypass IP limits.

## API requests, event contracts, and testing

- [docs/API.md](docs/API.md): every endpoint, request/response, socket event, error, and acknowledgment.
- [docs/requests.http](docs/requests.http): runnable requests for a REST Client extension, with variables for your existing tokens.
- [docs/GENERAL.md](docs/GENERAL.md): supplied user lists, offline General delivery, upgrade steps, and compatibility.
- [docs/TESTING.md](docs/TESTING.md): Individual, Group, General, offline, tab/device, expiry, retry, and restart scenarios.

```bash
npm run typecheck
npm run build
npm test
npm run frontend:build
```

The integration suite starts a temporary real MongoDB through `mongodb-memory-server`, verifies real signed JWTs with a public key, exercises REST, and connects actual Socket.IO clients. Its isolated test fixture creates signing keys/tokens only in tests; no signing capability is exposed by the service. The first run may need internet access to download a compatible MongoDB binary. Tests do not modify the database named in your `.env`.

## Multiple notification-service instances

Before scaling horizontally:

1. Install a compatible Socket.IO Redis adapter and configure every instance to share it. This forwards room events across nodes. The current in-memory `socketsFor()` and `onlineUserIds()` helpers are intentionally single-server; merely adding an adapter is insufficient. Replace local room iteration with cluster-aware socket lookup/room broadcasts with validated per-socket ACK handling.
2. For online-only General (no `users_list`), obtain recipients from cluster-wide authenticated presence (for example `fetchSockets()` plus verification of `expiresAt`, or Redis user-presence entries with heartbeats/TTL). Persist that deduplicated snapshot once in the definition; do not independently recompute a snapshot on each node.
3. Replace in-process fan-out locks with database/Redis worker leases or a shared job queue. The existing unique recipient index and compare-and-set remain useful, and delivery claims already advance `next_attempt_at` atomically, but distributed workers need ownership, fair work distribution, and cluster-wide routing. Treat duplicate attempts as normal and retain ID-based deduplication.
4. Keep sticky sessions when using Socket.IO HTTP long-polling. A WebSocket-only configuration avoids that polling requirement but sacrifices polling fallback. Configure proxy upgrades and timeouts appropriately. Keep the MongoDB indexes and use a production replica set for database availability.
5. Replace the bounded embedded snapshot design for very large broadcasts. Repeated dispatches of reusable templates, millions of recipients, or a durable distributed job queue deserve a separate dispatch/outbox collection or external queue; that would be a deliberate extension beyond this three-collection starter.

## Future mobile delivery

Foreground mobile clients can reuse the REST APIs, bearer tokens, stable IDs, Socket.IO events, receipts, and viewed mutations. They can also open independent application and notification connections.

A normal socket cannot reliably keep delivering when a mobile OS suspends or terminates the app. Add **FCM for Android** and **APNs for iOS** (direct APNs or FCM with APNs integration), device-token registration/rotation, notification permission handling, and platform-specific background handlers. This complements this service: it still owns targeting, content, persistence, authorization, unread/viewed state, and retries; the platform push service provides the OS delivery channel.

Push provider acceptance is not a client receipt and should not set this implementation's `is_sent`. Use a device/app receipt where the platform permits it, and track provider acceptance separately. Include the recipient-record ID in push data so the mobile app can fetch current content, check expiry, deduplicate against socket delivery, and report viewed state. Configure provider TTL/APNs expiry to match `expires_at`, while recognizing OS scheduling and force-stop limits. For General, adding push must still use only the persisted recipient snapshot, whether it came from `users_list` or online presence. Device tokens could be embedded in a bounded user-to-device structure inside an existing collection, but a proper device-registration collection is the usual next schema extension; it is not implemented in this browser-first three-collection version. For closed-browser delivery, Web Push plus a service worker is likewise a separate channel.

## Primary references

- https://socket.io/docs/v4/delivery-guarantees/
- https://socket.io/docs/v4/redis-adapter/
- https://github.com/panva/jose
- https://mongoosejs.com/docs/production/indexes.html
- https://firebase.google.com/docs/cloud-messaging/android/receive-messages
- https://developer.apple.com/documentation/usernotifications/setting-up-a-remote-notification-server

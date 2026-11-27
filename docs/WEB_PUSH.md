> Android addition: this release also supports FCM fallback for registered Android installations; see [ANDROID_FCM.md](ANDROID_FCM.md). The collection count is now five. Browser registration and Web Push APIs below remain unchanged.

# Socket-first Web Push

This update sends standard Web Push directly to browser push endpoints with the open-source `web-push` library. No paid notification platform or Firebase SDK/account is required. Browser-vendor delivery infrastructure is still involved; hosting/database/bandwidth costs remain yours.

## Delivery rule

The rule is **per user**, not per device. For an assigned, active notification:

1. Try all authenticated active sockets belonging to the user.
2. Accept a matching acknowledgment from any socket as receipt. Persist `is_sent=true`; do not use Web Push for that attempt.
3. If no socket exists, try Web Push immediately. If sockets exist but none gives a valid receipt, wait for `ACK_TIMEOUT_MS` (default 3000) before fallback.
4. Send a generic push to the user's registered subscriptions (maximum 10). Store each accepted endpoint hash on the notification; subsequent worker attempts skip accepted endpoints.
5. If neither channel works, keep the notification pending and retry while it remains active. Push failures back off up to five minutes. HTTP 404/410 removes an invalid subscription. Expired/viewed notifications do not generate new push messages.

Dispatch returns HTTP 202 after recipient persistence, without waiting for delivery. A bounded worker processes up to 10 users concurrently, with database leases for concurrent worker claims. A periodic scan now includes offline users. Recipient and General-audience rules are unchanged: General without `users_list` still snapshots only online users. To target offline General recipients, provide `users_list` at definition creation, as before.

## Configure

Requires Node 22.13+ and MongoDB. Keep your existing JWT verification and MongoDB settings.

```bash
cd notification-service
npm ci
npm run push:keys
```

Generate the keys **once** and copy the output into this project's `.env`:

```env
VAPID_PUBLIC_KEY=your-generated-publicKey
VAPID_PRIVATE_KEY=your-generated-privateKey
VAPID_SUBJECT=mailto:your-real-contact@example.com
ALLOWED_ORIGINS=http://localhost:3001,http://localhost:5173
```

Use your real contact email. VAPID keys are separate from JWT authentication keys. Never put the VAPID private key in the frontend. No private keys are included in this package. All three VAPID values must be configured together. Omit all three to retain socket-only operation.

Default supported push endpoint hosts are `fcm.googleapis.com`, `updates.push.services.mozilla.com`, and `web.push.apple.com`. Add another verified browser-vendor endpoint host using the optional comma-separated `PUSH_ENDPOINT_HOSTS`; never add arbitrary or private hosts. Endpoint validation blocks using the registration API as an arbitrary outbound HTTP proxy.

Restart:

```bash
npm run dev
```

Or use `npm run build` followed by `npm start`.

## Authenticated endpoints

All endpoints below use the existing recipient JWT. The service derives the user from its verified `sub`; the request does not accept a user ID.

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/push/config` | Return enabled status and public VAPID key only |
| POST | `/api/push/subscriptions` | Register/update/rebind a subscription |
| DELETE | `/api/push/subscriptions` | Stop the authenticated user's subscription |

POST body:

```json
{
  "endpoint": "https://fcm.googleapis.com/fcm/send/browser-subscription",
  "keys": { "p256dh": "browser-generated-key", "auth": "browser-generated-secret" },
  "binding_secret": "browser-generated-43-character-base64url-secret"
}
```

DELETE body contains `endpoint` and `binding_secret`. These values are produced/managed by the supplied login frontend; do not manually substitute the placeholder keys above. An existing endpoint cannot be transferred to another account without its browser-held binding secret. A shared browser profile's subscription follows its latest successful login registration. Multiple tabs can maintain different socket users, but one browser subscription is associated with one account at a time.

The new MongoDB collection is `Push_subscriptions`. Unique endpoint and user indexes are created at normal service startup. Existing notification records need no destructive migration. Inbox JSON adds `push_accepted_at` and `push_accepted_count`.

## State semantics

- `is_sent=true` / `sent_at`: a matching socket receipt was persisted, as in the original service.
- `push_accepted_at` / `push_accepted_count`: a push provider accepted requests. This is **not** proof a browser displayed or a person read the notification.
- `is_viewed=true`: the authenticated user marked the inbox card viewed. Showing/clicking a generic popup alone does not mark viewed.

The inbox remains available after push acceptance. On the next login it hydrates normally, and socket replay can confirm receipt. Browser IndexedDB prevents the same notification ID from displaying twice through the supplied socket/push popup handlers within that browser profile. It also ignores expired messages and queued messages for an old account after switching accounts.

Exactly-once external delivery cannot be guaranteed: a process can fail after a provider accepts a request but before the acceptance is saved. Browser deduplication mitigates repeat popups; other browser profiles/devices have independent state. Already accepted vendor messages cannot be recalled. No browser delivery guarantee is claimed for disabled permissions, sleeping/offline devices, expired messages, or cleared site storage.

## Login frontend

Use the sibling `notification-login-demo`, which includes `public/push.js` and `public/sw.js`. This service's original Vite sample remains a socket client and does not register Web Push itself.

Use `http://localhost:3001` for development and HTTPS for deployment. Browser support and OS permissions apply. The webapp is still a development-only, passwordless demo.

The login frontend retains opted-in subscriptions on logout, as requested for logged-out alerts. Both socket and push popups intentionally show generic text. Private content remains behind login. Stop alerts using **Stop browser alerts** while signed in, or revoke notification permission in browser settings while signed out. Another account login rebinds this browser's existing subscription with its binding proof. If site storage is cleared, re-enable/reset the browser subscription; do not share binding secrets or subscription endpoints.

## Testing

```bash
npm run typecheck
npm run build
npm test
```

The service suite covers auth, existing dispatch/inbox behavior, socket priority, timeout fallback, offline push, subscription ownership and endpoint validation, transient retries, provider acceptance, and invalid-subscription cleanup. Vendor HTTP is mocked; MongoDB and Socket.IO are real in integration tests.

See the combined package's `START_HERE.md` for manual browser tests and `verify-integration.mjs` for a test spanning both projects.

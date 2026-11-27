# Android FCM fallback after Socket.IO

This update extends the existing notification service with native Android Firebase Cloud Messaging (FCM). Existing browser Web Push stays available. Native iOS push registration and APNs delivery are **not implemented** in this phase; iOS keeps its existing socket path. Offline iOS-only recipients stay pending until a socket reconnects or the notification expires.

## Delivery rules

The existing rule is per **user**, not per device:

1. An active notification is assigned/persisted using the existing Individual/Group/General APIs.
2. Try the user's authenticated sockets first.
3. A matching acknowledgment from any socket is persisted as receipt (`is_sent=true`). Do not send FCM or Web Push for that attempt.
4. If no socket is available, fall back immediately. If sockets are connected but none acknowledges successfully within `ACK_TIMEOUT_MS` (default 3000), fall back after the timeout.
5. Native Android devices use FCM. Browser subscriptions use Web Push. These are independent registered destinations, not two sequential delivery attempts for one destination.
6. Keep failed assignments pending and retry before expiration. Accepted installations are skipped on later fallback attempts, including after restart. A later socket session can still confirm receipt and hydrate its inbox.

An ACK on Bob's browser or iOS app also suppresses FCM to Bob's Android devices. This is the same per-user rule used in the Web Push phase. Multiple users still receive their own independent assignments.

No changes to the existing notification creation/dispatch payloads are needed. General definitions without `users_list` still target only the online snapshot. To assign General notifications to known offline users, include `users_list` at definition creation.

## 1. Server Firebase setup

1. Create or select a Firebase project you own at https://console.firebase.google.com/.
2. Register the Android app in that project with its **actual Android application ID/package name** (for example `com.yourcompany.yourapp`). Use the same project for server credentials and Android app configuration.
3. Ensure the **Firebase Cloud Messaging API (HTTP v1)** is enabled for that project.
4. On Google Cloud, use an attached service account/workload identity with permission to send FCM messages. The Admin SDK supports Application Default Credentials (ADC).
5. For local development or a server outside Google Cloud, obtain a service-account JSON key from your project's service-account settings, and keep it in a private server-only location. Grant the server identity the appropriate FCM send permissions (for example the Firebase Cloud Messaging API Admin role where appropriate). Do not put this JSON in the mobile app or commit it to your source repository.

Install dependencies from this updated package:

```bash
cd notification-service
npm ci
```

Keep your existing MongoDB, allowed-origins, JWT issuer/audience, and public-key/JWKS settings. Add to the service `.env`:

```env
FCM_ENABLED=true
FCM_PROJECT_ID=your-firebase-project-id
FCM_ANDROID_PACKAGE_NAME=com.yourcompany.yourapp
FCM_ANDROID_CHANNEL_ID=notifications

# Use an absolute server path when supplying a JSON file. Forward slashes work on Windows.
GOOGLE_APPLICATION_CREDENTIALS=C:/secure/firebase-service-account.json
```

Replace the project and package placeholders. On Linux, an example path is `/opt/notification-secrets/firebase-service-account.json`. On Google Cloud with a configured runtime identity, omit `GOOGLE_APPLICATION_CREDENTIALS` and use ADC. The Firebase service-account credential is distinct from your app's JWT signing/verification keys and the browser's VAPID keys. Do not paste credential JSON into requests, frontend code, or a chat.

FCM is **off by default**: `FCM_ENABLED=false` (or omitted). Enabled FCM requires both project and package settings; startup validates those settings. Credential permission/project errors can still surface at the first send. Nothing here introduces Firebase Authentication: your notification REST/socket authentication still verifies the app's existing JWT.

Restart with `npm run dev`, or build using `npm run build` and then `npm start`.

## 2. Android app setup (required on your side)

No Android app project was supplied for this update, so this archive updates the backend and includes HTTP helpers/instructions; it does not modify an APK.

- Add Firebase to the Android app using its project's `google-services.json` and Firebase Messaging SDK (or the corresponding supported SDK for React Native/Flutter).
- Request notification permission on Android 13+ and create a notification channel whose ID matches `FCM_ANDROID_CHANNEL_ID` (default `notifications`).
- Generate an installation UUID and a 32-byte cryptographically random binding secret encoded as unpadded base64url (43 characters). Persist both in device-local secure storage; never use `Math.random()` for this secret. Keep them stable across logins/token refreshes for this installation.
- After app login, get the FCM registration token and POST it to the endpoint below using **the app's existing access JWT**.
- Listen for FCM token refresh events and re-register the new token with the **same installation ID and binding secret**. Re-register on login to bind this installation to the current account. Serialize account/token updates so an old login's asynchronous callback cannot rebind a newer session.
- Only run this FCM enrollment code when the native platform is Android. Do not register browser or iOS tokens here.
- Keep the socket listener and matching receipt ACK. An ACK means the app accepted the notification into its inbox; show an in-app/local alert if desired.

The included `examples/android-device-registration.ts` is a framework-neutral HTTP helper. It accepts a token obtained by the actual Android SDK; it does not generate FCM registration tokens.

## 3. Authenticated mobile API

Use the existing `Authorization: Bearer <app-access-token>` header on every endpoint. All ownership is derived from the verified JWT user ID; client-supplied `user_id` is rejected.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/fcm/config` | Android FCM enabled status, configured package and notification channel |
| POST | `/api/fcm/devices` | Register/rebind an Android installation or refresh its token |
| GET | `/api/fcm/devices` | List the current user's installations; never returns registration tokens/proofs |
| DELETE | `/api/fcm/devices/:installationId` | Remove this user's installation using its binding proof |

POST body:

```json
{
  "platform": "android",
  "installation_id": "2da5b871-e4cc-46b3-bfe8-bff182b906a6",
  "registration_token": "REAL_FCM_TOKEN_FROM_YOUR_ANDROID_APP",
  "binding_secret": "DEVICE_GENERATED_BASE64URL_SECRET_43_CHARACTERS"
}
```

The token/secret above are descriptive placeholders; use real values from the installation. The binding secret must be 43–64 base64url characters. Registration is idempotent and returns `201`. Maximum: 10 registered Android installations per user. `platform=ios` and unknown fields are rejected. FCM-disabled registration returns `503 FCM_DISABLED`.

DELETE body:

```json
{ "binding_secret": "THE_SAME_DEVICE_GENERATED_BINDING_SECRET" }
```

Deletion is idempotent and scoped to both the authenticated owner and proof. Registering a previously bound installation with the wrong proof returns `409 DEVICE_BOUND`. A registration token cannot be assigned to two installation IDs; a duplicate returns `409 DEVICE_CONFLICT`. Tokens cannot be reliably classified as Android/iOS from their string alone; Android enrollment is an explicit client contract, with the configured Android package restriction also included in sends.

The registration API accepts proof of possession of the installation secret; this is not device attestation. It lets the same physical installation safely move between authenticated accounts without another user claiming an existing installation merely by supplying its UUID.

## 4. Native message behavior

The backend sends a conventional Admin SDK `notification + data` message with Android-specific settings. No APNs payload is built. The visible text is deliberately generic:

- Title: `New notification`
- Body: `Open the app to view your notification.`

Data fields are strings: `id` (recipient notification ID), `notification_id` (definition ID), `user_id`, and `expires_at`. Android priority is high for this user-visible alert. TTL never exceeds remaining notification lifetime or FCM's 28-day maximum. An Android notification tag based on the stable recipient ID reduces repeated tray entries for the same message.

For the compatible AndroidConfig message path used here, Android normally displays notification messages automatically while the app is backgrounded and sends data with the launch intent. When foregrounded, the app's messaging callback handles the message and decides whether to show an alert. Follow the SDK's current native/platform integration documentation for your app. Do not create a second local notification for an FCM background notification that Android has already displayed.

Use the stable `id` to merge/deduplicate socket and FCM events in the mobile inbox. Reject expired messages and verify `user_id` matches the active user before showing private data. Clicking an alert should open the authenticated inbox, not automatically mark it read. Notifications already queued at a provider cannot be recalled, and system-rendered alerts can still appear after logout/account switch; their content is therefore generic.

## 5. Logout and account switching

Registration persists until explicitly removed or an invalid token is pruned. To **stop alerts on logout**, call DELETE while the user's JWT is still available, then clear login credentials. To **allow logged-out generic alerts**, retain the registration deliberately. The browser registration/logout policy remains as implemented previously.

A subsequent login on the same installation can update ownership only with the same binding secret. Reinstalling/clearing secure storage should create a new installation/proof and use the current SDK token. Old uninstalled tokens are pruned when FCM reports them invalid/unregistered. Avoid storing or displaying another account's private data after switching users.

## 6. Persistence and retry semantics

This version adds a fifth collection, `Fcm_devices`, with unique installation/token-hash indexes. Tokens and proofs are not included in API list responses or error logs. Existing notifications require no destructive migration; new optional fields default safely on old rows.

Inbox JSON adds:

- `fcm_accepted_at`: last FCM provider acceptance timestamp.
- `fcm_accepted_count`: installations accepted by FCM for this recipient record.
- `fcm_last_error_code`: last sanitized SDK error code, if any.

`is_sent` and `sent_at` retain their existing **socket receipt** meaning. Provider acceptance alone does not prove that Android displayed an alert, that the app received it, or that the user read it. `is_viewed` only changes through the existing authenticated viewed endpoints/socket event. The inbox stays available after FCM acceptance.

Invalid/unregistered token errors remove only the matching old token version, so a concurrent refresh is preserved. Generic `invalid-argument` failures do not delete tokens because they may describe payload/configuration problems. Transient errors retry with exponential backoff, jitter, at least one minute, and `Retry-After` when available in SDK errors. Device cooldown persists across notifications/restarts. Quota/auth errors also pause new FCM sends for that worker instance; other instances retain per-device persisted cooldowns. Socket and Web Push paths can continue independently.

Workers retain a renewable, owner-checked lease during long provider requests. Provider acceptance is persisted per installation to avoid ordinary repeat sends after restart. A crash between external acceptance and database persistence can still cause a repeated send. A socket arriving after fallback starts cannot cancel an already in-flight FCM request. Exactly-once provider delivery is not guaranteed.

Socket presence in this package is local to a single Socket.IO server. For multiple service instances, shared Socket.IO rooms/presence and routing must be implemented before relying on a global socket-first guarantee across nodes.

## 7. Manual tests

1. Configure real Firebase credentials and install the configured Android app on a device with Google Play services. Allow notifications and register its real token while logged in as Bob.
2. Keep Bob's socket connected and acknowledging. Dispatch Individual to `bob` with your existing Postman workflow. Expect socket receipt, `is_sent=true`, and `fcm_accepted_count=0` for that new notification.
3. Background/disconnect the mobile socket and ensure no other Bob browser/app socket is acknowledging. Dispatch a **new** notification. Expect FCM fallback and a generic Android alert, subject to device/OS/network restrictions.
4. Use a test socket client that intentionally does not ACK. Expect FCM only after the ACK timeout.
5. Reopen/login. Hydrate the inbox and merge by ID; an FCM provider acceptance did not mark the notification viewed.
6. Exercise Android token refresh and logout removal. Confirm Bob's registrations never receive Cary's assigned notifications.
7. Keep iOS using its current socket code without calling the mobile registration endpoint. Offline iOS alone remains pending; no native iOS fallback is added.

Force-stopping an Android app, denying notification permission, missing notification channels, missing Google Play services, or OEM power restrictions can prevent/delay visible alerts. FCM does not bypass those restrictions.

## Verification and source documentation

```bash
npm run typecheck
npm run build
npm test
npm run frontend:build
```

Automated integration tests use real MongoDB, JWT verification and Socket.IO; Firebase sends are injected mocks. Tests cover socket-first behavior, timeout fallback, native platform validation, ownership/proof, token rotation and cleanup, independent browser/mobile fallback, provider acceptance, restart deduplication, transient retries and expiry. A physical Android/Firebase delivery test still requires your project credentials and a real app/device. No credential or real FCM token is packaged.

Official references:

- https://firebase.google.com/docs/admin/setup
- https://firebase.google.com/docs/cloud-messaging/send/admin-sdk
- https://firebase.google.com/docs/cloud-messaging/android/get-started
- https://firebase.google.com/docs/cloud-messaging/android/receive-messages
- https://firebase.google.com/docs/cloud-messaging/error-codes
- https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan

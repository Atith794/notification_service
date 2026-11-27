# Notification lifecycle and authenticated browser popups

This bundle contains the latest Android-FCM-capable notification backend and the updated browser login demo. Keep the two project directories beside each other. Preserve your local `.env` and credentials. Run `npm ci` in both projects, restart both servers, and reload the browser page so `/sw.js` updates. Existing JWT, VAPID, Firebase and MongoDB settings remain applicable. No actual credentials are included.

## 1. Actual message while logged in

The browser popup now shows the real title and message when an open app page has a valid login for the notification's recipient. This works for socket-triggered popups and Web Push fallback. The service worker requests content from an open page; that page fetches `GET /api/notifications/:recipientRecordId` with its current JWT. The server enforces recipient ownership and active expiry. No login token or private notification body is stored in the service worker or added to generic Web Push payloads.

When no matching authenticated page responds (closed page, logout, expired token, wrong account, or a page unable to respond within 1.5 seconds), the popup remains generic. Logout/page exit closes private popups on a best-effort basis; content already displayed by the OS may have been visible or retained. Desktop notification appearance and text truncation depend on the OS/browser.

Clicking a popup focuses the existing app without reloading away its in-memory token. It does not automatically mark viewed. Login remains required for private inbox content after logout. Update both backend and login app; older frontends do not implement the authenticated content request handler.

## 2. Seven-day retention

MongoDB TTL indexes on `expires_at` remove BOTH `Notification_type` definitions and `Notification` recipient records **seven days after expiry**, whether sent/viewed or pending. Example: expires December 1 at 10:00 UTC -> eligible for deletion December 8 at 10:00 UTC. The TTL monitor deletes in the background, so physical removal may lag. APIs enforce the seven-day reuse cutoff even before MongoDB finishes deleting.

Expiry still prevents inbox display/delivery immediately; retention does not extend delivery lifetime. No push/browser/FCM device registrations are deleted by this policy. Draft definitions that have never been dispatched have no expiry and are not subject to this expiry-based cleanup. Existing old records become eligible when the new indexes are created; no manual migration is needed with the supplied previous schema. Existing custom TTL/non-TTL indexes on the same field may need deliberate reconciliation if you added them separately.

The retention policy is fixed at 604800 seconds. See `notification-service/src/models.ts`.

## 3. Find expired notifications as the sender

```http
GET /api/notification-types?status=expired&limit=30
Authorization: Bearer <creator-or-admin-JWT>
```

Supported `status` values: `all` (default, includes drafts and retained records), `active`, `expired`. Existing paging with `before` is supported. Only the creator/authorized admin can list definitions. The response includes `is_expired`, `reusable_until`, and `reuse_source_id`.

## 4. Reuse an expired notification

```http
POST /api/notification-types/<OLD_DEFINITION_ID>/reuse
Authorization: Bearer <creator-or-admin-JWT>
Content-Type: application/json

{ "expiration_time": 3600 }
```

`expiration_time` is a new lifetime in seconds from the NEW dispatch (1–2592000). Omitting `users_list` copies the exact recipient snapshot of the previous dispatch, including Group and online-snapshot General notifications. It does not recalculate the current group membership or add newly online users.

To replace the recipients entirely:

```json
{
  "expiration_time": 7200,
  "users_list": ["alice", "bob", "cary"]
}
```

The list is deduplicated, must be nonempty, and respects `MAX_RECIPIENTS`. A replacement list is accepted for reused Individual, Group or General definitions. It does not edit a Groups record. A source with no original recipients needs an explicit nonempty replacement list.

The response is HTTP 202 with the NEW definition ID, new expiry, recipient count and `reuse_source_id` pointing to the old definition. Reuse immediately dispatches the new generation; do not make an additional create/dispatch call. Each POST creates another send; avoid double-click/repeated POST submissions. If a new generation remains Draft after a transient dispatch error, find it through the creator definition list and resume its `/dispatch` with `{}` instead of creating another reuse generation.

The original expired definition is retained with its original expiry/read history until its deletion date. New recipient IDs, socket receipts, push/FCM acceptance, attempts and viewed status start fresh. Reusing does not postpone the original's deletion. This avoids late ACKs for an old notification confirming a new send. You may reuse a new generation again once it expires within its own retention window.

Authorization requires the existing `notifications:write` and `notifications:send` scopes, creator/admin access, and `notifications:broadcast` for General. A recipient-only login token cannot reuse another sender's definition. Active/draft sources return 409; after seven days an existing record returns 410 (or 404 if already purged).

## Delivery remains unchanged

Socket.IO first; matching ACK on any client suppresses fallback for the user. Otherwise native Android uses FCM and browsers use Web Push. Native iOS stays socket-only. Notifications remain unread until explicitly marked viewed. FCM still displays generic mobile alerts in this update; the new actual-message behavior is for the browser/login app requested here.

## Validation

Run `npm run typecheck`, `npm run build`, `npm test`, and `npm run frontend:build` in the service; `npm run check` and `npm test` in the login demo. Tests exercise actual MongoDB TTL deletion with an accelerated test-only TTL monitor, seven-day boundary rules, copied/replaced recipients, fresh delivery state, auth checks, recipient content access, and authenticated/generic popup behavior including logout races. Real browser OS popups and Firebase vendor delivery require your local browser/device setup; automated provider calls remain mocked.

Earlier README files describe the baseline; this file takes precedence for retention/reuse and browser popup content.

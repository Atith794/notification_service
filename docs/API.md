> Android FCM endpoints and status additions: see [ANDROID_FCM.md](ANDROID_FCM.md). Existing notification endpoints below retain their request contracts.

# REST API and Socket.IO contract

Base URL: `http://localhost:4000/api`. All `/api` endpoints require `Authorization: Bearer <existing-access-token>`. User identity comes from verified `sub`; no caller-supplied `user_id` is accepted for reading/counting/viewing. In dispatch bodies, `user_id` is strictly a recipient address.

All timestamps are UTC ISO 8601 strings. Object IDs are 24 hexadecimal characters. Bodies reject unknown fields. IDs and text are strings; expiration duration is a JSON number. Response examples use illustrative IDs/times, not real credentials.

## Endpoint overview

| Method and path | Permission | Request |
| --- | --- | --- |
| `POST /notification-types` | `notifications:write` | Definition body below |
| `GET /notification-types` | `notifications:write`; own definitions, or all for admin | `?limit=30&before=<id>` |
| `POST /notification-types/:id/dispatch` | `notifications:send` + owner; General also needs broadcast; Group also needs group ownership | Individual/Group/General body below |
| `POST /groups` | `groups:write` | `{ "Group_Name": "Team", "users_list": ["alice", "bob"] }` |
| `GET /groups` | Valid token; own groups or groups containing caller, all for admin | `?limit=30&before=<id>` |
| `PATCH /groups/:id/members` | `groups:write` + group owner | `{ "add": ["carol"], "remove": ["bob"] }` |
| `GET /notifications` | Valid token; own records | `?limit=30&before=<id>&unread=false` |
| `GET /notifications/unread-count` | Valid token; own records | No body |
| `PATCH /notifications/:id/viewed` | Valid token; own active record | `{}` |

The signed `notification_admin` role bypasses the write scopes/ownership rules in the table. It does not bypass recipient ownership in notification reading or viewing.

Public `GET /health` returns `200 { "status": "ok" }` when MongoDB is connected, otherwise `503 { "status": "unavailable" }`.

## Definition creation and listing

`POST /notification-types`:

```json
{
  "description": "Invoice payment reminder",
  "title": "Invoice due",
  "message": "Your invoice is due tomorrow.",
  "expiration_time": 86400,
  "type": "Individual"
}
```

- `description`: internal description, trimmed, 1–1,000 characters.
- `title`: visible heading, trimmed, 1–160 characters.
- `message`: visible plain-text body, trimmed, 1–5,000 characters.
- `expiration_time`: integer seconds, 1–2,592,000, counted from dispatch.
- `type`: exactly `Individual`, `Group`, or `General`.
- `users_list`: optional for **General only**. Supply a nonempty array of valid user IDs to assign notifications to exactly those users, including offline users. Duplicates are removed. Unique size is bounded by `MAX_RECIPIENTS` (default 1000), and the input array can contain at most 10000 entries. Empty arrays, null, invalid IDs, and this field on other notification types return 400. Oversized unique lists return 413 at creation. Omitting it selects online users at dispatch, preserving the earlier behavior.

Creation saves this immutable audience but does not send notifications or create recipient records. Dispatch is still required. Definition responses include `users_list` as an array when configured or `null` when omitted. `targeted_count` remains zero until dispatch. See [GENERAL.md](GENERAL.md) for a full example.

201 response, using the common definition shape:

```json
{
  "data": {
    "id": "507f1f77bcf86cd799439011",
    "description": "Invoice payment reminder",
    "title": "Invoice due",
    "message": "Your invoice is due tomorrow.",
    "expiration_time": 86400,
    "type": "Individual",
    "created_user_id": "sender-123",
    "users_list": null,
    "dispatch_state": "Draft",
    "target_key": null,
    "targeted_count": 0,
    "dispatched_at": null,
    "expires_at": null,
    "created_at": "2026-11-20T10:00:00.000Z",
    "updated_at": "2026-11-20T10:00:00.000Z"
  }
}
```

`GET /notification-types` returns 200 `{ "data": [<definition>, ...], "next_cursor": "<id-or-null>" }`. `limit` defaults to 30, maximum 100. Results are ordered by decreasing `_id`; `before` is an exclusive cursor. The internal snapshot recipient array is not exposed. Definitions cannot be edited/deleted through this API so dispatched content and references remain stable.

## Dispatching

Send to `POST /notification-types/<definition-id>/dispatch`. The definition fixes the notification type; the request only selects its target.

| Definition type | Exact body |
| --- | --- |
| Individual | `{ "user_id": "alice" }` |
| Group | `{ "group_id": "507f191e810c19729de860ea" }` |
| General | `{}` |

Group IDs must exist and belong to the caller unless the caller is an administrator. Members are the stored `users_list` snapshot. Empty groups and online-only General dispatches with zero connected users are valid zero-recipient dispatches. General definitions with `users_list` instead use only the configured IDs, including offline recipients; an empty configured list is rejected during creation.

202 response:

```json
{
  "data": {
    "id": "507f1f77bcf86cd799439011",
    "description": "Invoice payment reminder",
    "title": "Invoice due",
    "message": "Your invoice is due tomorrow.",
    "expiration_time": 86400,
    "type": "Individual",
    "created_user_id": "sender-123",
    "users_list": null,
    "dispatch_state": "Dispatched",
    "target_key": "Individual:alice",
    "targeted_count": 1,
    "persisted_count": 1,
    "dispatched_at": "2026-11-20T10:01:00.000Z",
    "expires_at": "2026-11-21T10:01:00.000Z",
    "created_at": "2026-11-20T10:00:00.000Z",
    "updated_at": "2026-11-20T10:01:00.000Z"
  }
}
```

`Dispatched` means recipient fan-out completed; receipt is asynchronous. Repeating the same call is safe and does not create another recipient row or change its expiry. Using a different target for the same definition returns 409. Retrying General preserves its original recipient snapshot. An unlisted user is never added later, while a listed offline recipient can receive their assigned pending record when they reconnect before expiry. For online-only General, users offline at dispatch are excluded. To send again, create a new definition.

The endpoint normally finishes bounded persistence before returning 202. A crash or database error can leave `Dispatching` after some records were inserted; the background worker resumes it from the stored snapshot. If expiry arrives first, it becomes `Expired` and the worker does not add any more records. A received 500 or a lost HTTP response does not prove no writes occurred; retry the same definition ID and target. Do not create a new definition automatically in response to a dispatch timeout.

## Groups

`POST /groups` returns 201; `PATCH /groups/:id/members` returns 200, both with:

```json
{
  "data": {
    "id": "507f191e810c19729de860ea",
    "Group_Name": "Team",
    "created_user_id": "sender-123",
    "users_list": ["alice", "bob"],
    "created_at": "2026-11-20T10:00:00.000Z",
    "updated_at": "2026-11-20T10:00:00.000Z"
  }
}
```

`Group_Name` is trimmed, 1–120 characters. `users_list` defaults to `[]`; duplicates are removed. IDs are 1–128 characters, without surrounding whitespace/control characters. Group size is limited by `MAX_RECIPIENTS`. Membership `add` and `remove` default to `[]`, are idempotent set operations, and may not contain the same ID in both arrays. Version-checked updates prevent silent lost membership changes. After three conflicting concurrent edits the API returns 409 and the caller can retry.

`GET /groups` returns 200 `{ "data": [<group>, ...], "next_cursor": "<id-or-null>" }` using the same pagination rules as definitions. Group creation, membership changes, and group dispatch do not depend on sockets or on whether members are online.

## Inbox, unread count, and viewed state

`GET /notifications?limit=30&unread=false` returns 200:

```json
{
  "data": [
    {
      "id": "507f1f77bcf86cd799439012",
      "notification_id": "507f1f77bcf86cd799439011",
      "title": "Invoice due",
      "message": "Your invoice is due tomorrow.",
      "type": "Individual",
      "expires_at": "2026-11-21T10:01:00.000Z",
      "created_at": "2026-11-20T10:01:00.000Z",
      "is_sent": true,
      "is_viewed": false,
      "sent_at": "2026-11-20T10:01:01.000Z",
      "viewed_at": null
    }
  ],
  "unread_count": 1,
  "next_cursor": null
}
```

`data` contains only the caller's unexpired records; `unread=true` restricts it to `is_viewed=false`. `unread=false` means all active records, not only viewed records. `unread_count` always counts all the caller's active unviewed records, independent of the current page. `limit` defaults to 30, maximum 100; pass `before=<next_cursor>` for the next page. The payload `id` is the **recipient record** ID, while `notification_id` identifies its definition. Reading the inbox changes neither status flag.

`GET /notifications/unread-count` returns 200:

```json
{ "data": { "unread_count": 1 } }
```

`PATCH /notifications/<recipient-record-id>/viewed` with `{}` returns 200 using the common state payload:

```json
{
  "data": {
    "id": "507f1f77bcf86cd799439012",
    "is_sent": true,
    "is_viewed": true,
    "sent_at": "2026-11-20T10:01:01.000Z",
    "viewed_at": "2026-11-20T10:05:00.000Z"
  }
}
```

Repeats retain the original viewed timestamp. Another user's record, an unknown record, or an expired record returns 404. There is no client API to alter `is_sent`, unview a notification, or set a user ID for these operations. Expired rows remain in MongoDB but are excluded from the active inbox/count and cannot be marked viewed.

## Socket connection

Default Socket.IO namespace `/`, default transport path `/socket.io`. Use the Socket.IO client protocol, not a raw WebSocket client.

```ts
const socket = io('http://localhost:4000', {
  auth: callback => callback({ token: currentAccessToken }),
  forceNew: true
});
```

Only `auth.token` is used for this connection. Do not send room names or a user ID to authenticate. The backend supports normal Socket.IO polling/WebSocket upgrade. The full browser example creates both independent sockets, handles token replacement and REST synchronization, and cleans up listeners.

### Server → client events

| Event | Payload | Client response |
| --- | --- | --- |
| `session:ready` | `{ "user_id": "alice", "expires_at": "<JWT-expiry-ISO>" }` | None; hydrate inbox using REST |
| `notification:receive` | The inbox notification payload shown above | Required Socket.IO callback with receipt below |
| `notification:state` | The state payload shown above, without a surrounding `data` wrapper | None; merge state and refresh unread count |
| `auth:expired` | No payload | Obtain token from existing auth owner, then intentionally reconnect |
| Socket.IO `connect_error` | Error with `.data.code` for auth denial | `TOKEN_INVALID` or `TOKEN_EXPIRED`; replace token before reconnecting |

Receipt acknowledgment (the second argument of the receive listener):

```ts
socket.on('notification:receive', (notification, acknowledge) => {
  if (Date.parse(notification.expires_at) <= Date.now()) return;
  inboxById.set(notification.id, notification); // use monotonic state merging as in client.ts
  renderInbox();
  acknowledge({ ok: true, notificationId: notification.id });
});
```

The wire receipt is `{ "ok": true, "notificationId": "<recipient-record-id>" }`. The server ignores missing callbacks, `ok !== true`, wrong IDs, expired records/tokens, or receipts from a disconnected socket. Receipt confirmation is persisted before `notification:state` announces `is_sent=true`. Timeout or failure leaves the record pending. The receive payload normally has `is_sent=false` because it is sent before receipt confirmation.

### Client → server event

`notification:view` payload `{ "id": "<recipient-record-id>" }`. There is no `user_id` field. The server derives identity from the socket and applies the same expiry/ownership checks as REST. Callback:

```json
{
  "ok": true,
  "data": {
    "id": "507f1f77bcf86cd799439012",
    "is_sent": true,
    "is_viewed": true,
    "sent_at": "2026-11-20T10:01:01.000Z",
    "viewed_at": "2026-11-20T10:05:00.000Z"
  }
}
```

Failure callback:

```json
{ "ok": false, "error": { "code": "NOT_FOUND", "message": "Notification does not exist or has expired" } }
```

Viewed mutations are idempotent. A caller can retry after a lost callback, or use REST while its notification socket is disconnected. Server broadcasts the resulting state to all of that user's active sockets. Socket events have no notification creation, dispatch, group-management, or room-management commands; those writes use the authorized REST API.

## Errors

REST errors use `{ "error": { "code": "...", "message": "..." } }`; validation errors also include `details`, an array of Zod validation issues.

| HTTP status | Typical code | Meaning |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `TARGET_MISMATCH`, `GROUP_TOO_LARGE` | Invalid body/query/target |
| 401 | `TOKEN_INVALID`, `TOKEN_EXPIRED` | Missing, rejected, or expired token |
| 403 | `FORBIDDEN`, `ORIGIN_DENIED` | Scope, ownership, or origin denied |
| 404 | `NOT_FOUND` | Missing/unauthorized recipient record or unknown resource/route |
| 409 | `ALREADY_DISPATCHED`, `CONCURRENT_UPDATE`, `CONFLICT` | Retargeting or conflicting update |
| 413 | `TOO_MANY_RECIPIENTS`, `BODY_TOO_LARGE` | Configured recipient/body limit exceeded |
| 429 | `RATE_LIMITED` | IP/user request limit exceeded |
| 500 | `INTERNAL_ERROR` | Persistence/processing failure; use safe idempotent retry |

No-Origin clients such as Postman can call the API and receive streams only with a valid token and the applicable permissions. CORS/origin settings do not prove that a client is authenticated.

## cURL examples

These examples use Bash. Replace tokens with tokens from your existing authentication backend and copy returned IDs. In Windows PowerShell, use `curl.exe` for cURL syntax, or use `requests.http` instead.

```bash
TOKEN='<sender access token>'
ALICE_TOKEN='<alice access token>'
BASE='http://localhost:4000/api'

curl -X POST "$BASE/notification-types" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"description":"Invoice reminder","title":"Invoice due","message":"Due tomorrow","expiration_time":86400,"type":"Individual"}'

DEFINITION_ID='<returned definition id>'
curl -X POST "$BASE/notification-types/$DEFINITION_ID/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"user_id":"alice"}'

curl "$BASE/notifications?limit=30" -H "Authorization: Bearer $ALICE_TOKEN"
curl "$BASE/notifications/unread-count" -H "Authorization: Bearer $ALICE_TOKEN"

RECIPIENT_ID='<id from alice inbox>'
curl -X PATCH "$BASE/notifications/$RECIPIENT_ID/viewed" \
  -H "Authorization: Bearer $ALICE_TOKEN" -H 'Content-Type: application/json' -d '{}'
```

For Group and General requests, see the executable request set alongside this document.

# General notifications with a supplied user list

Pass `users_list` when creating a General notification definition. The service will track recipient notifications only for those IDs. They do not need to be connected or to have previously logged into the notification service.

## Create

In Postman, use Authorization > Bearer Token with `{{sender_token}}`, and Body > raw > JSON:

```http
POST {{base_url}}/api/notification-types
```

```json
{
  "description": "Announcement for selected users",
  "title": "Project update",
  "message": "This notification is for Alice and Bob.",
  "expiration_time": 3600,
  "type": "General",
  "users_list": ["alice", "bob"]
}
```

Expect 201. Save `data.id` as `definition_id`. Creation saves the audience; no recipient delivery occurs until dispatch. `data.users_list` contains the deduplicated IDs, and `targeted_count` is zero until dispatch.

## Dispatch

Use the same authorized sender token:

```http
POST {{base_url}}/api/notification-types/{{definition_id}}/dispatch
```

```json
{}
```

Expect 202. Relevant fields within `data` are:

```json
{
  "users_list": ["alice", "bob"],
  "targeted_count": 2,
  "persisted_count": 2
}
```

The service creates one Notification record per distinct listed user. Online recipients receive attempts immediately. Offline recipients keep `is_sent=false` until they reconnect with a valid token and acknowledge receipt. The frontend must connect its notification socket after login. Acknowledgment updates `is_sent`; explicit viewing updates `is_viewed`. Both existing browser examples already implement these steps and need no changes.

An online user outside users_list receives no assignment from this definition. Logging in later does not add an unlisted user. IDs must match the recipient token's verified `sub`; the service does not check an external user directory. Misspelled/nonexistent user IDs remain pending until expiry rather than being replaced by online users.

## Rules

- `users_list` is optional and is supported only for General definitions.
- Supplied arrays must be nonempty; null, malformed IDs, and empty arrays return 400. No invalid list silently becomes an online broadcast.
- Duplicate IDs are removed. Unique recipients may not exceed `MAX_RECIPIENTS` (default 1000, configurable to 10000). Oversized unique lists return 413 at creation. The raw array may contain at most 10000 entries, independently of deduplication.
- Definition content/audience is immutable through the API. Create a new definition for a new send or different recipients. Repeating dispatch resumes the same snapshot and preserves IDs and expiry. Do not put users_list in the dispatch body.
- Dispatch still requires the definition owner and `notifications:send` plus `notifications:broadcast`, or a verified notification administrator. The existing generated sender token includes these scopes. Recipient JWTs do not acquire sending permission by being listed.
- Pending notifications are delivered only while unexpired. The duration begins at dispatch, not when a recipient logs in. Expired rows remain in MongoDB but are excluded from delivery, active inbox, and unread count.
- Multiple tabs/devices share the same recipient record and viewed state. Unlisted users do not get records, and no user-registration collection is added.

## Backward compatibility and upgrade

When users_list is **omitted**, General retains the previous online-only behavior: it snapshots currently connected authenticated users at dispatch. Definition responses show `users_list: null` for this mode. It is distinct from an explicitly empty list, which is rejected.

This change uses an optional `users_list` field in Notification_type. Existing documents without the field stay online-only, and the same three collections are used. No database migration, key change, new token claims, or frontend rebuild is required. Already-dispatched definitions retain their original audience, including old zero-recipient dispatches; create a fresh definition with a list to use the new behavior.

The implementation changes are in `src/validation.ts`, `src/models.ts`, `src/serializers.ts`, `src/routes.ts`, and `src/dispatch.ts`. To update a local copy, preserve its `.env` and development keys, apply the updated source, then restart `npm run dev`. For a compiled deployment run `npm run build` before restarting `npm start`. Dependencies have not changed.

Test by keeping Alice online and Bob offline, dispatching the example, and checking that both have recipient records while only Alice initially acknowledges. Log Bob in before expiry and confirm his pending record arrives. Keep a third user connected to verify that users outside the supplied list receive nothing from this dispatch. For users not supported by the fixed-Alice demo, use their own Socket.IO client/token or inspect their inbox through Postman with their recipient token.

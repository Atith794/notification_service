# Testing guide

## Preparation

If the authentication backend is not available yet, use the optional local utility in [DEV_TOKENS.md](DEV_TOKENS.md). It creates signed sender/Alice/Bob fixtures accepted by the unchanged verifier when configured with the generated public key.

1. Follow README setup and start MongoDB, backend, and browser frontend.
2. Obtain three access tokens from your existing authentication backend, valid for this service's configured issuer/audience. A sender needs `notifications:write notifications:send notifications:broadcast groups:write`. Alice and Bob need only valid tokens. Use their actual signed `sub` values as recipient IDs; the examples call them `alice` and `bob`.
3. Put tokens and user IDs in `docs/requests.http`, or use the cURL examples. Keep tokens out of source control.
4. Open `http://localhost:5173` in two browser tabs. Connect one with Alice's token and another with Bob's token. The UI displays the verified user ID after `session:ready`. Both application and notification sockets should have different destinations in DevTools Network. The notification flow still works if the unrelated application backend is stopped.
5. Use a fresh definition for every new test dispatch. Repeating dispatch on an old definition reuses the old snapshot by design.

## Individual

Create an Individual definition and dispatch `{ "user_id": "alice" }`. Alice receives one row; Bob receives none. Alice's status changes from awaiting receipt to receipt confirmed. Unread count increases by one. MongoDB has one `Notification` row with `user_id=alice`, `is_sent=true`, and `is_viewed=false`.

## Group and membership

Create a group containing Alice and Bob, including Alice twice to check deduplication. Create a Group definition and dispatch `{ "group_id": "<group-id>" }`. Both users receive it. The database has exactly two recipient records, not one shared group record. Add/remove members using the membership endpoint and verify the returned array. Changes affect future dispatches; they do not alter this dispatch's existing assignments. Try managing/sending to someone else's group with a non-admin token and expect 403.

## General without users_list (original online-only mode)

Keep Alice connected but disconnect Bob using the demo's Disconnect button. Open a second tab with Alice's token. Create a General definition and dispatch `{}`. The response reports one targeted user, and both Alice tabs can show the same notification ID. Bob receives no assignment. Connect Bob afterward: he still receives none from that dispatch. Retry the exact General dispatch: it must keep its original recipients. With all notification sockets disconnected, a fresh General dispatch succeeds with zero recipients.

## General with users_list (online and offline delivery)

Create a fresh General definition containing `"users_list": ["alice", "bob", "alice"]`. Its response must contain the deduplicated list `["alice", "bob"]`. Keep Alice online, Bob offline, and an unlisted user (for example Carol) online. Dispatch the definition with `{}`: targeted_count and persisted_count must both be 2. Alice receives it immediately, Bob has a pending record, and Carol has no assignment. Connect Bob before expiry: his existing record must be delivered and acknowledged. Repeat with everyone offline at dispatch: the same configured recipients still get records. Restart the backend before dispatching another listed definition to verify that the stored list is retained. Repeating dispatch must preserve recipient IDs and expiry.

Use a definition with a 3-second expiry and keep its listed recipient offline past expiry. Reconnecting must not deliver that record. Try empty/null/invalid lists, users_list on an Individual/Group definition, or a unique list above MAX_RECIPIENTS and verify rejection. Supplying users_list in the dispatch body is rejected; it belongs only in the creation body.

## Offline delivery

Disconnect Alice in all her tabs. Create a fresh Individual definition and dispatch it to Alice. Fetch Alice's inbox using REST while she is disconnected: the row exists with `is_sent=false`. Reconnect Alice before expiry and observe delivery/receipt confirmation. Repeat using a Group definition with an offline member. For General with users_list, all listed offline users already have assignments and can replay them before expiry. Without users_list, only users selected from the original online snapshot can replay unconfirmed records. Users outside either snapshot never receive assignments.

## Multiple tabs/devices and viewed consistency

Connect Alice in two tabs (or separate browser profiles/devices), then dispatch a fresh Individual notification to her. Both tabs show the same recipient-record `id`; MongoDB contains only one row for this definition/user pair. Click Mark as viewed in either tab. Both tabs update to Viewed and refresh unread count. Disconnect one tab, mark another fresh notification viewed in the other tab, then reconnect: REST hydration restores its viewed state. A newly connected device gets already-acknowledged records through the inbox API instead of another delivery event.

Try marking Alice's recipient record viewed using Bob's REST token and Bob's socket. Both must fail with `NOT_FOUND`. A viewed request uses the recipient record ID, not the definition ID. Repeating Alice's viewed request succeeds without replacing the first viewed timestamp.

## Acknowledgment retries and expiry

For a deliberate missing ACK, use a separate small client that logs but does not acknowledge `notification:receive`, or temporarily omit the acknowledgment in the browser listener. Disconnect other clients for that user. Dispatch a fresh record and observe the same ID repeatedly. `is_sent` remains false and `attempts` increases. Restore the correct callback acknowledgment and observe `is_sent=true`. A tab that does acknowledge must be sufficient even if another tab remains silent.

Create a definition with `expiration_time=3` while its recipient is offline. Dispatch it, wait more than three seconds, and reconnect. It must not be delivered or appear in the active inbox/count. A viewed request for it returns 404. It remains in MongoDB because audit retention is independent of delivery expiry. For browser display expiry, send while online and observe removal within the one-second expiry sweep after expiry.

## Authentication and token replacement

Call a protected API without a token, with malformed/expired tokens, or with a JWT for another issuer/audience: expect 401. Socket connections using these tokens must produce `connect_error`. Connect with a short-lived token and observe `auth:expired` and disconnect at expiry. Supply a fresh token using the form: it replaces the token and reconnects both independent socket instances. With a host `window.applicationAuth.getAccessToken({ forceRefresh: true })` bridge, verify the existing auth SDK handles refresh and the connection resumes without a manual form submission. No auth credentials or refresh tokens are sent to this service.

## Crash recovery and request retries

The automated integration suite simulates a process restart after persisting a General snapshot and only its first recipient record. The restarted worker must create only the missing records with the original snapshot and complete the dispatch. To inspect manually, prepare a moderate group, dispatch it, and interrupt/restart the backend during fan-out. Resume uses the stored snapshot; it does not recalculate current online users or membership. A dispatch repeated concurrently must still create one record per definition/user. If dispatch expired during an interruption, its unfinished state becomes Expired and no expired delivery is attempted.

## Automated checks

```bash
npm run typecheck
npm run build
npm test
npm run frontend:build
```

The suite uses actual MongoDB and Socket.IO connections and includes token validation, scope/ownership enforcement, receiver isolation, offline replay, duplicate-tab identity, ACK retry/wrong-ID handling, group membership, supplied General lists/online-only snapshots, idempotent concurrent dispatch, restart recovery, viewed synchronization, expired records, token-expiry disconnects, and exactly three application collections. It generates temporary signing material only inside tests and starts a dedicated temporary database rather than using your production/development URI.

On a machine without an existing cached MongoDB test binary, `mongodb-memory-server` downloads one on first run. If the download is blocked, provide a compatible local binary with `MONGOMS_SYSTEM_BINARY=/absolute/path/to/mongod` (PowerShell: `$env:MONGOMS_SYSTEM_BINARY='C:\path\mongod.exe'`) and rerun `npm test`.

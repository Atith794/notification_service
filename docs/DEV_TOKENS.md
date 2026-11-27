# Temporary tokens for local testing

Use this optional CLI utility while the real authentication backend is unavailable. It creates genuine RS256-signed JWTs for dummy users, and the notification backend still verifies signature, issuer, audience, expiration, permissions, and user identity. The running service has no login or token-generation endpoint. No changes to `src/auth.ts` are required.

## 1. Generate local keys and tokens

From the project root after `npm ci`:

```bash
npm run dev:tokens
```

The utility uses NODE_ENV from your existing `.env`/shell and refuses to run with production or another non-development environment. Run it only in your local development checkout. It creates `.dev-auth/auth-private.pem`, `.dev-auth/auth-public.pem`, and `.dev-auth/notification-service.postman_environment.json`. The whole directory is ignored by Git and is not included in the distributed project ZIP. Keep the private key local.

The console prints four token values and an expiry timestamp. Valid tokens expire after one hour. Running the command again reuses the existing key pair, generates new tokens, and updates the Postman environment file. Existing unexpired tokens remain valid. If you replace the key pair, restart the backend before using its new tokens.

| Output token | Verified user ID (`sub`) | Purpose |
| --- | --- | --- |
| `sender_token` | `sender-123` | Create/dispatch all three notification types and manage own groups |
| `recipient_token` | `alice` | Fetch, receive/acknowledge, and view Alice's notifications |
| `second_recipient_token` | `bob` | Test groups, isolation, and another user |
| `expired_recipient_token` | `alice` | Negative test: REST 401 / socket TOKEN_EXPIRED |

The sender receives `notifications:write notifications:send notifications:broadcast groups:write`. Recipients have no write scopes and are not administrators. For a one-token smoke test, use `sender_token` both as sender and recipient, and target `sender-123`; separate tokens are preferable for testing ownership.

## 2. Configure only your local notification backend

Merge these values into your development `.env` (or start from `.env.development.example`). Remove/comment out any existing `AUTH_JWKS_URL` line: the backend requires exactly one verification source. Preserve other local settings as appropriate.

```env
NODE_ENV=development
AUTH_ISSUER=urn:notification-service:local-dev
AUTH_AUDIENCE=notification-service
AUTH_PUBLIC_KEY_PATH=./.dev-auth/auth-public.pem
```

Use a local/development MongoDB database. Start MongoDB, then restart the notification backend from the project root:

```bash
npm run dev
```

These configuration values make the notification service trust the public half of the generated development key pair. An arbitrary string such as `dummy-token` or a JWT signed with a different key will still be rejected. The utility does not change your `.env` automatically and does not start any authentication server.

## 3. Import tokens into Postman

Click Import and select `.dev-auth/notification-service.postman_environment.json`, then select the imported environment. If your file picker hides dot directories, paste the full generated file path printed by the utility. After regenerating expired tokens, reimport/replace that environment or update the token variable values. Never share an exported environment containing these credentials outside your local test setup.

Use these HTTP requests with Body > raw > JSON where a body is shown. Authorization > Bearer Token takes only the variable, without the literal `Bearer` prefix.

Create with `{{sender_token}}`:

```http
POST {{base_url}}/api/notification-types
```

```json
{
  "description": "Local development test",
  "title": "Hello Alice",
  "message": "Testing with a temporary signed token.",
  "expiration_time": 3600,
  "type": "Individual"
}
```

Expect 201. Save `data.id` as `definition_id`. Dispatch using the same sender token:

```http
POST {{base_url}}/api/notification-types/{{definition_id}}/dispatch
```

```json
{ "user_id": "alice" }
```

Expect 202. Fetch using `{{recipient_token}}`:

```http
GET {{base_url}}/api/notifications
```

Copy the matching item's `id` (not `notification_id`) to `recipient_notification_id`. Mark viewed using the same recipient token:

```http
PATCH {{base_url}}/api/notifications/{{recipient_notification_id}}/viewed
```

```json
{}
```

No User collection or user registration is necessary: the backend derives identity from the verified token's `sub`.

## 4. Verify failures and actual receipt

- Fetch using `{{second_recipient_token}}`: Bob must not see Alice's recipient records.
- Create a definition using `{{recipient_token}}`: expect 403 because Alice lacks the write scope.
- Fetch using `{{expired_recipient_token}}`: expect 401 with TOKEN_EXPIRED.
- A malformed or differently signed token must produce 401 with TOKEN_INVALID.
- `is_sent` remains false until an authenticated recipient socket acknowledges the record. Use the included browser demo with `recipient_token`, or the raw Postman WebSocket handshake and acknowledgment described in the conversation.
- The browser's unrelated application connection may reject these development tokens. The independent notification connection still works. The existing application backend continues to need its own accepted credentials.

Restore the real issuer/audience and JWKS/public-key configuration and restart the service when real authentication is available. Do not deploy the development private key or configure a production service to trust it.

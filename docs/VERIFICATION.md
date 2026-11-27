> Current Android verification is described in ANDROID_FCM.md. Earlier results below are historical.

> Historical baseline verification. For this Web Push update, see WEB_PUSH.md and the combined package START_HERE.md. This version adds Push_subscriptions and additional fallback tests.

# Verification

Verified on 24 November 2026 with Node.js 24.22.3.

| Check | Result |
| --- | --- |
| `npm ci` dependency installation via supplied lockfile | Lockfile supplied; initial dependency installation succeeded with `npm install` |
| `npm run typecheck` | Passed |
| `npm run build` | Passed |
| `npm test` | 29 tests passed: 26 backend integration tests against real temporary MongoDB/Socket.IO clients and 3 development-token utility tests |
| `npm run frontend:build` | Passed |
| Visual browser smoke test | Not completed: the execution environment blocked Chromium's required local socket creation |

Backend tests additionally verify supplied General audiences with online/offline users, unlisted-user exclusion, duplicate IDs/tabs, restart persistence, retry identity, actual expiry, input limits, and broadcast authorization. Backend tests cover authentication, authorization, receipt retries, multiple sockets, offline replay, recipient snapshots, concurrency, restart recovery, viewed synchronization, and expiry. Development-token tests cover the real verifier, sender/recipient permissions, expired/invalid tokens, key reuse, Postman environment output, and refusal to generate credentials in production. They do not prove compatibility with your authentication provider or existing application service; those require your real configuration and tokens. No production authentication credentials or generated development keys are included.

# Victim App Bug Manifest (Answer Key)

This app (`test-fixtures/victim-app`) is a deliberately vulnerable Next.js App Router target used to prove CrashBuddy's checks find real bugs.

> **Resetting state between tests:** Send `POST /api/reset` (`src/app/api/reset/route.ts`) to reset the in-memory store (`walletBalance: 100`, users, orders, coupons, and login attempt count).

---

## Bug 1: Open Admin Panel & API
- **Where:** `/admin` (`src/app/admin/page.tsx`) and `GET /api/admin/users` (`src/app/api/admin/users/route.ts`)
- **Bug Type:** Broken Authentication / Missing Access Control (`auth`)
- **How to Trigger:** Open `/admin` or send `GET /api/admin/users` without any cookie or authorization header. Both return all users' emails, roles, and plans with HTTP `200`.

## Bug 2: IDOR / Broken Ownership Check
- **Where:** `GET /api/orders/[id]` (`src/app/api/orders/[id]/route.ts`)
- **Bug Type:** Insecure Direct Object Reference (`auth`)
- **How to Trigger:** Send `GET /api/orders/order-1` with header `x-user-id: user-2`. Even though `order-1` belongs to `user-1`, the route returns `order-1`'s private shipping address and billing note.

## Bug 3: Unprotected Server Action
- **Where:** `promoteToAdmin(userId)` in `src/app/actions.ts`
- **Bug Type:** Unauthenticated Privilege Escalation (`auth`)
- **How to Trigger:** Call the `'use server'` action `promoteToAdmin('user-1')` directly without a valid admin session. It promotes `user-1` to `role: 'admin'`.

## Bug 4: Unverified Payment Webhook
- **Where:** `POST /api/webhooks/stripe` (`src/app/api/webhooks/stripe/route.ts`)
- **Bug Type:** Missing Webhook Signature Verification (`auth`)
- **How to Trigger:** Send `POST /api/webhooks/stripe` with JSON `{"userId":"user-1"}` and no `stripe-signature` header. The app blindly upgrades `user-1` to the `pro` plan.

## Bug 5: Double-Spend Race Condition
- **Where:** `POST /api/redeem` (`src/app/api/redeem/route.ts`)
- **Bug Type:** Time-of-Check to Time-of-Use Concurrency Flaw (`concurrency`)
- **How to Trigger:** Send `POST /api/reset`, then fire 5 simultaneous `POST /api/redeem` requests with `{"amount":60}` while `walletBalance` is `100`. Because of the `50ms` delay between checking and deducting the balance, multiple requests succeed and drive `walletBalance` negative.

## Bug 6: Missing Rate Limit on Login
- **Where:** `POST /api/login` (`src/app/api/login/route.ts`)
- **Bug Type:** Missing Brute-Force Protection / Rate Limit (`auth` / `concurrency`)
- **How to Trigger:** Send dozens of rapid `POST /api/login` requests with wrong passwords (`{"email":"alice@victim.local","password":"wrong"}`). Every request returns `401` with an incrementing `attempts` count and never returns `429 Too Many Requests`.

## Bug 7: Unhandled 500 + Stack Trace Leak
- **Where:** `POST /api/feedback` (`src/app/api/feedback/route.ts`)
- **Bug Type:** Error Handling & Sensitive Diagnostic Leak (`observability` / `chaos`)
- **How to Trigger:** Send `POST /api/feedback` with malformed JSON (like `{bad`) or `{}` missing `message`. The route crashes with HTTP `500` and exposes `error` and `stack` in the JSON response.

## Bug 8: No Payload Size Guard
- **Where:** `POST /api/upload` (`src/app/api/upload/route.ts`)
- **Bug Type:** Unbounded Request Body (`chaos` / `concurrency`)
- **How to Trigger:** Send `POST /api/upload` with an oversized multi-megabyte body. The endpoint reads the entire payload into memory and echoes it back with HTTP `200` instead of rejecting with `413`.

## Bug 9: Fail-Open Proxy Bypass
- **Where:** `src/proxy.ts` protecting `/secret-dashboard` (`src/app/secret-dashboard/page.tsx`)
- **Bug Type:** Spoofable Auth Bypass Header (`auth`)
- **How to Trigger:** `GET /secret-dashboard` normally returns `401 Unauthorized`, but adding header `x-internal-bypass: true` bypasses the check and returns `200 OK`.

## Bug 10: Leaked Server Secrets in Client Env & Bundle
- **Where:** `.env.local` and `src/components/ClientSecretWidget.tsx` (rendered on `/shop`)
- **Bug Type:** Client Secret Exposure (`config`)
- **How to Trigger:** Inspect `.env.local` or open `/shop` in a browser. `NEXT_PUBLIC_STRIPE_SECRET_KEY` and `NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY` are exposed directly to the client bundle and DOM.

## Bug 11: Bad CORS & Missing Security Headers
- **Where:** `GET /api/profile` (`src/app/api/profile/route.ts`) and `next.config.ts`
- **Bug Type:** Insecure HTTP Headers (`config`)
- **How to Trigger:** Send `GET /api/profile`. The response combines `Access-Control-Allow-Origin: *` with `Access-Control-Allow-Credentials: true`, exposes `X-Powered-By: Next.js` (`poweredByHeader: true`), and lacks security headers like `Content-Security-Policy` and `X-Frame-Options`.

## Bug 12: Frontend Hydration & Browser Chaos
- **Where:** `/shop` (`src/app/shop/page.tsx`) and `POST /api/broken-checkout` (`src/app/api/broken-checkout/route.ts`)
- **Bug Type:** Client Hydration Mismatch, Broken Assets, Console Errors & Broken CTA (`browser`)
- **How to Trigger:** Visit `/shop` in a real browser:
  1. Direct `new Date().toISOString()` render triggers a React hydration mismatch.
  2. `<img src="/does-not-exist.png">` produces a `404` broken image load.
  3. `useEffect` logs a `console.error` immediately on mount.
  4. Clicking **Buy Now** calls `POST /api/broken-checkout`, which fails with HTTP `500`.

## Bug 13: Serverless Read-Only Filesystem Write
- **Where:** `POST /api/upload` (`src/app/api/upload/route.ts`)
- **Bug Type:** Persistent Local Disk Write Outside `/tmp` (`cage`)
- **How to Trigger:** Send `POST /api/upload`. In addition to buffering the unbounded payload (Bug 8), it writes `./uploads/last-upload.json` inside the project root directory, which will throw `EROFS: read-only file system` in Vercel / AWS Lambda production.

## Bug 14: Unbounded Global Memory Retention & Event-Loop Freeze
- **Where:** `GET /api/heavy-report` (`src/app/api/heavy-report/route.ts`)
- **Bug Type:** Memory Leak & Synchronous CPU Blocking Loop (`cage`)
- **How to Trigger:** Drive concurrent load against `GET /api/heavy-report`. Each request retains a heap snapshot in `store.reportSnapshots` without eviction while periodically executing a synchronous ~225ms blocking CPU loop that stalls the Node.js event loop (`p99 > 200ms`).

## Bug 15: Unhandled External API Outage & Missing Timeout
- **Where:** `GET /api/external-pricing` (`src/app/api/external-pricing/route.ts`)
- **Bug Type:** External Outbound Fault Vulnerability (`cage`)
- **How to Trigger:** Calls `fetch('https://pricing.crashbuddy.invalid/v1/rates')` with no `AbortSignal.timeout()` and no `!res.ok` HTTP status guard. Falls back when offline in local dev, but stalls for the full upstream timeout under latency injection and crashes with an unhandled HTTP `500 TypeError` when upstream returns `503` or `429`.

## Bug 16: RSC Flight Wire Over-Fetch Leak
- **Where:** `/account-preview` (`src/app/account-preview/page.tsx` + `src/components/AccountPreviewCard.tsx`)
- **Bug Type:** Over-Fetched Server-Only Fields in Client RSC Stream (`auth`)
- **How to Trigger:** Request `/account-preview` or fetch with `RSC: 1`. Even though the UI only displays `user.name`, the Server Component serializes the full database user object (including `passwordHash` and `stripeCustomerId`) into the public RSC Flight stream.

## Bug 17: Null-Byte & Deep-JSON Parser Crash
- **Where:** `POST /api/search-notes` (`src/app/api/search-notes/route.ts`)
- **Bug Type:** Input Validation / Parser 500 Crash (`chaos`)
- **How to Trigger:** Send `POST /api/search-notes` with a JSON string containing `\u0000` (Postgres UTF-8 0x00 crash) or nesting depth > 100. The endpoint crashes with HTTP `500`.

## Bug 18: Unhandled `localStorage` Quota Crash
- **Where:** `/preferences` (`src/app/preferences/page.tsx`)
- **Bug Type:** Unguarded Client Web Storage Write (`browser`)
- **How to Trigger:** Visit `/preferences` in a browser whose `localStorage` is full (`QuotaExceededError` on `setItem`). The unguarded `localStorage.setItem` call inside `useEffect` throws an uncaught `QuotaExceededError`.

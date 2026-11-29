# CrashTest

**A zero-config, isolated Launch-Day Production Crucible for Next.js applications (App Router & Pages Router).**

CrashTest automatically discovers your routes, API handlers, Server Actions, proxy/middleware, and environment keys, boots an isolated production server inside a **512 MB Serverless Production Cage**, drives real traffic + headless Chromium browser chaos against it, and tells you **what kills your app first in production** before your users do.

- **512 MB Serverless Production Cage**: Launches `next start` with `--max-old-space-size=512` (configurable via `--cage-memory-mb`) and an ESM preload instrumentation agent (`cage-agent`) that detects `EROFS` disk writes, N+1 outbound waterfalls, V8 heap leaks, and event-loop freezes.
- **Outbound API Chaos Engine**: Injects upstream `503`, `429`, and latency stalls directly inside the child server's outbound `fetch()` calls to expose unhandled `500` crashes and missing `AbortSignal.timeout()` guards.
- **Raw-Socket Single-Packet Races & TCP Torture**: Synchronizes 15 raw `node:net` TCP sockets 1 byte before HTTP request completion to catch sub-millisecond double-spend/TOCTOU races, resets partial uploads mid-flight, and fires null-byte/deep-JSON/prototype-pollution/ReDoS bombs.
- **Two-Account IDOR & Private Cache-Leak Detection**: Compares `userA`, `userB`, and unauthenticated responses structurally on owned routes, audits `Cache-Control` / CDN override headers / `Vary`, and scans Next.js RSC Flight payloads (`self.__next_f` and `RSC: 1`) for leaked backend fields.
- **Headless Chromium Browser Torture**: Tests React hydration mismatches, broken images, client-bundle secret leaks, rage-clicking buttons, `390x844` mobile overflow, injected API `503` UI resilience, `localStorage` `QuotaExceededError`, extreme timezones (`UTC+14` / `UTC-10`), and Slow-3G + 4x CPU throttling.
- **Launch-Day Survival Score & Fix Dossiers**: Computes a deterministic `0–100` verdict (`SHIP READY`, `RISKY`, or `DO NOT SHIP`), fails CI (`exit 1`) on `critical`/`high` findings, and exports severity-sorted Markdown Fix Dossiers (`--dossier`) with targeted `--only` verification commands.
- **Native MCP Server (`crashtest mcp`)**: Lets AI coding agents discover routes, run full audits, read structured JSON + Fix Dossiers, and quickly verify single-check fixes over stdio.
- **Secret-Safe by Design**: Automatically redacts `Authorization`, `Cookie`, custom auth headers, Stripe/AWS/GitHub/Supabase/AI keys, and URL query/fragment tokens from terminal logs, errors, `--json`, `--dossier`, and MCP output.

---

## Quick Start

### Prerequisites

- **Node.js `>=20`**
- **Chromium for Playwright** (required for browser torture checks; skip anytime with `--no-browser`):

```bash
npx playwright install chromium
```

### Zero-Config Audit

Run against any Next.js repository (builds only if `.next/BUILD_ID` is missing, boots an isolated production server on a free port inside the 512 MB Cage, runs all 27 checks, and guarantees full cleanup):

```bash
npx crashtest run .
```

### Authenticated Two-Account IDOR Audit + Fix Dossier

Pass headers for two separate accounts (`userA` and `userB`) plus private route(s) owned by `userA` and export an agent-ready Markdown dossier:

```bash
npx crashtest run . \
  --user-a-header "Authorization: Bearer $USER_A_TOKEN" \
  --user-b-header "Authorization: Bearer $USER_B_TOKEN" \
  --owned-route /api/orders/order-1 \
  --dossier ./FIX_DOSSIER.md
```

Or load identities from a JSON file (`--auth-config ./crashtest.auth.json`):

```json
{
  "userA": {
    "label": "Account A",
    "headers": {
      "Authorization": "Bearer <USER_A_TOKEN>",
      "Cookie": "session=<SESSION_A>"
    },
    "ownedRoutes": [
      "/api/orders/order-1",
      "/api/profile"
    ]
  },
  "userB": {
    "label": "Account B",
    "headers": {
      "Authorization": "Bearer <USER_B_TOKEN>",
      "Cookie": "session=<SESSION_B>"
    }
  }
}
```

```bash
npx crashtest run . --auth-config ./crashtest.auth.json --ignore-routes /api/reset --dossier ./FIX_DOSSIER.md
```

### Targeted Check Re-Runs & Listing

```bash
# List all 27 registered check IDs, categories, and descriptions
npx crashtest list

# Quickly verify one or more specific checks after applying a fix
npx crashtest run . --only auth/idor-cross-account,chaos/parser-and-redos-bombs

# Machine-readable JSON report to stdout (logs routed to stderr)
npx crashtest run . --json > crashtest-report.json

# Static + security checks only (no local server or Chromium)
npx crashtest run . --no-server --no-browser
```

### CLI Options Reference (`crashtest run [target]`)

| Flag | Description |
| :--- | :--- |
| `-u, --url <url>` | Audit an already running `http://` or `https://` URL instead of booting a local server |
| `--no-server` | Skip starting the local Next.js production server (static checks only) |
| `--force-build` | Force a fresh `next build` before starting the local server |
| `-p, --port <number>` | Explicit port for the local Next.js server |
| `--ignore-routes <paths>` | Comma-separated route paths or trailing prefixes (e.g. `/api/reset,/api/internal/*`) excluded from probes |
| `--only <check-ids>` | Comma-separated or repeatable check IDs to execute |
| `--allow-remote-load` | Allow load, concurrency, raw-socket, and large-payload checks against non-loopback `--url` targets |
| `--no-browser` | Skip headless Chromium browser and frontend chaos checks |
| `--no-cage` | Disable the Serverless Production Cage preload agent and V8 heap cap |
| `--cage-memory-mb <mb>` | Set the Cage V8 `--max-old-space-size` limit (`128`–`8192`, default `512`) |
| `--json` | Emit deterministic, redacted JSON audit output to `stdout` |
| `--dossier <filePath>` | Write a severity-ordered Markdown Fix Dossier with verify commands |
| `--auth-config <path>` | Load `userA` / `userB` credentials and `ownedRoutes` from JSON |
| `--user-a-header <header>` | Repeatable `"Name: Value"` auth header for `userA` |
| `--user-b-header <header>` | Repeatable `"Name: Value"` auth header for `userB` (cross-account IDOR checks) |
| `--owned-route <path>` | Repeatable private `GET` route owned by `userA` |

---

## Launch-Day Survival Verdict & Exit Codes

CrashTest calculates a `0–100` **Survival Score** from active failures (`critical`: `-45`, `high`: `-15`, `medium`: `-6`, `low`: `-2`):

- **`90–100` — `SHIP READY`**
- **`60–89` — `RISKY`**
- **`0–59` — `DO NOT SHIP`**

`crashtest run` exits **`1`** whenever any check fails with `critical` or `high` severity (or if cleanup fails), making it a drop-in CI/CD launch gate.

---

## Full 27-Check Suite

### 1. Serverless Production Cage (`cage/*`)

| Check ID | What It Tests |
| :--- | :--- |
| `cage/read-only-filesystem` | Detects runtime filesystem writes outside `os.tmpdir()` and `.next/` that crash with `EROFS` on Vercel / AWS Lambda. |
| `cage/outbound-api-chaos` | Injects upstream `503`, `429`, and latency stalls into child `fetch()` calls to catch unhandled `500`s and missing `AbortSignal.timeout()` timeouts. |
| `cage/n-plus-one-waterfall` | Counts external outbound HTTP/fetch calls per incoming request to flag N+1 API waterfalls. |
| `cage/memory-and-event-loop` | Drives a 3-phase traffic wave (baseline, concurrent spike, cooldown) inside the V8 heap cap to catch retained memory leaks, OOMs, and event-loop freezes. |

### 2. Raw-Socket Torture, Concurrency & Load (`concurrency/*`, `chaos/*`)

> Note: Load, raw-socket, and payload-bomb checks are **loopback-only** by default (pass `--allow-remote-load` to target remote staging URLs).

| Check ID | What It Tests |
| :--- | :--- |
| `concurrency/single-packet-race` | Synchronizes 15 raw `node:net` HTTP/1.1 sockets 1 byte before completion to catch sub-millisecond TOCTOU / double-spend races. |
| `concurrency/double-spend-race` | Fires concurrent bursts against stateful redemption, wallet, checkout, or order endpoints to detect negative balances or lost-update collisions. |
| `concurrency/missing-rate-limit` | Bursts authentication/login/signup/OTP endpoints to verify HTTP `429` rate limiting. |
| `concurrency/api-load-stability` | Runs bounded concurrency bursts across read routes to measure throughput, p99 latency, 5xx errors, and server log crashes. |
| `chaos/abrupt-tcp-disconnect` | Sends partial HTTP/1.1 bodies and destroys TCP sockets mid-stream (`RST`) to expose unhandled stream crashes and wedged servers. |
| `chaos/parser-and-redos-bombs` | Sends NUL bytes (`\u0000`), bidi/Unicode strings, 250-level nested JSON, raw `__proto__` / `constructor` prototype-pollution payloads, and ReDoS backtracking bombs. |
| `chaos/malformed-json-stack-leak` | Fuzzes mutation endpoints with malformed JSON and unexpected types to catch `5xx` crashes and leaked file-path stack traces. |
| `chaos/unbounded-payload-size` | Probes upload/body routes with oversized payloads against serverless request size limits. |

### 3. Auth, Two-Account IDOR & Boundary Security (`auth/*`)

| Check ID | What It Tests |
| :--- | :--- |
| `auth/idor-cross-account` | Compares `userA`, `userB`, and unauthenticated `GET` responses on owned routes for structural cross-account data leaks. |
| `auth/private-cache-headers` | Audits `Cache-Control`, `CDN-Cache-Control` / `Vercel-CDN-Cache-Control`, and `Vary` headers on authenticated `GET` responses. |
| `auth/rsc-overfetch-leak` | Scans both HTML `self.__next_f` Flight chunks and `RSC: 1` Flight streams for serialized sensitive backend field names (without logging raw values). |
| `auth/unprotected-server-actions` | Statically inspects Next.js `"use server"` files and exported Server Actions for missing session/authentication checks. |
| `auth/open-admin-routes` | Probes discovered admin pages and APIs unauthenticated for exposed `2xx` responses. |
| `auth/unverified-webhooks` | Sends unsigned payloads to Stripe/payment/webhook endpoints to detect missing cryptographic signature verification. |
| `auth/fail-open-proxy-bypass` | Tests Next.js proxy/middleware matcher edge cases and bypass headers (e.g., `x-middleware-subrequest`, path variants) against protected routes. |

### 4. Headless Chromium Browser Torture (`browser/*`)

| Check ID | What It Tests |
| :--- | :--- |
| `browser/page-health-and-hydration` | Renders public pages in Chromium to catch React hydration mismatches, uncaught JS exceptions, `console.error`, blank screens, `5xx` assets, and broken images. |
| `browser/client-bundle-leaks` | Scans loaded JS/CSS chunks, HTML/RSC Flight payloads, `localStorage`/`sessionStorage`, and cookies for exposed secret signatures. |
| `browser/interactive-ui-chaos` | Rage-clicks safe enabled buttons to uncover `5xx` handler crashes, uncaught frontend errors, and missing double-submit guards. |
| `browser/mobile-and-network-chaos` | Tests `390x844` mobile horizontal overflow and verifies pages survive injected API `503` outages without crashing to a blank screen. |
| `browser/client-state-torture` | Injects `localStorage`/`sessionStorage` `QuotaExceededError`, tests `Pacific/Kiritimati` (`UTC+14`) & `Pacific/Honolulu` (`UTC-10`) timezone hydration traps, and throttles Chromium to Slow-3G + 4x CPU. |

### 5. Static Discovery & Security Config (`config/*`)

| Check ID | What It Tests |
| :--- | :--- |
| `config/workspace-sanity` | Verifies target repository access, Next.js project discovery, and runner health. |
| `config/leaked-client-secrets` | Scans `NEXT_PUBLIC_*` environment variables for server-only secret names or credential values. |
| `config/cors-and-headers` | Audits wildcard CORS with credentials, `X-Powered-By` disclosure, and missing HTTP security headers (`HSTS`, `CSP`, `X-Content-Type-Options`, etc.). |

---

## MCP Setup (`crashtest mcp`)

CrashTest includes a local **Model Context Protocol (MCP)** server over `stdio` so AI coding agents can run an autonomous **audit -> fix -> targeted verify** loop against your Next.js app.

Exposed MCP tools:
- `crashtest_discover` — inspect Next.js router type, pages, API routes, Server Actions, proxy file, and env key names.
- `crashtest_list_checks` — list all 27 check IDs, categories, and descriptions.
- `crashtest_audit` — run a full or filtered (`onlyChecks`) loopback-safe audit and return both structured JSON and a Markdown Fix Dossier.
- `crashtest_verify_check` — re-run a single `checkId` after editing code to verify the fix quickly.

All diagnostic/server logs are strictly routed to `stderr`; `stdout` carries pure JSON-RPC frames.

### Claude Code

Add via CLI:

```bash
claude mcp add crashtest -- npx -y crashtest mcp
```

Or add `.mcp.json` to your project root:

```json
{
  "mcpServers": {
    "crashtest": {
      "command": "npx",
      "args": ["-y", "crashtest", "mcp"]
    }
  }
}
```

### Cursor

Add `.cursor/mcp.json` in your repository (or `~/.cursor/mcp.json` globally):

```json
{
  "mcpServers": {
    "crashtest": {
      "command": "npx",
      "args": ["-y", "crashtest", "mcp"]
    }
  }
}
```

### Antigravity

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "crashtest": {
      "command": "npx",
      "args": ["-y", "crashtest", "mcp"]
    }
  }
}
```

---

## GitHub Actions CI Launch Gate

Fail pull requests automatically whenever `critical` or `high` production blockers are detected, and upload `FIX_DOSSIER.md` as a build artifact:

```yaml
name: CrashTest Launch Gate

on:
  pull_request:
  push:
    branches: [main]

jobs:
  crashtest:
    runs-on: ubuntu-latest
    timeout-minutes: 20

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'npm'

      - name: Install dependencies
        run: npm ci

      - name: Build Next.js production bundle
        run: npm run build

      - name: Install Playwright Chromium for browser checks
        run: npx playwright install --with-deps chromium

      - name: Run CrashTest Launch-Day Audit
        run: |
          npx -y crashtest run . \
            --ignore-routes /api/health,/api/reset \
            --dossier ./FIX_DOSSIER.md

      - name: Upload CrashTest Fix Dossier
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: crashtest-fix-dossier
          path: ./FIX_DOSSIER.md
          if-no-files-found: ignore
```

Add `--user-a-header`, `--user-b-header`, and `--owned-route` backed by GitHub Actions secrets when running two-account IDOR checks in CI.

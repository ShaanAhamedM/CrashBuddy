<div align="center">

# 💥 CrashTest

### **Try to break your Next.js app on your laptop — before real users break it on launch day.**

[![Node 20+](https://img.shields.io/badge/Node-20%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Next.js](https://img.shields.io/badge/Next.js-App%20%26%20Pages%20Router-000000?style=for-the-badge&logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![27 Automatic Checks](https://img.shields.io/badge/Checks-27%20Automatic-FF4F00?style=for-the-badge)](#what-crashtest-checks-for)
[![Zero Config](https://img.shields.io/badge/Setup-Zero%20Config-0EA5E9?style=for-the-badge)](#try-it-in-30-seconds)
[![AI / MCP Ready](https://img.shields.io/badge/AI%20Agents-MCP%20Ready-7C3AED?style=for-the-badge)](#let-your-ai-fix-bugs-automatically-crashtest-mcp)

<br />

You built your app and it works great when *you* click around nicely.<br />
Real users don't click nicely — they spam the Buy button, use bad Wi-Fi, open pages on tiny phone screens, and poke at private links.<br />
**CrashTest** starts your real production app in a safe box, throws 27 real-world stress tests at it, and gives you a **0–100 Launch Score**.

</div>

---

```text
FAIL (4):
  [FAIL] [CRITICAL] auth/idor-cross-account — User B could read User A's private order. (7ms)
    Target:   /api/orders/order-1
    Proof:    /api/orders/order-1 returned matching private order data to another user
    Fix Hint: Check that the logged-in user owns the record before returning it.
  [FAIL] [CRITICAL] concurrency/single-packet-race — Double-spend worked on /api/redeem. (105ms)
    Target:   /api/redeem
    Proof:    15 simultaneous requests all succeeded instead of stopping after wallet balance hit 0
  [FAIL] [HIGH] browser/mobile-and-network-chaos — Page overflowed on a 390px phone screen. (420ms)

CRASHTEST LAUNCH-DAY VERDICT:
  Survival Score: 55/100  [DO NOT SHIP]
  Cage Telemetry: Peak Heap 270.9 MB / 512 MB | Max Event-Loop p99 Lag 239.7 ms
  What kills you first in production:
    - [CRITICAL] auth/idor-cross-account (/api/orders/order-1)
    - [CRITICAL] concurrency/single-packet-race (/api/redeem)
```

---

## How It Works

```mermaid
flowchart LR
    A["1. Point at your Next.js folder"] --> B["2. Starts in a safe 512 MB box"]
    B --> C["3. Runs 27 stress & privacy tests"]
    C --> D["4. Gives your Launch Score + Fix List"]
```

No test files to write. No staging server required. CrashTest reads your routes, starts `next start` on a spare local port inside a tight memory limit, runs real browser & traffic checks, and shuts everything down cleanly when done.

---

## Try It in 30 Seconds

> **What you need:** Node.js 20+ (and run `npx playwright install chromium` once so CrashTest can open pages in a real browser).

### 1. Run everything with one command

```bash
npx crashtest run .
```

### 2. Everyday recipes

```bash
# Save a simple Fix List you can hand straight to your AI or team
npx crashtest run . --dossier ./FIX_DOSSIER.md

# Test with two accounts to make sure User B can't read User A's private data
npx crashtest run . \
  --user-a-header "Authorization: Bearer $USER_A" \
  --user-b-header "Authorization: Bearer $USER_B" \
  --owned-route /api/orders/order-1

# Re-run just one check after you fix a bug
npx crashtest run . --only auth/open-admin-routes
```

---

## What CrashTest Checks For

| Area | What it tries to catch |
| :--- | :--- |
| 🔐 **Secret & Privacy Leaks** | Checks if private API keys ended up in browser code, if admin pages are wide open, if User B can view User A's private data, or if hidden database fields like password hashes were sent to the page. |
| ⚡ **Spam Clicks & Double-Spends** | Hits checkout, wallet, and login routes all at once to catch double-charging, negative balances, and missing login rate limits. |
| 💣 **Weird Inputs & Dropped Connections** | Sends broken data, huge file uploads, and half-finished requests to make sure your server returns a clean error instead of crashing. |
| 📦 **Production Box Limits** | Runs your app inside a strict 512 MB memory cap (like Vercel) and simulates slow or broken third-party APIs to catch memory leaks, freezes, and disk-write crashes. |
| 📱 **Real Browser, Phones & Slow Wi-Fi** | Opens pages in a real Chrome browser, rage-clicks buttons, checks 390px phone widths, fills up browser storage, switches timezones, and turns on Slow 3G internet. |

> **🔒 Your secrets stay safe:** CrashTest automatically hides passwords, cookies, auth headers, and API keys so they never get printed in your terminal or saved into reports.

<details>
<summary><strong>🔍 See all 27 checks (click to expand)</strong></summary>

#### Secret, Auth & Privacy (10 checks)
- **`config/workspace-sanity`** — Confirms CrashTest can read your project folder and discover your routes.
- **`config/leaked-client-secrets`** — Checks `NEXT_PUBLIC_*` env variables so server secrets aren't shared with browsers.
- **`config/cors-and-headers`** — Looks for unsafe cross-site cookie sharing and missing browser security headers.
- **`auth/unprotected-server-actions`** — Checks `"use server"` functions to make sure they check who is logged in.
- **`auth/open-admin-routes`** — Visits admin pages and APIs while logged out to make sure strangers can't open them.
- **`auth/unverified-webhooks`** — Sends fake payment/webhook requests without a signature to make sure your app rejects them.
- **`auth/fail-open-proxy-bypass`** — Tests common proxy/middleware header tricks to see if route protection can be skipped.
- **`auth/rsc-overfetch-leak`** — Checks rendered Next.js page data for hidden backend fields like password hashes or private IDs.
- **`auth/idor-cross-account`** — Compares User A, User B, and logged-out responses on private routes to catch cross-account leaks.
- **`auth/private-cache-headers`** — Checks that logged-in API responses tell CDNs and shared caches not to cache private user data.

#### Spam Clicks, Load & Weird Inputs (8 checks)
- **`concurrency/single-packet-race`** — Lines up 15 raw network requests to hit the server in the same instant to catch double-spends.
- **`concurrency/double-spend-race`** — Fires rapid bursts at wallet, promo, or checkout routes to catch negative balances or duplicate actions.
- **`concurrency/missing-rate-limit`** — Sends a quick burst to login/signup routes to verify your app blocks brute-force guessing.
- **`concurrency/api-load-stability`** — Sends steady traffic across your read routes to measure speed and catch server errors under load.
- **`chaos/abrupt-tcp-disconnect`** — Drops network connections halfway through an upload to make sure abandoned requests don't crash the server.
- **`chaos/parser-and-redos-bombs`** — Sends null characters, deeply nested JSON, object-key tricks, and slow search strings to catch parser hangs and 500 crashes.
- **`chaos/malformed-json-stack-leak`** — Sends broken JSON to API routes to make sure errors don't crash or leak code file paths.
- **`chaos/unbounded-payload-size`** — Sends oversized 5 MB request bodies to upload/API routes to check if size limits are enforced.

#### Production Box Limits (4 checks)
- **`cage/read-only-filesystem`** — Flags file writes outside the temporary folder (serverless hosts like Vercel block writing to project folders).
- **`cage/outbound-api-chaos`** — Simulates failing (`503`/`429`) or stalled external APIs to catch missing timeouts and unhandled crashes.
- **`cage/n-plus-one-waterfall`** — Counts how many external API calls a single page/API triggers to catch slow request chains.
- **`cage/memory-and-event-loop`** — Runs a 3-stage traffic wave inside a 512 MB cap to catch memory leaks and event-loop freezes.

#### Real Browser, Phones & Slow Wi-Fi (5 checks)
- **`browser/page-health-and-hydration`** — Loads public pages in Chrome to catch React mismatch warnings, JS crashes, blank screens, and broken images.
- **`browser/client-bundle-leaks`** — Scans loaded scripts, page HTML, cookies, and browser storage for accidentally exposed secret keys.
- **`browser/interactive-ui-chaos`** — Rapidly double-clicks safe buttons to catch frontend crashes and missing double-submit protection.
- **`browser/mobile-and-network-chaos`** — Checks phone layout width (`390x844`) and verifies pages don't go blank if an API returns `503`.
- **`browser/client-state-torture`** — Tests full browser storage errors, extreme world timezones, and Slow 3G + 4x slower CPU loading.

</details>

<details>
<summary><strong>⚙️ See all CLI options & auth JSON format (click to expand)</strong></summary>

#### Commands

- `crashtest run [target]` — Run CrashTest against a Next.js project folder (default `.`).
- `crashtest list` — Print all 27 check IDs and descriptions.
- `crashtest mcp` — Start the local MCP server for AI coding tools.

#### `crashtest run` Options

| Option | What it does |
| :--- | :--- |
| `-u, --url <url>` | Test an already running `http://` or `https://` URL instead of starting a local server |
| `--no-server` | Skip starting a local Next.js server (runs static file checks only) |
| `--force-build` | Always run a fresh `next build` before starting |
| `-p, --port <number>` | Pick a specific local port for the test server |
| `--ignore-routes <paths>` | Skip specific routes (example: `/api/reset,/api/internal/*`) |
| `--only <check-ids>` | Run only the listed check IDs (comma-separated or repeated) |
| `--allow-remote-load` | Allow heavy load/burst checks against non-local `--url` servers |
| `--no-browser` | Skip headless Chrome browser tests |
| `--no-cage` | Turn off the 512 MB memory cap and serverless runtime wrapper |
| `--cage-memory-mb <mb>` | Change the memory cap (`128` to `8192` MB, default `512`) |
| `--json` | Print machine-readable JSON results to `stdout` |
| `--dossier <filePath>` | Save a Markdown Fix List grouped by severity |
| `--auth-config <path>` | Load `userA`, `userB`, and `ownedRoutes` from a JSON file |
| `--user-a-header <header>` | Add an auth header for User A (`"Name: Value"`, repeatable) |
| `--user-b-header <header>` | Add an auth header for User B (`"Name: Value"`, repeatable) |
| `--owned-route <path>` | Add a private GET route owned by User A (repeatable) |

#### Example `--auth-config` File (`crashtest.auth.json`)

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
npx crashtest run . --auth-config ./crashtest.auth.json --dossier ./FIX_DOSSIER.md
```

</details>

---

## How the Score Works

CrashTest starts at **100** and subtracts points for failures (`critical`: -45, `high`: -15, `medium`: -6, `low`: -2):

- 🟢 **`90–100` — `SHIP READY`**: Looks solid and ready for users.
- 🟡 **`60–89` — `RISKY`**: Works, but has rough edges worth fixing first.
- 🔴 **`0–59` — `DO NOT SHIP`**: Serious bugs or leaks found that will break in production.

> `crashtest run` exits with code **`1`** whenever any `critical` or `high` check fails, so CI pipelines block broken deploys automatically.

---

## Let Your AI Fix Bugs Automatically (`crashtest mcp`)

Hook CrashTest into **Claude Code**, **Cursor**, or **Antigravity**. Then simply ask your AI:
> *"Run CrashTest on this repo, fix what fails, and verify each fix."*

Your AI gets 4 built-in tools (`crashtest_discover`, `crashtest_list_checks`, `crashtest_audit`, `crashtest_verify_check`) so it can audit, edit code, and re-test each bug on its own.

**Claude Code** (1-line CLI or `.mcp.json`):

```bash
claude mcp add crashtest -- npx -y crashtest mcp
```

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

**Cursor** (`.cursor/mcp.json`):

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

**Antigravity** (`~/.gemini/config/mcp_config.json`):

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

## Auto-Check Every Pull Request (GitHub Actions)

Drop this into `.github/workflows/crashtest.yml` to block PRs with serious bugs and save a Fix List on every run:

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
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'npm'

      - run: npm ci
      - run: npm run build
      - run: npx playwright install --with-deps chromium

      - name: Run CrashTest
        run: |
          npx -y crashtest run . \
            --ignore-routes /api/health,/api/reset \
            --dossier ./FIX_DOSSIER.md

      - name: Upload Fix List
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: crashtest-fix-dossier
          path: ./FIX_DOSSIER.md
          if-no-files-found: ignore
```

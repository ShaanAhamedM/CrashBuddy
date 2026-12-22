# CrashBuddy Project Guide

This is the full handbook for CrashBuddy. The `README.md` is the short pitch for users. This guide explains what the project is, how every part works, how to run and test it, and how to add new features safely.

Last reviewed: 2026-12-08 (version 0.1.0).

---

## 1. What CrashBuddy is

CrashBuddy is a command-line tool and an MCP server that **audits a web app before launch**. It works on any stack it can start (Node, Python, PHP, Rails, Go, ASP.NET, Spring Boot, plain HTML); Next.js gets a few extra checks. You point it at a project folder. It then:

1. **Reads your code** (without running it) to detect your stack and, for Next.js, find routes, Server Actions, env var names and your proxy/middleware file.
2. **Starts your app** locally. Next.js is built and started in production mode (`next build` and `next start`) inside a protective "Cage" (see section 7). Other stacks are started with their usual command, or the one in `crashbuddy.json`.
3. **Attacks your running app** with 190 checks: 135 cheap file checks written as data (see `docs/rules.md`) and 55 hand-written ones (10 of them read any project folder, including the git history and an opt-in online dependency lookup, 3 attack any running site, 5 explore it like a visitor and 7 break the things underneath it, not only Next.js): it probes for open admin pages, forged webhooks, one user reading another user's data, race conditions, crashes on bad input, memory leaks, browser problems such as hydration errors, slow or stuttering pages, and basic accessibility problems.
4. **Reports** what it found as a terminal report, a JSON document, and a Markdown "Fix Dossier" that an AI coding tool can follow to fix each problem and re-check it.

It gives you a **Survival Score** from 0 to 100 and a **Launch Gate** (pass or fail) that CI can use.

Two ways to use it:

| Way | Command | Who it is for |
| --- | --- | --- |
| CLI | `npx crashbuddy run . --dossier ./FIX_DOSSIER.md` | People and CI pipelines |
| MCP server | `npx crashbuddy mcp` | AI tools (Claude Code, Cursor, Antigravity) that run audits and fix code themselves |

---

## 2. How one audit run works

Everything below happens inside `runAudit()` in `src/core/audit-runner.ts`.

```
CLI flags / MCP arguments
        |
        v
 1. Validate inputs (target folder, routes, check ids, auth config)
 2. Static discovery  -----------------> routes, Server Actions, env names, router type
 3. Start browser session (if checks need it)
 4. Start your app in the Cage (build if needed, pick free port, wait until ready)
 5. Run checks one at a time (CheckRegistry), each isolated from the others
 6. Scrub secrets from every result
 7. Stop browser and server (always, even on error or cancel)
        |
        v
 Survival Score + Launch Gate  ->  terminal report / JSON / Fix Dossier
```

Key facts:

- **Checks run one after another**, never in parallel. Some checks change app state (for example they fire a burst of purchases), so parallel runs would corrupt each other. The order is fixed in `src/checks/index.ts`. Stateful race checks run before the malformed-JSON fuzzing so wallet data is still intact.
- **One crashing check never stops the run.** If a check throws, the registry turns it into a failed result named "crashed with an unhandled exception" and carries on. The one exception is cancellation: if the audit is cancelled (Ctrl+C, or an MCP request is cancelled), the registry rethrows the abort so the whole run stops quickly.
- **Cleanup always runs.** Chromium and the server are stopped in a `finally` block, and a shared process-tree killer removes the whole process tree (Windows: `taskkill /T /F`; macOS/Linux: process-group kill).
- If you pass `--url` instead of letting CrashBuddy start the app, it audits that URL and does not build or start anything.
- If you pass `--no-server`, checks that need a running app are **skipped** (shown as skipped, not failed).

---

## 3. Command-line reference

```
crashbuddy run [options] [target]     Audit a project (default target: ".")
crashbuddy list                       Show all the checks
crashbuddy mcp                        Start the MCP server on stdio
```

Options for `run`:

| Option | What it does |
| --- | --- |
| `-u, --url <url>` | Audit an already-running app (http or https) instead of starting one |
| `--no-server` | Do not start the app; only the file checks run |
| `--force-build` | Run a fresh `next build` first (otherwise an existing `.next/BUILD_ID` is reused) |
| `-p, --port <number>` | Use a specific local port |
| `--ignore-routes <paths>` | Comma-separated routes that must never be probed, for example `/api/reset,/api/internal/*` |
| `--only <check-ids>` | Run only these checks (comma-separated or repeated) |
| `--allow-remote-load` | Allow load, race and big-payload checks against non-local URLs (off by default) |
| `--no-browser` | Skip the Chromium browser checks |
| `--no-cage` | Turn off the Cage agent and the memory limit |
| `--cage-memory-mb <mb>` | Memory limit for the Cage, 128 to 4096 (default 512) |
| `--json` | Print a machine-readable JSON report instead of text |
| `--plain` | Print the full plain-text report (every check with its proof) instead of the live screen |
| `--report <style>` | Style of the final screen: `friendly` (default: score and the first five things to fix, in plain words) or `technical` (every finding with its check id, where, evidence and full fix hint, plus why each skipped check was skipped) |
| `--dossier <file>` | Write the Markdown Fix Dossier to this file |
| `--auth-config <path>` | JSON file with the two test users (see section 6) |
| `--user-a-header` / `--user-b-header` | Repeatable `"Name: Value"` headers for user A / user B |
| `--owned-route <path>` | Repeatable private route owned by user A (used by the IDOR and cache checks) |

**Exit codes.** `0` means the Launch Gate passed. `1` means one of: the gate failed, a fatal error happened, or cleanup failed (Chromium or the server did not stop cleanly). CI cannot yet tell these apart by exit code alone; the printed message says which. When a run stops with an error, only the message is printed; set `CRASHBUDDY_DEBUG=1` to also see the code stack.

With `--json`, only the JSON goes to stdout. Everything else goes to stderr.

**Projects that are not Next.js.** `run` starts them for you when it can (see `docs/phase3-design.md`): your `start` command from an optional `crashbuddy.json` (`{"start": "npm run dev", "port": 3000, "readyPath": "/health", "startTimeoutSeconds": 60, "env": {}, "realAiCalls": false}`), otherwise the adapter for the detected stack, or CrashBuddy's own file server for a plain HTML site. If the app cannot start, the file checks still run and a warning says why.

**The AI stand-in.** Whenever CrashBuddy starts the app (Next.js or any other stack), it also starts `src/services/fake-ai.ts` on 127.0.0.1 and gives the app `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `ANTHROPIC_BASE_URL` and `GROQ_BASE_URL` pointing at it, plus a fake value for every AI key variable in `AI_KEY_ENV_NAMES`. It answers OpenAI chat completions, the Responses API, embeddings, images and models, Anthropic messages and Groq, with and without streaming (checked against the official OpenAI, Anthropic and Groq SDKs and the AI SDK). Under the Production Cage, calls to it count as outside calls, so the outside-outage checks still break them. `"realAiCalls": true` in `crashbuddy.json` turns it off. The `env` setting in `crashbuddy.json` wins over it and now applies to every start plan, not only to a `start` command.

**The screen.** By default `run` shows a minimalist live screen (code in `src/ui/`): a short header, a checklist of the steps (reading your files, starting your app, running checks, cleaning up) where failures appear the moment they happen, then the score, four area scores, a coverage line, a "Fix first" list of up to five issues, and the launch gate. In a real terminal it redraws in place with colour; in a pipe, in CI, with `NO_COLOR`, or with `CRASHBUDDY_ASCII=1` it prints plain append-only text with no colour codes. Warnings are held until the live block ends so they cannot garble the redraw. `--plain` gives the older full report. When you leave out the folder in a real terminal, `run` asks "Where is your project?" (Enter means the current folder, Ctrl-C cancels); with `--json`, `--plain` or a pipe it uses `.` without asking.

---

## 4. Survival Score and Launch Gate

Code: `src/core/survival-score.ts` and `src/core/format-report.ts`.

- The score starts at 100. Each **failed, non-skipped** check subtracts points by severity: critical 45, high 15, medium 6, low 2. Info costs nothing. The score never goes below 0.
- Tiers: **90 or more = SHIP READY**, **60 to 89 = RISKY**, **below 60 = DO NOT SHIP**.
- The report also lists up to five "killers" (the worst failures).
- **Area scores.** The same rules are applied to each area's own checks: **Security** (`auth/*`, `config/*`), **Reliability** (`chaos/*`, `concurrency/*`), **Performance** (`cage/*`, `speed/*`) and **Quality** (`browser/*`). An area where nothing ran shows `n/a`. Code: `src/core/score-summary.ts`.
- **Coverage.** The report says how many checks ran and how many were skipped, so a high score with many skipped checks is not mistaken for "safe".
- The JSON report has `schemaVersion` (currently 1), `areaScores` and `coverage` in addition to the older fields.
- **Launch Gate fails** if there is any critical or high failure, **or** the verdict is DO NOT SHIP. For example, seven medium failures give 58 points (DO NOT SHIP) and fail the gate even though none is high.
- A check that crashes counts as a critical failure, because a check that cannot run is itself a problem worth seeing. (This is a deliberate choice; see the limitations in section 11.)

---

## 5. The checks

There are two kinds. The **135 rule checks** (JavaScript, Python, PHP, Ruby, Java, Go, C#, GitHub Actions, Terraform, Kubernetes, nginx, SQL and HTML) are each one rule in `src/rules/packs/`. They share one read of your files, skip test and example folders, and are left out of a run when your project has no files of that type. How the engine works and how to add a rule: `docs/rules.md` and `docs/phase7-design.md`. Their ids start with `config/`, `reliability/` or `quality/` and `crashbuddy list` shows them all. The **55 hand-written checks** are described below.

Every check implements the `CheckPlugin` interface in `src/types/check.ts` and lives under `src/checks/<group>/`. "Server" means it needs a running app. "Cage" means it needs the Cage telemetry.

### Static (read your code, no server needed)

| Check | What it finds | Severity |
| --- | --- | --- |
| `config/workspace-sanity` | The target folder is missing or not a folder; reports router type | high / info |
| `config/leaked-client-secrets` | `NEXT_PUBLIC_*` variable **names** in `.env*` files that look like secrets (SECRET, TOKEN, PRIVATE, SERVICE_ROLE, DATABASE_URL...). Values are never read. | critical |
| `auth/unprotected-server-actions` | `"use server"` functions that never call a recognised auth/session function | high |
| `auth/ai-endpoint-without-limits` | API routes and server actions (any stack) that call a paid AI API such as OpenAI, Anthropic or Gemini, directly or through a file they import, with no login check and no rate limit. Passes when a rate-limit library is installed or a Next.js middleware checks logins. A `crashbuddy-ignore` comment in the route file silences it | medium |

### Any stack (read the folder, no server needed)

These run on any project folder. They use the stack list and file list built by discovery (`src/discovery/stack-detect.ts`, `src/discovery/project.ts`) and live in `src/checks/project/`. A check that does not apply says "skipped"; it never fakes a pass. Evidence never contains a secret value.

| Check | What it finds | Severity |
| --- | --- | --- |
| `config/committed-env-files` | Real `.env` files not ignored by `.gitignore` (a small built-in `.gitignore` matcher handles nested files, `!` and `**`) | critical if a real-looking secret is inside, otherwise high |
| `config/missing-gitignore` | No root `.gitignore`, or one that does not ignore `.env` or the stack's dependency folder | medium / low |
| `quality/hidden-from-search-engines` | robots.txt (or a Next.js `robots.ts`) with `Disallow: /` for every crawler, or a `noindex` in the root page or layout. Blocks for one named bot are fine | medium |
| `config/supabase-row-level-security` | Public tables in `supabase/**/*.sql` that never turn on row level security, and policies that let anyone (not only signed-in users) insert, update or delete with `using (true)` | high |
| `config/hardcoded-secrets` | API keys, tokens, database URLs and private-key blocks written into source and config files (test and example folders ignored, and counted in the evidence) | critical |
| `config/dockerfile-risks` | Root user, unpinned base images, `curl \| sh`, `chmod 777`, secrets in `ENV`/`ARG`, privileged or host-network compose services, database ports open to every interface | high / medium / low |
| `config/debug-mode-on` | Django `DEBUG = True`, Flask debug, Laravel `APP_DEBUG=true`, Rails local error pages in production, `NODE_ENV=development`, open Spring actuator, ASP.NET Development mode (dev-only file names are ignored) | high / medium |
| `config/dependency-hygiene` | No lockfile next to a manifest, open versions (`*`, `latest`, URLs), many unpinned Python requirements | medium / low |

Not done yet (see `docs/phase2-design.md`): known-vulnerable dependency lookup and scanning git history for secrets.

### Auth (needs server)

| Check | What it finds | Severity |
| --- | --- | --- |
| `auth/open-admin-routes` | Pages and APIs with an `admin` segment that answer 2xx with no login | critical |
| `auth/unverified-webhooks` | Webhook routes that accept an unsigned fake `checkout.session.completed` event | critical |
| `auth/fail-open-proxy-bypass` | Routes that return 401/403/redirect, but return 2xx when sent bypass headers (`x-middleware-subrequest` variants, `x-forwarded-for`, `x-original-url`, and custom headers found in your proxy code) | critical |
| `auth/rsc-overfetch-leak` | Sensitive fields (like `passwordHash`, `stripeCustomerId`) inside the React Server Component data stream sent to the browser | high |
| `auth/idor-cross-account` | User B (or nobody) getting the same private data as user A on a route user A owns. Needs two users configured. | critical |
| `auth/private-cache-headers` | Logged-in API responses that a shared cache could store (missing `private` / `no-store`, or missing `Vary`) | high / medium |

### Config / runtime (needs server)

| Check | What it finds | Severity |
| --- | --- | --- |
| `config/cors-and-headers` | CORS `*`, reflected or `null` origins with credentials, the `X-Powered-By` header, missing `nosniff`, frame and CSP headers | high / medium |
| `config/exposed-files` | Files a visitor can download that should not be public (`.env`, `.git`, SQL dumps, backups, `phpinfo`, actuator), found by their content, with a random-path baseline so single-page apps do not cause false alarms. Works on any stack. | critical / high / low |
| `config/cookie-flags` | Session and auth cookies missing `HttpOnly`, `SameSite` or (over https) `Secure`. Cookie values are never printed. CSRF cookies are not flagged for `HttpOnly`. | medium / low |
| `config/debug-pages` | Debug and verbose error pages of Django, Laravel, Flask, Rails, Spring, ASP.NET, PHP and Node, and debug endpoints such as `/console` and `/telescope` | high / medium |
| `chaos/malformed-json-stack-leak` | Broken JSON sent to POST/PUT/PATCH APIs that causes a 5xx or leaks a stack trace or error names | high |

### Concurrency (needs server)

| Check | What it finds | Severity |
| --- | --- | --- |
| `concurrency/single-packet-race` | The classic "spend it twice" race, using 15 raw sockets that hold back the last byte and release together | critical |
| `concurrency/double-spend-race` | The same race using 10 simultaneous requests on routes named redeem, checkout, coupon, transfer, withdraw, purchase, spend, credit | critical |
| `concurrency/missing-rate-limit` | Login, signup, OTP and reset routes that never answer 429 after 35 wrong attempts | high |
| `concurrency/api-load-stability` | 5xx errors, timeouts or crash logs under a 20-connection, 3-second load burst | high |

### Chaos (needs server)

| Check | What it finds | Severity |
| --- | --- | --- |
| `chaos/abrupt-tcp-disconnect` | Handlers that hang or crash when a client resets the connection halfway through an upload | high |
| `chaos/parser-and-redos-bombs` | 5xx or leaks on null-byte, 250-level-deep JSON, `__proto__` bodies, and slow regex (ReDoS) inputs | high |
| `chaos/unbounded-payload-size` | Upload-type routes that accept a 5 MB body | high |

### Cage (needs server and Cage)

| Check | What it finds | Severity |
| --- | --- | --- |
| `cage/read-only-filesystem` | Runtime writes or deletes outside `.next/` and the temp folder, which fail on serverless hosts | high |
| `cage/outbound-api-chaos` | Crashes or hangs when an outside API returns 503/429 or stalls for 4.5 s | high |
| `cage/n-plus-one-waterfall` | A page or API repeating the same outside call (ids collapsed, e.g. `/items/:id`) 8 or more (medium) or 10 or more (high) times per request | medium / high |
| `cage/memory-and-event-loop` | Memory that keeps growing, out-of-memory kills, and event-loop freezes under a traffic wave | critical / high |

### Browser (needs server and Chromium)

| Check | What it finds | Severity |
| --- | --- | --- |
| `browser/page-health-and-hydration` | Hydration mismatches, uncaught errors, console errors, 5xx on same-origin calls, broken images, blank pages | high / medium |
| `speed/page-load-and-smoothness` | Main content slower than 2.5 s, layout jumping (CLS above 0.1), page freezes while loading, stutter while scrolling or animating, images over 1 MB or far wider than shown, more than 2 MB of JavaScript (production builds only). Measured on this computer with no network delay, so limits are loose | medium / low |
| `browser/accessibility-basics` | Automatic WCAG 2.1 A/AA scan with axe-core: missing image alt text, form fields with no label, buttons with no name, low contrast, missing `<html lang>`. Never high, so it does not block a launch alone; automatic scans find about a third of problems | medium / low |
| `browser/client-bundle-leaks` | Secret-looking values in the JavaScript, HTML/RSC payloads, local storage, session storage and cookies the browser receives | critical |
| `browser/interactive-ui-chaos` | Double-clicking safe buttons (never ones labelled delete, remove, sign out, etc.) causing errors, 5xx or duplicate POST/PUT/PATCH/DELETE calls | high / medium |
| `browser/mobile-and-network-chaos` | Horizontal overflow on a 390x844 phone, and blank or broken pages when API calls return 503 | high / medium |
| `browser/client-state-torture` | Crashes when browser storage is full, in far-away timezones (UTC+14, UTC-10), and on slow 3G with a slow CPU | high |

### Explorer (needs server and Chromium, any stack)

A headless browser uses the site like a visitor: follows links, clicks safe buttons and submits forms with fake data. One walk is shared by all three checks. It never leaves the app's own address and never touches anything that looks risky (log out, delete, pay, subscribe), see `docs/phase4-design.md`.

| Check | What it finds | Severity |
| --- | --- | --- |
| `explorer/broken-links` | Links on the site that lead to a missing page or a server error, with the page they were found on | high / medium |
| `explorer/click-errors` | Buttons that throw an uncaught error, call a failing endpoint or return a server error when clicked | high / medium |
| `explorer/form-submission` | Forms that crash or return a server error when sent normal fake data. Login forms are skipped (they need a test account). | high / medium |
| `explorer/journeys` | Your own key flows from `crashbuddy.journeys.json` (sign up, add to cart...) that fail, with the failing step. Skipped without that file. See `docs/journeys.md`. | high / medium |
| `explorer/journeys-under-load` | The same flows played by several visitors at once: failures, errors and big slowdowns | high / medium |

### Underneath (needs server, any stack CrashBuddy can start)

CrashBuddy stands in for the outside services and databases listed under `services` in `crashbuddy.json`, breaks them one way at a time on this machine, and watches the pages that use them. A calm error page is fine; crashes, hangs, error traces and a failure to recover are not. All of them are skipped, with the reason shown, when there is nothing to test. See `docs/services.md` and `docs/phase5-design.md`.

| Check | What it finds | Severity |
| --- | --- | --- |
| `underneath/outside-service-errors` | An app that crashes, hangs or shows an error trace when an outside service answers 500 or 429 or drops the line | high / medium |
| `underneath/outside-service-bad-answers` | The same, when the service answers with an empty or garbled body | high / medium |
| `underneath/outside-service-slow` | Pages that wait for ever on a silent service, or wait out all of a slow one | high / medium |
| `underneath/dependency-down` | An app that crashes, hangs or leaks a trace when its database or cache disappears | high / medium |
| `underneath/dependency-slow` | The same, when the database or cache becomes slow | high / medium |
| `underneath/recovery` | Pages that stay broken after the service is back | high |
| `underneath/restart-recovery` | An app that cannot start a second time, or whose pages break after a restart | high |

### Shared helpers for checks

- `src/checks/http-probe.ts`: the only safe way checks send HTTP. It stays on the same origin, refuses cloud-metadata hosts and URL credentials, blocks path tricks (`//host`, backslashes, `..` outside the base path), does not follow redirects, closes the connection, times out after 5 s, and reads at most 64 KiB of the body.
- `src/checks/route-filter.ts`: understands `--ignore-routes`.
- `src/checks/catalog.ts`: the list shown by `crashbuddy list`, with one description per check. A new check must be added here too.
- `src/checks/load/local-guard.ts`: refuses load, race and big-payload checks on non-local hosts unless `--allow-remote-load` is set.
- `src/checks/load/autocannon-runner.ts`: runs load bursts with a hard time limit.
- `src/checks/torture/raw-tcp-http.ts`: a tiny HTTP/1.1 client over raw sockets (needed for the single-packet race and abrupt disconnects).
- `src/checks/cage/route-targets.ts`: chooses safe pages and APIs for the Cage checks.
- `src/checks/stack-trace.ts`: the one shared pattern for spotting leaked stack traces.

---

## 6. Two-user (IDOR) testing and the auth config

The IDOR and private-cache checks need to act as real users. Give CrashBuddy two logins, either with flags:

```
crashbuddy run . --user-a-header "Authorization: Bearer $A" --user-b-header "Authorization: Bearer $B" --owned-route /api/orders/order-1
```

or with a JSON file (`--auth-config auth.json`). The file has `userA` and `userB`, each with `headers`, an optional `label`, and `ownedRoutes`. Unknown keys are rejected.

Secrets are handled carefully (`src/core/auth-config.ts`): every configured header value is removed from all output, evidence, warnings, dossiers and JSON. Header values of 3 or more characters are scrubbed everywhere in the text, so a header such as `X-Role: admin` will also hide the word "admin" in evidence. That is deliberate; safe over readable.

---

## 7. The Cage

The Cage is a safety net that makes your local app behave a little like a serverless host, and lets CrashBuddy watch what your app does from the inside.

**How it works.**

1. `CageController` (`src/harness/cage-controller.ts`) creates a temp folder holding `telemetry.ndjson` (the app writes events here) and `control.json` (CrashBuddy writes commands here).
2. Your app is started with `--max-old-space-size=<limit>` (default 512 MB) and `--import dist/cage-agent.mjs`. That second flag loads our agent **inside your app's process**.
3. The agent (`src/harness/cage-agent.ts`, plus `cage-fs-trap.ts` and `cage-outbound-trap.ts`) wraps:
   - **File writes** (`node:fs`, `fs/promises`): any write outside `<project>/.next` and the OS temp folder is **recorded** (not blocked) as a violation.
   - **Outside calls** (`fetch`, `http.request`, `https.request`): any call that is not to your own machine is **recorded**.
   - **Chaos mode**, read from `control.json`: `passthrough` (normal), `delay` (stall requests, default 4.5 s), or fake `503` / `429` responses for outside calls.
   - **Health numbers** every 500 ms: heap, RSS and event-loop delay.
4. The controller reads the telemetry file as it grows into bounded buffers and gives checks `getMetrics`, `getFsWriteViolations`, `getOutboundEvents`, and a summary.
5. `setChaosMode` writes `control.json` safely (write temp file, then rename, retrying on Windows file locks). The registry resets chaos mode to normal after **every** check, so one check can never leave chaos switched on for the next.

**Rules for the agent code.** It runs inside the user's app, so it must stay dependency-light (it is bundled by tsup into `dist/cage-agent.mjs` and may only import tiny modules such as `src/core/text-guards.ts`), and it must never crash the user's app.

`ServerLogSpy` (`src/harness/log-spy.ts`) is a separate piece: it keeps the last lines of the app's stdout/stderr in a ring buffer with a counter that only goes up, so checks can ask "what was logged since I started?" and spot crash messages.

---

## 8. The Fix Dossier and "Verify Fix"

Code: `src/core/format-dossier.ts`.

`--dossier FILE` (or the MCP tool result) writes Markdown listing every failure grouped by severity: where it is, the proof, what to change, and a **Verify Fix** command such as:

```
npx crashbuddy run . --only auth/open-admin-routes --force-build
```

Rules the dossier follows:

- Checks that need a running server get `--force-build`, because your fix is not in the old build. Static checks do not.
- If you audited with `--url`, the same `--url` is repeated (with passwords, query strings and fragments removed) and `--force-build` is left out (CrashBuddy did not build anything).
- `--auth-config` is carried over. **Header flags** (`--user-a-header` and so on) are never printed, since they hold secrets, so when you re-check an auth check, add those flags again yourself. `--port` and `--allow-remote-load` are repeated for you.
- Paths with spaces or special characters are quoted correctly for your shell (PowerShell/cmd on Windows, POSIX shells elsewhere; see `quoteShellArgIfNeeded`).
- The dossier path itself is validated (no control characters, parent folders must be real folders).

---

## 9. The MCP server

Code: `src/mcp/server.ts`. Start it with `crashbuddy mcp`. It speaks JSON-RPC over stdio, and a guard keeps anything else off stdout so the protocol stays clean.

Tools:

| Tool | What it does |
| --- | --- |
| `crashbuddy_discover` | Static discovery only: the detected stacks, and for Next.js the routes, Server Actions and env names |
| `crashbuddy_list_checks` | The full check catalog |
| `crashbuddy_audit` | A full audit; returns a JSON payload plus the Markdown dossier |
| `crashbuddy_verify_check` | Re-run one check after a fix; defaults to rebuilding for server checks |
| `crashbuddy_list_issues` | The open issues from the latest audit, worst first, with the score. Filter by severity or area |
| `crashbuddy_get_issue` | One issue in full: files and lines, proof, fix hint, a ready-to-paste fix prompt and the re-check command |
| `crashbuddy_verify_fix` | Re-run one issue's check the same way the audit ran. Says `fixed`, `still-failing` or `not-run`, with the score before and after and the next issue |

### The fix loop

An AI assistant works through a project like this:

1. `crashbuddy_audit` runs the audit. The server remembers the results of the latest audit of each project, in memory only (up to 10 projects, nothing is written to disk).
2. `crashbuddy_list_issues` shows what is open. An issue is a failed check, and its id is the check id, so ids stay the same from audit to audit (`src/core/issues.ts`).
3. `crashbuddy_get_issue` gives one issue with its `fixPrompt`, which is complete on its own: the problem, the files and lines, the proof, a suggested direction, and the command that confirms the fix.
4. The assistant edits the code. CrashBuddy never does.
5. `crashbuddy_verify_fix` re-runs just that check with the same settings (url, ignored routes, auth file, no-server and no-browser). A passing check leaves the list and the score goes up. A check that was skipped is reported as `not-run`, never as fixed, and the earlier answer is kept.

A partial audit (`onlyChecks`) updates only the checks it ran. A full audit replaces everything remembered for that project. Files and lines (`locations`) come from the checks that read project files, such as hard-coded secrets, debug flags and unignored `.env` files. They never contain the secret itself.
Safety rules built into it: audits run **one at a time** in a queue (so they never fight over `.next`, ports or Chromium), load checks are forced to local-only, secrets are scrubbed from every reply, errors come back as tool errors (never crashes), and cancelling a request really stops the audit. `authConfigPath` lets the AI point at an auth JSON file (relative paths resolve against the project folder). The file is only parsed; its contents are never echoed back.

---

## 10. Repository layout and development

```
src/
  cli.ts                 command-line entry (commander)
  core/                  audit runner, registry, scoring, report/dossier formatting,
                         auth config, abort helpers, warning scrubber, version
  discovery/             static project reading: routes, tokenizer, env parser, fs helpers
  harness/               build + start the app, process-tree killer, the Cage, log spy
  rules/                 the rule engine and the rule packs (135 file checks written as data)
  checks/                the 55 hand-written plugins (static, any-stack project, auth, runtime, load, torture, cage, browser, explorer, underneath)
  mcp/server.ts          the MCP server
  types/                 CheckPlugin, CheckContext, auth, cage, discovery types
tests/                   vitest tests (+ helpers/ with temp dirs and mock servers)
test-fixtures/victim-app a deliberately broken Next.js app with 18 planted bugs
                         (answer key: BUG_MANIFEST.md)
docs/                    this guide
dist/                    build output (not committed): cli.js and cage-agent.mjs
```

### Commands

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | TypeScript check (strict mode) |
| `npm run lint` | ESLint, zero warnings allowed |
| `npm run build` | tsup builds `dist/cli.js` and `dist/cage-agent.mjs` |
| `npm test` | Vitest. Use `npm test -- --maxWorkers=2` on a small machine |
| `npm run dev -- run <target>` | Run the CLI straight from source with tsx |

**Definition of done:** all four of typecheck, lint, build, test pass with zero errors and warnings (`AGENTS.md`).

### Rules (from `AGENTS.md`)

- Strict TypeScript. No `any`, `@ts-ignore` or `@ts-expect-error`.
- Small, single-purpose modules. Check plugins stay separate from CLI and runner code.
- Never swallow an error. Every `catch` must report evidence, rethrow with context, or return a failed result. A probe that was cancelled must **rethrow**, never turn into a finding.
- Small commits with plain-English messages.

### How the tests work

- `tests/setup-cage-agent.ts` is a Vitest global setup. Before any test starts, it makes sure `dist/cli.js` and `dist/cage-agent.mjs` exist and are newer than all sources, rebuilding once if not. Tests never run their own build, so parallel tests cannot delete each other's files.
- Many tests start the victim app and the real Chromium. Install it once with `npx playwright install chromium`.
- Windows-only limits (symlink permissions, `chmod`, grandchild reaping) are detected at run time and those tests are **skipped**, not failed.
- `tests/check-abort.test.ts` proves every check stops quickly when cancelled against a server that never answers.

### How to add a new check

1. Create `src/checks/<group>/<name>.ts` exporting a `CheckPlugin` with a unique `id` (`group/name`), `name`, `category`, and `requiresServer` (true if it needs the running app, because that decides whether re-checks must rebuild).
2. Send HTTP only through `probeHttp` (or the raw-socket helper). Always pass `ctx.signal`, and call `throwIfAborted(ctx.signal)` in loops. In every `catch` around a probe, rethrow when `isSignalAborted(ctx.signal)`.
3. Return a `CheckResult` with plain-English `summary`, concrete `evidence`, and a `fixHint` an AI can act on. Never put secrets in them (the runner scrubs too, but do not rely on that).
4. Register the plugin in `DEFAULT_CHECK_PLUGINS` (`src/checks/index.ts`); order matters if it changes state.
5. Add its one-line description in `src/checks/catalog.ts`.
6. Add tests: one that proves it **finds** the bug (a mock server or the victim app) and one that proves it **passes** when the app is fine. Add it to `tests/check-abort.test.ts`.
7. If the victim app needs a new planted bug, add it and document it in `BUG_MANIFEST.md`.
8. Run all four gates, then update `README.md`'s check count and the tables in this guide.

---

## 11. What CrashBuddy sends to your app (read before running)

CrashBuddy is an attacker simulator. Run it on a **local or staging copy with throwaway data**, never on production.

- It sends **real writes**: bursts of POSTs to routes named redeem, checkout, coupon, transfer, etc. (using fixed fake coupon codes `CRASHBUDDY-DS-COUPON-1` and `CRASHBUDDY-SP-COUPON-1`); bad-body POST/PUT/PATCH requests to up to 8 mutable routes (this includes routes that create records or send mail); and 5 MB uploads.
- For admin **API** routes with no GET, `auth/open-admin-routes` may send an unauthenticated PUT, PATCH or DELETE to a sample id such as `/api/admin/users/1`. On an app that is genuinely unprotected, that can change or delete data.
- The browser check double-clicks buttons that look harmless. A button that has **no label** (an icon-only trash can) is still clicked.
- Use `--ignore-routes` to keep any route off limits.
- Load, race and big-upload checks refuse non-local URLs unless you add `--allow-remote-load`.

---

## 12. Known limitations and ideas (from the 2026-12-08 full review)

None of these break correctness of what is reported as a pass or fail in normal use. They are the honest "next improvements" list.

**Detection accuracy (heuristics)**

- `auth/idor-cross-account`: only GET routes are tested. Data that both users legitimately share (plans, tenants, settings) is ignored unless an email, owner id or name of user A shows up in user B's answer, so a leak made only of such shared-looking fields can still be missed.
- `auth/open-admin-routes`: non-login 2xx responses (such as a soft "access denied" JSON body or an SPA shell that checks auth only in client JS) still count as exposed; a short list of public admin segments (`login`, ...) and admin APIs with no GET/HEAD handler are skipped (CrashBuddy never sends POST/PUT/PATCH/DELETE to admin routes). A 200 page that looks like a sign-in page (password field or a sign-in heading, no data table) is not reported, so a real dashboard with a "Login activity" heading and no table could be mistaken for one.
- `auth/unprotected-server-actions`: detection is name-based within each file—calling any function named `getUser` or `auth` (or wrapping an action with an auth-named helper) counts as an auth check without verifying its implementation across imports.
- `auth/ai-endpoint-without-limits`: reads the route file and the project files it imports directly (one level, `@/` and `~/` aliases, Python modules). A login or limit applied in a file further away, such as `app.use('/api', requireAuth, router)` in the main server file, is not seen and can give a false alarm. Any installed rate-limit library counts as protection, so a limiter that covers only other routes hides the finding.
- `config/leaked-client-secrets`: name-only matching (values are never read). Common public client keys are allowlisted and major secret-only vendor `API_KEY` names are flagged, so custom or unfamiliar key names outside those lists can still be missed or over-flagged.
- `chaos/parser-and-redos-bombs`: a route that already answers 5xx to a clean request is skipped and listed as "not judged"; a ReDoS bomb that freezes the server is reported and stops the remaining routes. The prototype-pollution proof only works if the app reads inherited keys.
- Race checks (`double-spend-race`, `single-packet-race`) and `missing-rate-limit` now report "not exercised" (skipped, not scored) when no request got past login or validation. They still send no credentials, so routes that need a signed-in user are not covered. A counter that is always the same number can look like a lost update; that is also what a real lost update looks like, so it is kept.
- `chaos/unbounded-payload-size`: a 2xx that arrives before the whole body was sent is no longer counted as "accepted"; it is listed as an early answer and the route is reported as not fully exercised.
- `cage/memory-and-event-loop` judges leaks from about 6 seconds of heap readings. Cage checks now treat only real process crashes (uncaught exception, unhandled rejection, V8 fatal error) as crashes; an ordinary logged `Error:` is not one, but a 5xx answer or a stack trace in the response still fails.
- `cage/read-only-filesystem` now also sees deletes, truncation and rename sources, and ignores letter case in paths on Windows and macOS. It still does not see `chmod`, `symlink`, or writes through an already-open file handle.
- `browser/client-bundle-leaks`: known vendor example keys and placeholders (`AKIAIOSFODNN7EXAMPLE`, `sk_test_...` test-mode keys, `xxxx` or repeated-character fillers, `YOUR_KEY` style text) are ignored. It now also knows `whsec_` webhook secrets, `xox...` Slack tokens and database URLs with a real password (the password is never printed). `AIza` Google keys are deliberately not flagged because they are public by design. Assets over 2 MB are noted in the report but not scanned.
- `browser/client-state-torture` first loads each page normally and ignores errors that already happen there, so only errors the scenario adds are reported. Hydration mismatches in the timezone scenario are always reported.
- All browser checks share one definition of a blank screen: no text and no visible image, svg, canvas, video, iframe, object, embed or form control.
- When one uncaught page error shows up in several browser checks, the first check reports it and later ones add the line "N error(s) already reported by <check id>".

**Tool behaviour**

- A check that crashes counts as critical (score minus 45). That is deliberate, but a bug in CrashBuddy itself would then look like a critical finding.
- The Verify Fix command does not repeat header flags, on purpose (section 8).
- Exit code 1 covers gate failure, fatal error and cleanup failure alike.
- After a cancel, `autocannon` closes its sockets on its next tick (about 1 second).
- On Windows, a locked `.next` folder is renamed into `node_modules/.cache/` and never removed, so repeated runs can leave copies behind.
- Source files over 1 MB are skipped by discovery and the static checks. The two static checks say so in their evidence, but route discovery skips them silently.
- In passthrough mode the Cage adds a listener to your app's outgoing requests, which can hide an unhandled network error that production would show.

**Test gaps**

- The browser launcher's cancel during Chromium start is tested with a fake browser (`tests/launcher.test.ts`), not with a real Chromium.
- `tests/cli-command.test.ts` runs the built CLI for `list`, `--version`, a missing target and a bad `--port`. A full `run` of the CLI is covered only by the victim-app integration tests, and `mcp` is covered by `tests/mcp-server.test.ts`.
- Several test files start the victim app on the same `.next` folder; if the build cache is cold, run the first `npm test` with `--maxWorkers=2`.

---

## 13. Glossary

- **Check / plugin**: one test of one kind of problem.
- **Dossier**: the Markdown fix list written for AI tools.
- **Cage**: the in-process sandbox and telemetry agent (section 7).
- **IDOR**: one user reading another user's data by changing an id.
- **Hydration mismatch**: the HTML the server made differs from what React builds in the browser.
- **ReDoS**: a regular expression that takes forever on a crafted input.
- **MCP**: Model Context Protocol, the way AI tools call tools like CrashBuddy.

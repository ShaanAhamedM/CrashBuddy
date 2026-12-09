# Phase 5 design: things breaking underneath

Real apps do not only fail because of bad input. They fail because something they depend on fails:
the payment API answers with an error, the database goes away, an email service hangs. Phase 5 lets
CrashBuddy break those things on purpose, on your own machine, and watch what your app does.

## What the user sees

Add a `services` list to `crashbuddy.json`:

```json
{
  "start": "node server.js",
  "env": { "DATABASE_URL": "postgres://app:secret@localhost:5432/app_test" },
  "services": [
    { "name": "payments", "kind": "fake-api", "env": "PAYMENTS_URL" },
    { "name": "database", "kind": "proxy", "env": "DATABASE_URL" }
  ]
}
```

- `fake-api`: CrashBuddy starts a small fake web service on a free local port and gives your app its
  address in the named variable. Your app talks to the fake instead of the real service, so the audit
  never touches real payments or email. It answers `200` with `{"ok": true}` (or your own `reply`).
- `proxy`: CrashBuddy reads the variable (from `env` or your shell), puts a pass-through on a free
  local port in front of that address, and gives your app the proxy's address. Nothing is changed in
  your database. CrashBuddy can only cut the line.

## The faults

| Service kind | Fault | What it does |
| --- | --- | --- |
| fake-api | `error-500` | answers 500 |
| fake-api | `error-429` | answers 429 "too many requests" |
| fake-api | `reset` | drops the connection without an answer |
| fake-api | `garbage` | answers 200 with a body that is not JSON |
| fake-api | `empty` | answers 200 with nothing in it |
| fake-api | `slow` | answers after 8 seconds |
| fake-api | `hang` | never answers |
| proxy | `down` | refuses new connections and drops open ones |
| proxy | `slow` | delays everything by 3 seconds |

## How a check works

1. **Find the pages that use the service.** Each page CrashBuddy found (up to 12 simple GET pages) is
   opened once while the service is healthy. A page "uses" the service if the fake received a request,
   or the proxy carried bytes, during that visit. Pages that never touch it are never blamed for it.
2. **Break it, visit those pages at the same time, judge the answers** (rules below).
3. **Check the app is still alive** after every fault. If it died, say so and restart it, so the
   other faults still get tested.
4. **Put the service back and check recovery:** the same pages must answer normally again within
   5 seconds.

### What counts as a failure

| What happened | Severity |
| --- | --- |
| The app stopped answering (it crashed) | high |
| A page never answered within 12 seconds (it hangs) | high |
| The app did not recover after the service came back | high |
| A page leaked an error trace to the visitor | medium |
| A page waited the full slow delay, so it has no timeout of its own | medium |

A plain error page (a 500 or 503 with no trace) is **not** a failure. Many apps cannot do better when
their database is gone, and showing a calm error is fine. The failures above are the ones that hurt.

## Restart check

CrashBuddy stops the app abruptly, starts it again with the same settings and waits for it to be
ready. Then the pages that worked before must answer again. This catches apps that cannot start a
second time (leftover lock files, port still held, startup that assumes an empty database) and apps
that lose something they need.

## Checks added

| ID | What it answers |
| --- | --- |
| `underneath/outside-service-errors` | does the app survive the outside service returning errors or dropping the line? |
| `underneath/outside-service-bad-answers` | does it survive empty or garbled answers? |
| `underneath/outside-service-slow` | does it give up on a slow or silent service instead of waiting forever? |
| `underneath/dependency-down` | does it survive the database (or cache) disappearing? |
| `underneath/dependency-slow` | does it survive the database being slow? |
| `underneath/recovery` | does it come back by itself once the service is back? |
| `underneath/restart-recovery` | does it come back after a restart? |

All of them are skipped, with the reason shown, when there is nothing to test (no `services`, the app
was not started by CrashBuddy, or no page used the service). Skipped checks never change the score.
They count under **Reliability**.

## Safety

- Everything is local. The fake and the proxy listen on `127.0.0.1` only.
- The proxy only forwards to the address you already gave your app. It never connects elsewhere.
- Connection strings contain passwords. They are never printed; only the service name is shown.
- CrashBuddy never edits your code and never starts or stops your database.
- Service names are limited to lowercase letters, digits and dashes, because they appear on screen.

## Honest limits

- The app must read the service's address from an environment variable. If the address is written
  into the code, CrashBuddy cannot redirect it. The check then says "no page used the service".
- `https://` services cannot be faked by the plain `fake-api`, and `rediss://` or `mongodb+srv://`
  addresses cannot go through the `proxy`. They are refused with a clear message.
- Only simple GET pages are visited. Faults during sign-up or checkout need the journeys file (a
  later step).
- Not available for Next.js projects yet. They already get the Production Cage, which injects outside
  API failures inside the process.
- Not available with `--url` (CrashBuddy did not start your app, so it cannot rewire or restart it).
- No graceful-shutdown check yet. On Windows CrashBuddy stops apps by force, so the check could not
  be tested there.
- CrashBuddy does not start databases. Point it at a test database you already run.

## Status: first wave done (2026-12-10)

Built, tested and pushed: the fake service and the pass-through, the `services` setting, starting
the stand-ins with the app, `restart()` on the app server, the seven checks above, and
`docs/services.md`. It was also run end to end with the built CLI on a sample shop that handles its
database well and crashes when its payment service fails: it flagged the crash, the missing
timeout and a page that hangs, and passed the database checks.

Added on the way:

- `FaultTimings` (`src/checks/underneath/timings.ts`): how long each step waits. The defaults are
  the numbers in this note. The run modes (quick, standard, crazy) will change them, and tests use
  much shorter ones.
- If the app dies and cannot be started again, the faults not yet tried are skipped with that
  reason instead of being reported as passed.
- The restart check works without any `services` listed.

Still to do: Next.js projects (they use the Production Cage for outside API failures), faults
during forms and journeys, and the graceful-shutdown check.

# Phase 4 design: the explorer ("use the site like a person")

Status: first wave done (2026-12-09). The journeys file is described in `docs/journeys.md`.

## Goal
Find the bugs a real visitor hits: dead links, buttons that throw errors, forms that crash on normal
input, pages that break after a click. Then replay the user's most important flows ("sign up, add to
cart") and repeat them with many visitors at once.

## Two ways in
1. **Automatic explorer** (nothing to write). A headless browser starts at `/`, follows same-site
   links, clicks safe buttons and fills forms with fake data, and records what went wrong.
2. **Journeys file** (optional, `crashbuddy.journeys.json` in the project root). The user lists
   the key flows and what success looks like. CrashBuddy replays them once, then under load.

## Safety rules (the explorer never breaks these)
- Local addresses only. Every request that would leave the app's own origin is blocked in the browser.
- Never click or submit anything whose text or address suggests: log out, delete, remove, destroy,
  unsubscribe, reset, clear, pay, checkout, purchase, buy, cancel account, deactivate.
- Fake data is obviously fake: `crashbuddy+<n>@example.test`, names starting with `CrashBuddy`.
- Password fields are filled only from a test account in the journeys file, never guessed.
- Hard budgets: pages, clicks per page, forms per page, total time. Budgets sit in one object so the
  quick / standard / crazy modes can change them later.
- Honest limit: a form that sends real email or charges a real card through a real third-party key
  is not stopped by the explorer. Faking outside services is Phase 5. The docs say so plainly.

## Pieces (each small, pure where possible, tested on its own)
| File | Job |
| --- | --- |
| `src/types/journey.ts` | Types for accounts, steps and journeys |
| `src/explorer/journey-file.ts` | Read and validate `crashbuddy.journeys.json` (pure parsing, clear error messages) |
| `src/explorer/placeholders.ts` | Fill `{{userA.email}}` and `{{unique}}` in step text |
| `src/explorer/fake-data.ts` | Fake values for a form field, chosen from its type, name and label |
| `src/explorer/safety.ts` | "Is this link, button or form safe to touch?" and the off-origin block rule |
| `src/explorer/explorer.ts` | The walk: pages, clicks, forms; returns one `ExplorationReport` |
| `src/explorer/journey-runner.ts` | Run one journey's steps in a page; returns pass/fail with the failing step |
| `src/explorer/load-replay.ts` | Run a journey with N visitors at once; returns success rate and timings |
| `src/checks/explorer/*.ts` | Checks that turn the reports into findings |

One exploration is shared by all the explorer checks (it is slow), cached on the browser session.

## Journeys file shape
```json
{
  "accounts": { "userA": { "email": "a@example.test", "password": "env:TEST_USER_A_PASSWORD" } },
  "journeys": [
    {
      "name": "Sign up",
      "steps": [
        { "action": "goto", "path": "/signup" },
        { "action": "fill", "target": "Email", "value": "{{unique}}@example.test" },
        { "action": "fill", "target": "Password", "value": "{{userA.password}}" },
        { "action": "click", "target": "Create account" },
        { "action": "expect", "text": "Welcome" }
      ]
    }
  ]
}
```
- Targets are what a person sees (label, button text, link text); `{"selector": "#buy"}` is allowed too.
- Values that start with `env:` are read from the environment, so passwords stay out of git.
- Actions: `goto`, `click`, `fill`, `expect` (`text`, `noText` or `urlContains`), `wait` (at most 5 s).
- Limits: 20 journeys, 40 steps each, 10 accounts. Anything else is rejected with a clear message.

## Checks (all category `browser`, so they count toward "Quality")
| Id | Finds |
| --- | --- |
| `explorer/broken-links` | Links on the site that lead to 404 or a server error |
| `explorer/click-errors` | Clicks that cause an uncaught error or a failed request |
| `explorer/form-submission` | Forms that crash or return a server error on realistic input |
| `explorer/journeys` | A user's own journey that fails, with the failing step |
| `explorer/journeys-under-load` | A journey that works alone but fails or becomes very slow with many visitors |

## Added on the way
- `loginJourney`: the explorer plays a named login journey first and explores as that user.
- A per-journey `visitors` setting (2 to 20) for the load replay.
- Errors the app reported are shown next to a failing journey step (for example `500 POST /signup`).
- Error de-duplication: an uncaught error already reported by an older browser check is not blamed twice.

## Honest limits
- The explorer clicks at most 4 buttons and submits at most 2 forms per page, on at most 12 pages, in 45 seconds. Run modes (quick, standard, crazy) will change these numbers later.
- Not explored yet: content inside iframes, drag and drop, file uploads, multi-step wizards that need real data, and anything behind a control the safety rules skip.
- Forms with a password field are skipped by the explorer. Sign-up and login are covered by journeys.
- The load replay uses a few real browsers (up to 20). It checks that flows keep working together; it is not a high-volume traffic test.
- Outside services (payments, email) are not faked yet. That is Phase 5.

## Build order (a commit after each)
1. Design, types, journeys file parser, placeholders.
2. Fake data and safety rules.
3. Explorer engine and its three checks.
4. Journey runner and check.
5. Load replay and check.
6. A small sample app with seeded bugs, end-to-end test, docs.

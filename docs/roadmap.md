# Roadmap: from a Next.js auditor to a tool for any web project

Status: DRAFT for approval. No code for this plan has been written yet.
Date: 2026-12-09

## 1. The goal in one paragraph

A person opens a terminal and types one command with the path to their own project. The tool works out what kind of project it is, starts it on their computer, beats it up in four ways (traffic stress, hacker attacks, weird-input chaos, things breaking underneath), uses the site like a real person to check the features work, and ends with a score and a list of issues. It is free and open source, runs only on the user's machine, and never edits their code. AI assistants can read the issues and fix them through an MCP server.

## 2. Decisions already made

| Topic | Decision |
|---|---|
| Direction | Open source first (MIT), build an audience, add a hosted or paid layer later |
| Stacks | Any web project, not only Next.js |
| Where it attacks | The user's own computer only (localhost). No live-site attacks for now |
| Test types | Traffic stress, hacker attacks, weird-input chaos, things breaking underneath |
| Feature testing | Hybrid: automatic exploring plus an optional file of key user journeys |
| Logins | 1 or 2 test accounts in a config file |
| Outside services | Payments, email and other third-party APIs are faked. A real local or Docker test database is used |
| Modes | Quick (about 2 min), standard (about 10 min), crazy (heavier load and races). The user picks with `--mode` (built 2026-12-10) |
| Reports | Friendly summary on top, technical detail below, a flag to switch |
| Fixing | The CLI never edits the user's code. Each issue has a fix prompt. Fixes are applied through the MCP |
| Check count | 250 to 500 over time. The report shows a coverage line so the score stays honest |

## 3. Design principles

1. **Honest score.** A check that could not run is skipped and not counted. The report always says how many checks ran on this project.
2. **Never crash the run.** One broken check must not stop the others (already true today).
3. **Safe by default.** Attacks go to localhost only. Nothing real is charged, sent or deleted.
4. **One structured result format.** Every issue is the same JSON shape, so the CLI, the MCP, a GitHub Action and a later dashboard all read the same data.
5. **Small steps.** Each phase ends with something runnable, tested and committed.
6. **Definition of done** stays as in `AGENTS.md`: typecheck, lint, build and test all clean.

## 4. How it fits together

```
crashtest <path>
   |
   1. Detect       -> what stack is this? (files in the folder)
   2. Level 1      -> read-the-files checks (work on any folder)
   3. Start        -> run the project locally (adapter per stack, Docker, or the user's command)
   4. Level 2      -> run-it checks against localhost (stress, attacks, chaos, browser, explorer)
   5. Level 3      -> stack-specific deep checks (Next.js "cage" today, more stacks later)
   6. Score        -> overall + per-area scores + coverage line
   7. Report       -> terminal view, report file, JSON, MCP
```

- **Adapters** answer three questions per stack: how to install and start it, which port it uses, and how to find its routes.
- **Level 2 needs no stack knowledge** once the app answers on a port. Most of our load, chaos and browser checks only need that, so they carry over.
- **If a project cannot be started**, Level 1 still runs, and the report says exactly why Level 2 was skipped.

## 5. The phases

Each phase is small enough to finish and verify on its own.

### Phase 0: Name and housekeeping (DONE 2026-12-09)
- The npm name `crashtest` is taken by another tool, so the project is now **CrashBuddy** (npm `crashbuddy` was free when checked). The GitHub repo is renamed to `ShaanAhamedM/CrashBuddy`.
- Renamed everywhere: package, command (`crashbuddy`), MCP server and tool names (`crashbuddy_*`), reports, docs and tests. No `crashtest` alias, because that name belongs to another npm package and could clash.
- Added the "only test projects you own" notice to the README and to the start of every `run` (on stderr, so `--json` stays clean).
- Still to do by the owner: create an npm account and publish the name, and optionally buy a domain such as `crashbuddy.dev`.

### Phase 1: The face of the product (CLI look, score, report) (DONE 2026-12-09)
Status: the minimalist live screen, score with four areas, coverage line and JSON v1 are built and pushed. Also done: the interactive "Where is your project?" prompt and the `--report friendly|technical` styles. Phase 1 is complete apart from a screen recording for the README.

- Polished terminal output: banner, detected stack, live progress with spinners, final score gauge, issues grouped by severity.
- Interactive start: running the command with no path asks for the folder.
- Score with four area sub-scores (Security, Reliability, Speed, Quality) and a coverage line.
- Two report styles (friendly and technical) and a stable JSON result format with a version number.
- Done when: the existing 27 checks run through the new look, tests pass, and a screen recording looks good.

### Phase 2: Detect the stack, and checks that work on any folder (IN PROGRESS, see docs/phase2-design.md)
- Stack detection from files (`package.json` dependencies, `requirements.txt`, `composer.json`, `Gemfile`, `go.mod`, `pom.xml`, `Dockerfile`, plain HTML).
- First wave of Level 1 checks: committed `.env` files, leaked secrets in files and history, vulnerable dependencies, risky Dockerfile settings, missing `.gitignore`, hard-coded keys, debug mode left on.
- Done when: running on a Django, a Laravel, an Express and a plain-HTML sample project gives sensible Level 1 findings with zero crashes.

### Phase 3: Start any project and attack it from outside (FIRST WAVE DONE 2026-12-09, see docs/phase3-design.md)
- Stack adapters for the most common stacks (Node frameworks, Python, PHP, static sites), a Docker fallback, and a small config file for a custom start command and port.
- Level 2 checks that need only a URL: security headers, cookie flags, CORS, exposed files, rate limiting, load ramp, malformed input, slow network.
- Done when: the same stress and attack checks run on at least three different stacks and report results.

### Phase 4: The explorer ("use the site like a person") (FIRST WAVE DONE 2026-12-09, see docs/phase4-design.md and docs/journeys.md)
- Automatic exploring: crawl, click, fill forms with fake data, follow links, watch for errors, broken pages and failed requests.
- Optional journeys file: the user lists key flows ("sign up, add to cart, pay") with what success looks like, and the tool replays them, then repeats them under stress with many users at once.
- Test accounts from the config file for logged-in areas.
- Done when: the explorer finds seeded bugs in a sample app, and a journey file runs under load.

### Phase 5: Things breaking underneath (FIRST WAVE DONE 2026-12-10, see docs/phase5-design.md and docs/services.md)
- Fake the outside services, and simulate failures: database down, API returning errors, slow responses, restart during use.
- Done when: a sample app that mishandles each failure gets flagged, and a well-built one passes.

### Phase 6: MCP upgrade (DONE 2026-12-10)
- Tools: the existing `crashbuddy_audit` (run), plus `crashbuddy_list_issues`, `crashbuddy_get_issue` and `crashbuddy_verify_fix` (re-run one check). `crashbuddy_discover` now works on any stack.
- Each issue carries file and line (for checks that read files), evidence, a fix hint and a ready-to-paste fix prompt. Checks that look at a running app point at a route instead of a file.
- Still to do: line numbers for more of the file-reading checks.
- Done when: an AI assistant can run the audit, read an issue, fix the code and confirm it, in one loop.

### Phase 7: Growing the checks to 250+ (FIRST WAVE DONE 2026-12-10, see docs/phase7-design.md and docs/rules.md)
Status: the rule engine and 135 rules are built (190 checks in all), and the one-page contributor guide is written. Done since: the git-history secret scan (`config/secrets-in-git-history`) and the opt-in vulnerable-dependency lookup (`config/vulnerable-dependencies`, `--online`, osv.dev, sends package names and versions only). Rules a user writes in their own project are done too (`crashbuddy.rules.json`, see docs/rules.md section 6). A framework pack (Express, Next.js, Vite, Firebase, including Firebase test mode) is in, and Supabase migrations are checked for tables without row level security. Still to do: the optional Semgrep/gitleaks/Lighthouse wrappers and more stack packs (Stripe and others).
- A simple rule-file format so cheap checks can be added as data, not code.
- Optional wrappers for existing tools (Semgrep, gitleaks, Lighthouse), shown in our look and score. These are extras, never required.
- More stack packs (Supabase and Firebase rules, Stripe, Vite and React, Express).
- Done when: the catalog passes 150 and a contributor can add a check by following a one-page guide.

### Phase 8: Launch
- Done 2026-12-10: `--badge` option, GitHub Action (`action.yml`, `docs/github-action.md`), launch post draft (`docs/launch-post.md`), README section.
- Needs the owner: publish to npm and tag `v1` (the Action needs it), record the demo video, post.

## 6. What we are NOT doing yet

- No hosted website, accounts or billing.
- No attacks on live websites.
- No automatic editing of the user's code from the CLI.
- No promise that a passing score means "nothing will go wrong in production".

## 7. Risks and how we handle them

| Risk | Handling |
|---|---|
| Auto-start fails on many projects | Adapters, Docker fallback, config file, and a clear message. Level 1 always runs |
| Explorer cannot know what "correct" is | It only flags errors and broken behavior. Correctness comes from the user's journeys file |
| Stress tests on a laptop hit the machine's limits | Modes with safe defaults, and a warning before crazy mode |
| Check count grows but quality drops | Every check needs a test with a passing and a failing example. The coverage line keeps the score honest |
| The npm name is taken | Phase 0 |
| Someone uses the tool to attack other people | Localhost-only by default, a clear notice, no remote-target flag in v1 |

## 8. Decisions needed from you

1. **The new name.** `crashtest` is taken on npm. Do you want to pick a name, or should we brainstorm some?
2. **Phase order.** Is it fine to start with Phase 1 (the look and score) before the any-stack work?
3. **Wrapped tools.** Are optional wrappers for Semgrep, gitleaks and Lighthouse acceptable in Phase 7?

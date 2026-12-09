# Phase 3 design: start any project and attack it from outside

Status: first wave done (2026-12-09).

## What happens on `crashbuddy run <folder>` for a project that is not Next.js
1. **Settings (optional).** `crashbuddy.json` in the project root (`src/core/project-config.ts`):
   `start` (the command that starts your app; `{port}` is filled in), `port`, `readyPath`, `startTimeoutSeconds`, `env`. A broken file stops the run with a message that says what to fix; unknown names only warn. The start command is run directly, never through a shell: `&&`, pipes, redirects and `$VARIABLES` are refused with advice to use a script or the `env` setting.
2. **Plan.** `src/harness/start-plan.ts` picks how to start it. Order: your `start` setting, then the adapter for the detected stack, then the built-in file server for plain HTML.
   - Node family (Express, Fastify, Koa, Hono, NestJS, Nuxt, Remix, SvelteKit, Astro, Vite, Angular, Create React App, plain Node): `npm run start|dev|serve`, the port by `PORT` or `--port`. Needs `node_modules` (CrashBuddy never installs packages).
   - Python: Django `manage.py runserver --noreload`, Flask `flask run`, FastAPI `uvicorn` (finds `main.py` or `app/main.py`); uses `.venv`/`venv` when present.
   - PHP: Laravel `artisan serve`, Symfony and plain PHP `php -S`; needs `vendor/`. WordPress needs a database, so it asks for a `start` setting.
   - Rails `bin/rails server`, Go `go run .`, ASP.NET `dotnet run`, Spring Boot via `mvnw`/`gradlew` (not on Windows).
   - Plain HTML: `src/harness/static-server.ts` serves the folder on 127.0.0.1 (read-only, no path escapes, every file in the folder is served on purpose, like a basic host would).
3. **Start.** `src/harness/project-server.ts` runs the program in its own process group and waits until it answers (`readyPath`, default `/`). On Windows npm is run through `node npm-cli.js` because `npm.cmd` cannot be started without a shell.
4. **If it will not start** (missing program, packages not installed, crash on boot, no answer in time) the run does not fail: the screen shows "could not start", a warning explains why and what to do, and the file checks still run. No recognised stack and no `start` setting: the step is simply skipped.
5. **Light crawl.** `src/harness/crawl.ts` follows same-origin links, form targets and the sitemap (at most 25 pages, 2 levels, 20 seconds, local addresses only, never log-out or delete style links) and gives the found pages to the checks, so the browser checks and the route-based checks have something to test on any stack.

## Checks that only need a URL (work on any stack)
- `config/cors-and-headers` (existing, advice now fits any stack)
- `config/exposed-files`: `.env`, `.git`, database dumps, backups, `phpinfo`, Spring actuator and similar, found by file content (a random baseline path stops "every page is the home page" apps from causing false alarms).
- `config/cookie-flags`: session and auth cookies without `HttpOnly`, `SameSite` or `Secure` (CSRF cookies are not flagged for `HttpOnly`).
- `config/debug-pages`: Django, Laravel, Flask/Werkzeug, Rails, Spring, ASP.NET, PHP and Node debug or stack-trace pages, and debug endpoints such as `/console` and `/telescope`.

## Honest limits
- No cage (memory and event-loop telemetry) outside Next.js yet, so the cage checks are skipped there.
- The Docker fallback is not built: a Docker-only project needs a `start` setting.
- The crawl is a light link-follower, not the full explorer (Phase 4). Pages behind a login or behind JavaScript clicks are not found yet.
- Load and malformed-input checks read their targets from Next.js routes; on other stacks they only use the home page and crawled pages for now.

# Changelog

## 0.3.0 (2026-12-22)

Safety:

- **No surprise AI bills.** When CrashBuddy starts your app, OpenAI, Anthropic and Groq calls go to a stand-in on
  your computer, and every AI key variable is swapped for a fake one, so the attacks and the explorer never make paid
  AI calls. Add `"realAiCalls": true` to `crashbuddy.json` to allow real calls.

New check:

- **AI endpoint open to anyone** (`auth/ai-endpoint-without-limits`): API routes and server actions that call a paid AI
  API (OpenAI, Anthropic, Gemini, Groq, Mistral and others) with no login check and no rate limit, so anyone could run
  up the bill. Works on Next.js, Express, Flask, FastAPI and the other stacks CrashBuddy reads routes from.

Fixes:

- The `env` setting in `crashbuddy.json` now reaches the app on every stack. Before, it was only used together with
  a `start` command of your own.
- When the Chromium test browser is not installed (or cannot start), CrashBuddy now says so once, with the command to
  fix it, and skips the browser checks. Before, every browser check was reported as a critical crash, which wrongly
  pulled the score down.
- Routes in a router file now get the prefix they are mounted under, so CrashBuddy tests `/api/ai/chat` and not
  `/chat`. This works for Express (`app.use('/api/ai', require('./routes/ai'))` or an imported router, also nested),
  FastAPI `include_router(..., prefix=...)` and Flask `register_blueprint(..., url_prefix=...)`.
- FastAPI apps are now found in `api/main.py`, `app.py`, `src/main.py`, `backend/main.py` and `server/main.py` too, with
  any variable name (`api = FastAPI(...)`) and arguments over several lines. Before, CrashBuddy only looked in `main.py`
  and `app/main.py`.

## 0.2.0 (2026-12-22)

New checks:

- **Page speed and smoothness** (`speed/page-load-and-smoothness`, counts towards Performance): how long the main content
  takes to appear, how much the layout jumps while loading, page freezes, stutter while scrolling or animating, images
  over 1 MB or far wider than they are shown, and more than 2 MB of JavaScript in production builds.
- **Accessibility basics** (`browser/accessibility-basics`): an automatic WCAG 2.1 A/AA scan with axe-core for missing
  image descriptions, form fields with no label, buttons with no name, low contrast and a missing page language.
- **Supabase row level security** (`config/supabase-row-level-security`): public tables in `supabase/` migrations that
  never turn on row level security, and policies that let anyone insert, change or delete rows.
- **Firebase test mode** (`config/firebase-test-mode-rules`): the "open until a date" rules Firebase writes for a new
  project. The open-rules check now also catches an `allow` with no condition.
- **Launch leftovers**: starter page titles such as "Vite + React" (`quality/starter-template-title`), requests to
  `localhost` (`reliability/frontend-calls-localhost`), and robots.txt or `noindex` settings that hide the whole site
  from Google (`quality/hidden-from-search-engines`).

Improvements:

- The AI assistant tools (`crashbuddy_verify_fix`, `crashbuddy_verify_check`, `onlyChecks`) accept checks from the
  project's own `crashbuddy.rules.json`.
- A run that stops with an error prints only the message. Set `CRASHBUDDY_DEBUG=1` to see the code stack.
- README marks PHP, Rails, Go, ASP.NET and Spring as beta.

## 0.1.1 (2026-12-22)

- Browser checks now test every page of React and Vite apps, not only the home page: CrashBuddy reads the links the
  app draws in the browser.
- Plain HTML sites are served from the top-level `index.html`, not from a page folder such as `about/`.
- An empty folder stops with a clear message instead of scoring 100.

## 0.1.0 (2026-12-20)

- First public release.

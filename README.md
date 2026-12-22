<div align="center">

# 💥 CrashBuddy

### **Find every hidden bug in your web app — and hand the exact fix list straight to your AI.**

[![Zero Config](https://img.shields.io/badge/Setup-Zero%20Config-0EA5E9?style=for-the-badge)](#quick-start)
[![170+ Real-World Checks](https://img.shields.io/badge/Checks-170%2B%20Real--World-FF4F00?style=for-the-badge)](#what-kind-of-issues-does-it-find)
[![Built for AI Coding Tools](https://img.shields.io/badge/AI%20Agents-Fix%20Loop%20Ready-7C3AED?style=for-the-badge)](#2-easy-ways-to-let-your-ai-fix-everything)

<br />

When you build an app (especially with AI), everything looks great when **you** click around nicely.<br />
Real people don't click nicely — they mash buttons, use slow phone Wi-Fi, and poke at private links.<br />
**CrashBuddy** starts your app on your computer, tries 170+ ways to break it, and writes down **every single issue** in plain words so you or your AI can fix them fast.

</div>

---

## Not Just a Score — A Clear List of What's Broken

CrashBuddy doesn't just say *"failed"* and leave you guessing. For **every bug** it catches, it tells you:

1. **What went wrong**
2. **Exact page or route** where it happened (`Target`)
3. **Proof** of what broke
4. **How to fix it** (`Fix Hint`)

This is what you see in your terminal (a real run):

```text
FAIL (1):
  [FAIL] [CRITICAL] config/leaked-client-secrets — Found 2 secret-like NEXT_PUBLIC_* env key(s) exposed to client bundles. (1ms)
    Target:   .env.local
    Proof:    .env.local: NEXT_PUBLIC_STRIPE_SECRET_KEY; .env.local: NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY
    Fix Hint: Remove the NEXT_PUBLIC_ prefix from secret keys so Next.js keeps them strictly on the server, and rotate any exposed credentials.
```

Want a **1-line command to check each fix**? Save the Fix File (see below). It adds a **Verify Fix** command under every issue, for example:

```bash
crashbuddy run . --only auth/idor-cross-account --force-build
```

CrashBuddy adds `--force-build` for checks that test your running app — it rebuilds first so your fix is included instead of testing the old build.

---

## 2 Easy Ways to Let Your AI Fix Everything

### Way 1 — Save a Fix File (`FIX_DOSSIER.md`) for Any AI

Run one command:

```bash
npx crashbuddy run . --dossier ./FIX_DOSSIER.md
```

CrashBuddy creates `FIX_DOSSIER.md` with every bug sorted from biggest to smallest, exact broken files and routes, plain-English fix steps, and re-test commands.

Each fix comes with a re-check command. It repeats `--auth-config` and `--url`, but never your `--user-a-header` / `--user-b-header` values (they are secrets), so add those back yourself when re-checking an auth issue.

Drop `FIX_DOSSIER.md` into **Cursor, Claude Code, Antigravity, or ChatGPT** and say:

> *"Fix every issue in `FIX_DOSSIER.md` and run the re-check command after each fix."*

### Way 2 — Plug CrashBuddy Straight Into Your AI (Hands-Free Auto-Fix)

Connect CrashBuddy once to **Claude Code**, **Cursor**, or **Antigravity** (takes 10 seconds — see below).

Then you don't even need to run commands yourself — just tell your AI:

> *"Run CrashBuddy on my app, fix every issue it finds, and re-test each one until everything passes."*

Your AI runs CrashBuddy, reads the full list of issues, edits your code, and re-runs each failed check on its own until your app is clean.

---

## What Kind of Issues Does It Find?

- 🕵️ **Leaked Keys & Unlocked Doors** — Secret API keys sent to the browser, admin pages left wide open, hidden password fields sent to pages, User B seeing User A's private data, Supabase tables and Firebase rules open to everyone, or an AI chat route that anyone can call to run up your OpenAI bill.
- ⚡ **Button Mashing & Double-Spending** — 15 people clicking "Buy" or "Redeem" at the exact same instant to get free stuff, or login pages with no spam limit.
- 🗑️ **Weird Inputs & Server Crashes** — Broken data, huge file uploads, or someone closing their tab halfway through an upload crashing your app.
- 📦 **Memory Leaks & Outside Outages** — Your app freezing up when lots of people visit, writing files where cloud hosts block them, or crashing when an outside API (like Stripe or OpenAI) is slow or down.
- 🗝️ **Secrets You Thought Were Gone** — Keys written in your code, and keys you deleted but that are still readable in your git history (rotate them!).
- 📱 **Phones, Broken Pages & Slow Wi-Fi** — Blank white screens, broken images, buttons submitting twice, squished phone layouts, full browser storage, weird timezones, and super slow mobile internet.
- 🐢 **Slow & Choppy Pages** — Main content that takes too long to show up, layouts that jump while loading, pages that freeze, stuttering scroll and animations, giant images, and too much JavaScript.
- ♿ **Accessibility Basics** — Images with no description, form fields with no label, buttons with no name, and text too faint to read (an automatic WCAG 2.1 AA scan).
- 🧹 **Launch Leftovers** — Starter template titles like "Vite + React", requests still pointing at `localhost`, and settings that hide the whole site from Google.

> ⚠️ **Run it on a local or staging copy with throwaway data, never on production.** CrashBuddy sends real attack-style requests (bursts of purchases, bad data, big uploads). See [`docs/project-guide.md`](docs/project-guide.md) section 11.

> ✍️ **Add your own checks.** Put a `crashbuddy.rules.json` file in your project to add pattern checks of your own (see [`docs/rules.md`](docs/rules.md), section 6).

> 🌐 **Nothing leaves your computer unless you ask.** The one internet lookup is opt-in: `--online` sends package names and versions (nothing else) to [osv.dev](https://osv.dev) to find known-vulnerable dependencies.

> 🔒 **Your secrets stay private:** CrashBuddy automatically hides real passwords, cookies, and API keys so they never get printed or saved into `FIX_DOSSIER.md`.

---

## Test Your Key Flows (Optional)

Write the important flows (sign up, add to cart) in a small `crashbuddy.journeys.json` file. CrashBuddy plays them in a real browser, then again with several visitors at once. See [`docs/journeys.md`](docs/journeys.md).

## Break What's Underneath (Optional)

List the outside services and databases your app depends on in `crashbuddy.json`. CrashBuddy stands in for them on your own machine, then makes them fail on purpose (errors, silence, a database that disappears) and checks your app copes. It also stops your app and starts it again. See [`docs/services.md`](docs/services.md).

## What CrashBuddy Can and Cannot Test

**It can test** any project it can start on your computer: it starts the app, attacks it from outside, clicks through it in a real browser, and reads your code and git history. For Vite, Astro, SvelteKit and Nuxt sites it runs your `build` script first (this makes the usual `dist/` folder) and tests the built site, like a real deployment.

**It cannot (yet) test:**
- **Projects it cannot start**: anything that only starts through Docker, or needs a database or service that is not running. Put a `start` command in `crashbuddy.json`, or start the app yourself and use `--url`.
- **Pages behind a login** unless you give it two test accounts (`--auth-config`). Social login, captchas, two-step codes and email links cannot be automated.
- **Routes it cannot see in your code**: routes built in loops, added from config files, or a router created and mounted in the same file. Routers mounted from another file (`app.use('/api', require('./routes/users'))`, FastAPI `include_router`, Flask `register_blueprint`) do get their prefix. GraphQL, WebSockets and gRPC are not attacked specially.
- **Real-world speed and full accessibility**: it measures load time, layout jumps, freezes and scroll or animation stutter on your own computer with no network delay, and runs an automatic accessibility scan. Real phones on mobile data will be slower, and automatic scans catch only about a third of accessibility problems, so also try your site with a keyboard and a screen reader. It does not judge search ranking.
- **Headers your host adds**: if Netlify, Vercel or nginx adds security headers in front of your site, the "missing headers" warning may not apply.
- **Live websites**: by design it only attacks your own copy running on your own computer.
- **Mobile apps, desktop apps and games.**

**Tested live** while building it: Next.js, Express, Vite + React, Flask, and plain HTML.<br />
**Beta**: PHP/Laravel, Rails, Go, ASP.NET and Spring. CrashBuddy reads their routes and starts them, but they have only been tested with sample projects so far, so please [report problems](https://github.com/ShaanAhamedM/CrashBuddy/issues).

---

## Only Test Projects You Own

CrashBuddy sends hostile traffic on purpose: floods of requests, malformed input, and attack-style probes. Run it only on projects you own or have written permission to test. By default it runs your app on your own computer, and it refuses to send heavy load to a non-local address unless you add `--allow-remote-load`.

**No surprise AI bills.** When CrashBuddy starts your app, calls to OpenAI, Anthropic and Groq go to a small stand-in on your computer that answers with a fixed reply, and every AI key variable (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and others) is swapped for a fake one. So even an AI library that ignores the stand-in is turned away by the provider instead of billing you. To let your app make real AI calls during the test, add `"realAiCalls": true` to `crashbuddy.json`. Not covered: keys your code writes in directly, or `.env` loaders told to override the environment (such as Python `load_dotenv(override=True)`).

---

## Works With

CrashBuddy detects your stack from your files and starts your project on your own computer: Node (Express, Fastify, Koa, Hono, NestJS, Nuxt, Remix, SvelteKit, Astro, Vite, Angular, Create React App), Python (Django, Flask, FastAPI), plain HTML sites, and in beta PHP (Laravel, Symfony), Ruby on Rails, Go, ASP.NET and Spring Boot. Next.js gets a few extra checks (the "Cage" memory and filesystem checks and Server Action checks). If your project needs a special start command, put it in a small `crashbuddy.json` file. If it cannot be started, the file checks still run.

## How Hard to Test (`--mode`)

| Mode | What it does |
| --- | --- |
| `quick` | File checks and fast probes only. No browser, no Cage, no fault tests. A couple of minutes. |
| `standard` | Every check at normal strength. The default. |
| `crazy` | Every check, with much heavier load and races. Use a throwaway copy and close other programs first. |

```bash
npx crashbuddy run . --mode quick
```

Asking for one check with `--only` always runs it, whatever the mode.

## Quick Start

1. Install the test browser once (needs **Node 20.11+**):

```bash
npx playwright install chromium
```

2. Run CrashBuddy inside your project folder and save your Fix File. It starts your app and attacks it, and it reads your files and git history too, on Next.js, Express and other Node servers, Vite and React sites, Flask, Django, FastAPI, Laravel, Rails, Go, Spring and plain HTML:

```bash
npx crashbuddy run . --dossier ./FIX_DOSSIER.md
```

More handy commands:

```bash
# Test two accounts so User B can't read User A's private data
npx crashbuddy run . \
  --user-a-header "Authorization: Bearer $USER_A" \
  --user-b-header "Authorization: Bearer $USER_B" \
  --owned-route /api/orders/order-1 \
  --dossier ./FIX_DOSSIER.md

# Re-run just one issue after fixing it (rebuilds so your fix is included)
npx crashbuddy run . --only auth/open-admin-routes --force-build

# Every finding with its evidence, instead of the short friendly summary
npx crashbuddy run . --report technical

# Machine-readable output, or the full plain-text report instead of the live screen
npx crashbuddy run . --json
npx crashbuddy run . --plain

# See all the checks / see all options
npx crashbuddy list
npx crashbuddy run --help
```

Alongside your full bug list, CrashBuddy gives a quick **0–100 Launch Score** at the bottom:
- 🟢 **`90–100` (`SHIP READY`)** — Good to go!
- 🟡 **`60–89` (`RISKY`)** — Works, but fix a few bumps first.
- 🔴 **`0–59` (`DO NOT SHIP`)** — Big bugs found; fix the list above before launching.

**Launch Gate (for CI):** CrashBuddy exits with an error, so your pipeline stops, when any **critical** or **high** issue is found, or when the verdict is `DO NOT SHIP`. It also exits with an error if the browser or app could not be shut down cleanly.

---

## 1-Time Setup for AI Coding Tools (`crashbuddy mcp`)

**Claude Code:**

```bash
claude mcp add crashbuddy -- npx -y crashbuddy mcp
```

**Cursor** (`.cursor/mcp.json`) or **Antigravity** (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "crashbuddy": {
      "command": "npx",
      "args": ["-y", "crashbuddy", "mcp"]
    }
  }
}
```

Your AI tool can then fix problems in a loop: it runs the audit, lists the open issues, opens one to get a ready-to-paste fix prompt (with the files and lines involved), edits the code, and asks CrashBuddy to check just that issue again. CrashBuddy itself never edits your code.

| Tool | What it does |
| --- | --- |
| `crashbuddy_audit` | Run the audit and remember the results |
| `crashbuddy_list_issues` | Open issues, worst first, with the score |
| `crashbuddy_get_issue` | One issue in full, with a fix prompt |
| `crashbuddy_verify_fix` | Re-check one issue and show the score change |
| `crashbuddy_verify_check`, `crashbuddy_list_checks`, `crashbuddy_discover` | Re-run one check by id, list all checks, and look at the project |

---

## Use It in CI and Show Your Score

```yaml
- uses: ShaanAhamedM/CrashBuddy@v1
```

The GitHub Action runs the audit, puts the score and fix list in the job summary, and fails the job when the launch gate fails. `crashbuddy run --badge badge.json` writes a score badge you can show in your README. Details: [`docs/github-action.md`](docs/github-action.md).

---

## Learn More

The full handbook (how every part works, the checks in detail, the Cage, development rules, how to add a check, and known limitations) is in [`docs/project-guide.md`](docs/project-guide.md).

## License

[MIT](LICENSE)

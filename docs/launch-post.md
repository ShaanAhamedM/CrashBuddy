# Launch post draft (for the owner to edit)

This is a starting draft for "Show HN" or a similar post. Everything in it is true of the code today. Lines in
**[brackets]** are for you to fill in or delete. Do not post it before the npm package is published and the demo
video exists.

## Title options

- Show HN: CrashBuddy – an open-source tool that tries to break your web app before launch
- Show HN: CrashBuddy – score your app's launch-readiness, then let your AI fix the list
- Show HN: I built an open-source "crash test dummy" for web apps on any stack

## Post

I build web apps, and a lot of them (mine included) are written with an AI assistant. They look fine when I click
around nicely. Real users do not click nicely: they mash buttons, have slow connections and poke at private links.

CrashBuddy is a command-line tool that starts your project on your own machine and tries to break it:

- **Hacker-style attacks** from the outside: open admin pages, forged webhooks, one user reading another user's data,
  missing security headers, unsafe cookies and CORS, exposed files.
- **Traffic and races**: load ramps, double-submit races, large payloads, missing rate limits.
- **Weird input and chaos**: malformed JSON, abrupt disconnects, parser bombs, slow networks.
- **Things breaking underneath**: it puts fake third-party services and a pass-through in front of your database or
  cache, then makes them fail (errors, garbage, slow, down) and checks that your app copes and recovers.
- **It uses the site like a person**: crawls, clicks, fills forms with fake data, and replays your key journeys
  (sign up, add to cart, pay), also under load.
- **Reads your code and history** for hard-coded secrets, keys deleted from files but still in git history, debug
  mode left on, risky Dockerfiles, and 131 pattern rules across JavaScript, Python, PHP, Ruby, Java, Go, C#, Firebase, GitHub
  Actions, Terraform, Kubernetes, nginx, SQL and HTML.

You get a 0-100 score (SHIP READY / RISKY / DO NOT SHIP) split into Security, Reliability, Performance and Quality,
and a list of issues. Each issue says which file and line, shows the proof, and comes with a fix prompt you can
paste into your AI assistant.

There is also an MCP server, so your assistant can run the audit, open one issue at a time, fix the code, and ask
CrashBuddy to re-check just that issue. CrashBuddy itself never edits your code.

**It runs only on your machine.** Load tests stay on local addresses unless you explicitly allow otherwise, the third-party services are fake, and
nothing about your project is sent anywhere. There is a GitHub Action if you want it in CI.

It works on any stack it can start (Node frameworks, Django/Flask/FastAPI, Laravel, Rails, Go, ASP.NET, Spring
Boot, plain HTML). Next.js gets a few extra deep checks.

```
npx crashbuddy run ./my-app
```

MIT licensed. [Repo link] · [npm link] · [Demo video link]

## Honest limits (worth saying in the post or the first comment)

- It is young. Rules are precise on purpose, so it will miss things, and it can still raise false alarms. Tell me
  which ones, and a comment with `crashbuddy-ignore` silences a case you have checked in the pattern rules.
- Spring Boot start-up is not supported on Windows. Docker-only projects need a `start` command in `crashbuddy.json`.
- Fault testing of databases and caches covers apps that read their address from an environment variable.
- Pages behind a login need test accounts in the config file.
- Only test projects you own.

## Questions people will ask (answers ready)

- **Why not Semgrep, gitleaks, Lighthouse, ZAP?** They are good, and they are different. CrashBuddy is one command
  that runs the app and breaks it, and gives one score and fix prompts. Optional wrappers for those tools are planned.
- **Does it send my code anywhere?** No. [Link to the README section on privacy.]
- **Does it change my code?** No. Fixes go through your own assistant, one issue at a time.
- **How do you stop false alarms?** Every rule has bad and good examples that a test runs, matches inside strings and
  comments are ignored, test and example folders are skipped, and the rules were read against real projects.

## Checklist before posting

1. Publish `crashbuddy` to npm and tag a release (`v1`) so `npx crashbuddy` and the GitHub Action work.
2. Record the demo video (a terminal recording of the live screen and one fix loop with an assistant).
3. Put the score badge in the README (see `docs/github-action.md`).
4. Read the README as a stranger would. Run `npx crashbuddy run` on a project that is not yours to build.
5. Be ready to answer comments for the first few hours.

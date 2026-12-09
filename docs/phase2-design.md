# Phase 2 design: know the stack, check any folder

Status: in progress (started 2026-12-09).

## Goal
`crashbuddy run <folder>` should give useful findings on any web project, not only Next.js, without starting it.

## What is built
1. **Stack detection** (`src/discovery/stack-detect.ts`). Reads manifest files (`package.json`, `requirements*.txt`, `pyproject.toml`, `Pipfile`, `composer.json`, `Gemfile`, `go.mod`, `pom.xml`, `build.gradle`, `*.csproj`, Dockerfiles, compose files, `wp-config.php`, plain `index.html`) at most two folders deep and names the stacks: Next.js, Nuxt, Remix, SvelteKit, Astro, NestJS, Express, Fastify, Koa, Hono, Angular, Create React App, Vite, Django, FastAPI, Flask, Laravel, Symfony, WordPress, Rails, Sinatra, Gin, Echo, Fiber, Spring Boot, ASP.NET Core, plus bare Node/Python/PHP/Ruby/Go/Java/.NET, Docker and plain HTML. A bare language entry is dropped when a framework of that language exists. A broken manifest never crashes detection.
2. **Shared file list** (`src/discovery/project.ts`). One walk of the folder (dependency, build and version-control folders skipped, capped at 5000 files, files over 1 MB skipped). Stored on `ctx.discovery.projectFiles` so every any-stack check reuses it.
3. **Screen and MCP**. The live screen shows the detected stacks ("Django 5.0.3, Docker"); the MCP discovery payload lists the stacks.
4. **First wave of any-stack checks** (`src/checks/project/`, ids `config/...`): committed `.env` files, missing `.gitignore`, hard-coded secrets, risky Docker settings, debug mode left on, dependency hygiene. Each one says "skipped" when it does not apply, never a fake pass.

## Honest limits (to say in the README)
- Vulnerable-dependency lookup needs a vulnerability database. It will come through an optional wrapper (OSV, `npm audit`, `pip-audit`) in Phase 7, not in this phase.
- Secrets in git history are not scanned yet.
- Detection reads manifests, so a project with no manifest and no `index.html` shows "No known web stack found".

## Done when
Sample Django, Laravel, Express and plain-HTML projects each give sensible findings with zero crashes (covered by `tests/stack-detect.test.ts` and `tests/checks-project.test.ts`).

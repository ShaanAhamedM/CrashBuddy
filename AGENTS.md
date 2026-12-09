# CrashBuddy Engineering Guardrails (`AGENTS.md`)

All contributors and AI coding agents working in this repository **must** strictly follow these non-negotiable engineering rules in every session.

## 1. Strict TypeScript Discipline
- `strict: true` and `noUncheckedIndexedAccess: true` must remain enabled in `tsconfig.json` at all times.
- **Zero `any` types**: Never use `any`, `@ts-ignore`, or `@ts-expect-error` to silence compiler errors. Narrow `unknown` values explicitly with type guards.

## 2. Modular, Single-Responsibility Architecture
- Every module must be small, cohesive, single-responsibility, and cleanly typed.
- Check plugins must conform strictly to `CheckPlugin` (`src/types/check.ts`) and remain isolated from CLI presentation and runner internals.

## 3. Explicit Error Handling & Isolation
- **Never swallow errors in empty `try/catch` blocks.**
- Every `catch` block must either surface structured diagnostic evidence, wrap and rethrow with context, or return an explicit failure `CheckResult` containing concrete proof of the failure.
- One crashing check must never crash the entire CLI run.

## 4. Definition of Done
No feature, refactor, or check plugin is considered done until **all four** verification gates pass with zero errors and zero warnings:

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

## 5. Git Commit Style
- Make frequent, small git commits (one small logical change per commit).
- Write every commit message in the simplest, plainest English possible.


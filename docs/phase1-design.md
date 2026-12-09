# Phase 1 design: the face of CrashBuddy

Status: DRAFT for approval. No code yet.
Date: 2026-12-09

## 1. What the user sees (minimalist)

Principles: calm and sparse. No boxes, no logo art, no coloured background badges. Lots of space, one accent colour, and everything secondary in dim grey. Colour carries meaning only: red for failures, yellow for warnings, green for good, dim for the rest.

While it runs (passing checks are not listed, only a counter, and failures appear the moment they happen):

```
  crashbuddy 0.1.0
  ./my-shop  ·  Next.js 15 (app router), 12 pages, 8 API routes

  ✔ Reading your files
  ✔ Starting your app                  http://localhost:3000
  ⠹ Running checks                     14/27

      ✖ chaos/malformed-json-stack-leak     high
```

When it finishes:

```
  72 / 100   RISKY
  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━──────────────

  Security       60
  Reliability    85
  Performance    90
  Quality       100

  24 of 27 checks ran · 3 skipped (--no-browser)

  Fix first

  1  high     Stack trace leaked on bad JSON
              /api/feedback
              Catch the parse error and return a plain 400.

  2  medium   ...

  + 4 more in the full report (--dossier fixes.md)
```

Rules for the screen:
- Colours and animation only when the output is a real terminal. With `NO_COLOR`, a pipe, or CI, it prints plain text with no animation.
- `--json` still prints only JSON on stdout. Everything decorative goes to stderr or is off.
- The existing plain report stays available (`--plain`), so nothing that relies on it breaks.
- With no path given, an interactive prompt asks "Where is your project?".

## 2. Scores

Four area scores from the six check categories:

| Area | Categories |
|---|---|
| Security | `auth`, `config` |
| Reliability | `chaos`, `cage`, `concurrency` |
| Speed | `load` checks (inside `concurrency` and `chaos` today, tagged per check) |
| Quality | `browser` |

The overall score keeps today's rules (critical 45, high 15, medium 6, low 2, skipped checks never counted). Each area score uses the same rules on its own checks. The report adds a coverage line: how many checks ran, how many were skipped, and why.

## 3. Who builds what

| Piece | Who | Why |
|---|---|---|
| Progress events in the audit runner (`check-start`, `check-done`) | Claude | Touches the core runner, which must never crash or reorder results |
| Area-score and coverage logic, JSON report v1 with a schema version | Claude | Correctness-critical, and the MCP and later tools depend on it |
| Terminal UI module (minimal header, live checklist, score line and thin bar, issue list, plain fallback) with unit tests | Gemini (`gemini-4-neon-medium`) | Large, self-contained, formatting-heavy, with a clear spec |
| Interactive "Where is your project?" prompt | Gemini (`gemini-4-neon-low`) | Small and well-defined |
| Review of every Gemini piece, real-terminal try-out, gates (typecheck, lint, build, test) | Claude | Quality control |
| Independent review of the score logic | Gemini (`gemini-4-hydrogen-high`, read-only) | A second pair of eyes on the part that matters most |
| Commits and pushes | Gemini (`gemini-4-neon-low`) | Cheap and routine |

## 4. Order of work

1. Claude: progress events and the area-score and coverage model, with tests.
2. Claude: write the exact brief for the terminal UI module.
3. Gemini: build the UI module against the brief.
4. Claude: review, fix, wire it into `run`, try it in a real terminal.
5. Gemini: the interactive prompt, then a read-only review of the score logic.
6. Claude: update the docs, run all gates, then Gemini commits in small steps and pushes.

## 5. Done when

- The 27 existing checks run through the new screen and look good in a real terminal.
- `--json` output is unchanged except for the added `schemaVersion`, area scores and coverage fields.
- Plain output works in a pipe, with `NO_COLOR`, and in CI.
- Typecheck, lint, build and all tests pass.

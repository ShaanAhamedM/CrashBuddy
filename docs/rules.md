# Adding a check as a rule (one page)

Most checks only need to look for one thing in your files. Those are written as **rules**: a small piece of data, not a
new program. This page is everything you need to add one.

## 1. Pick the pack

Rules live in `src/rules/packs/`:

| File | For |
| --- | --- |
| `javascript.ts` | JavaScript, TypeScript, Node, Express, React |
| `python.ts` | Python, Django, Flask, FastAPI |
| `php.ts` | PHP, Laravel, Blade |
| `ruby.ts` | Ruby, Rails |
| `compiled-languages.ts` | Java (Spring), Go, C# (ASP.NET) |
| `infrastructure.ts` | GitHub Actions, Terraform, Kubernetes, nginx, SQL scripts, HTML |
| `web-frameworks.ts` | Express, Next.js, Vite, Firebase |
| `launch-leftovers.ts` | Things a starter or a laptop leaves behind: template page titles, requests to localhost |

A new language gets a new pack file, added to the list in `src/rules/index.ts`.

## 2. Write the rule

```ts
{
  id: 'py-sql-built-from-variables',   // lower-case words and dashes
  area: 'security',                    // security, reliability or quality
  title: 'SQL built from variables (SQL injection)',   // becomes the issue title
  description: 'Finds database calls whose SQL text is built with f-strings, % or +.',
  severity: 'high',                    // critical, high, medium or low
  files: ['.py'],                      // which files to read (path endings, lower case)
  pattern: '\\.execute\\s*\\(\\s*f["\']',   // one regular expression, tried on one line at a time
  message: 'SQL text is built from variables',   // shown next to file:line, never repeats the match
  fix: 'Pass the values as parameters: cursor.execute("... WHERE id = %s", (user_id,)).',
  examples: {
    bad: ['cursor.execute(f"SELECT * FROM users WHERE id = {user_id}")'],
    good: ['cursor.execute("SELECT * FROM users WHERE id = %s", (user_id,))'],
  },
}
```

The check id is the area plus the id: `config/...` (Security), `reliability/...`, `quality/...`. That decides which part of
the score it counts towards.

### Optional fields

| Field | What it does |
| --- | --- |
| `flags: 'i'` | Ignore upper and lower case. The only flag allowed. |
| `unless` | Skip the hit when this also matches the line. Use it for the safe version of the same thing. |
| `window: 8` | Let `unless` also look at the next 8 lines, for calls that span lines. Needs `unless`. |
| `requiresInFile` | Only report when the whole file also matches this (for example a config setting that only matters next to another). |
| `unlessInFile` | Report nothing in a file that matches this. |

## 3. The examples are the proof

`tests/rules.test.ts` runs every rule on its own examples:

- every `bad` snippet **must** be found,
- every `good` snippet **must not** be found.

A snippet can span several lines (use `\n`). Put the near-misses in `good`: the safe version, a similar-looking function,
a comment. Add the false alarm you are afraid of. If you cannot think of a good example, the rule is probably not
specific enough yet.

The test also runs every pattern against long hostile lines and fails if one is slow, and checks that the rule is valid
(`src/rules/compile.ts`): a unique id, a pattern that compiles, short one-line texts, at least one bad and one good
example.

## 4. What the engine already does for you

- Reads each file once for all rules, however many there are.
- Skips test, example, fixture, docs and migration folders, lock files and minified files.
- Skips comment lines, and (for JavaScript, TypeScript, Python, Ruby, Java, Go and C#) matches inside a quoted string or
  after a trailing comment.
- Skips a line, or the line under it, that contains `crashbuddy-ignore`. Users use this to silence a case they checked.
- Skips lines over 500 characters.
- Leaves the rule out of a run when the project has no matching files (it is not "skipped"). Asking for it by id still
  runs it.
- Never prints the matched text, only your `message`, the file and the line.

## 5. Keep it precise

A rule that cries wolf gets the whole tool switched off. Before you add one:

1. Is this a real problem in most places it appears? If it is often fine, give it `low` severity and a message that says
   what to check, or leave it out.
2. Run it on real code you have. `npx tsx` with `runRuleScan` from `src/rules/scan.ts` lists every hit. Read each one.
3. Prefer a pattern that looks for the **unsafe shape** (a request value inside a SQL string) over a pattern that looks
   for a **word** (`query`).

When you are done: `npm run typecheck && npm run lint && npm test -- rules`.

## 6. Rules for just your own project

You do not need to change CrashBuddy to add a check for one project. Put a `crashbuddy.rules.json` file in the project
folder:

```json
{
  "rules": [
    {
      "id": "no-console-log",
      "title": "console.log left in code",
      "severity": "low",
      "files": [".js", ".ts"],
      "pattern": "\bconsole\.log\(",
      "message": "console.log should not ship",
      "fix": "Remove it or use the project logger.",
      "examples": { "bad": ["console.log('x');"], "good": ["logger.info('x');"] }
    }
  ]
}
```

- The fields are the same as in section 2. `area` is optional and defaults to `quality`. `description` defaults to the
  title. `examples` are optional, but if you add them they are checked on every run: a rule that misses its own bad
  example, or flags its own good one, is left out with a warning.
- Each rule becomes a check named `<area>/custom-<id>`, for example `quality/custom-no-console-log`. You can run just
  that one with `--only quality/custom-no-console-log`, and the MCP "verify fix" tool can re-check it.
- A rule that is not valid is left out with a plain warning. The other rules and the rest of the audit still run. A file
  that is not valid JSON, or is bigger than 200 KB, is ignored with a warning. At most 50 rules are used.
- Rules are patterns only. They never run code. The same skips as built-in rules apply (test folders, comments,
  `crashbuddy-ignore`, and so on).

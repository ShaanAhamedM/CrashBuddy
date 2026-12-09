# Phase 7 design: many cheap checks from data, without slop

Status: design (2026-12-10). First wave: the rule engine and a first set of rules.

## The problem

The roadmap wants a catalog of 250+ checks. Writing each as a TypeScript file does not scale, and a pile of sloppy
regexes would bury users in false alarms. So a check must be cheap to add **and** proven to be precise.

## The idea

A **rule** is a small piece of data: which files to read, one pattern to look for, how bad it is, what to tell the
user, and how to fix it. One engine runs every rule. Each rule becomes one check in the catalog, so each one is its own
issue with its own fix prompt (see `src/core/issues.ts`).

```ts
{
  id: 'python-sql-fstring',            // becomes the check id: config/python-sql-fstring
  area: 'security',                    // security | reliability | quality
  title: 'SQL built with an f-string', // the issue title
  description: 'Finds database calls whose SQL text is built from variables.',
  severity: 'high',
  files: ['.py'],                      // path endings, lower case
  pattern: '\\.execute\\(\\s*f["\']',
  message: 'SQL text is built with an f-string',
  fix: 'Pass the values as parameters: cursor.execute("... WHERE id = %s", (user_id,)).',
  examples: {
    bad: ['cursor.execute(f"SELECT * FROM users WHERE id = {user_id}")'],
    good: ['cursor.execute("SELECT * FROM users WHERE id = %s", (user_id,))'],
  },
}
```

Optional fields: `flags`, `unless` (skip a line that also matches this), `window` (how many following lines `unless`
may look at, for calls that span lines), `requiresInFile` and `unlessInFile` (whole-file conditions).

## What keeps the rules honest

1. **Every rule carries examples, and a test runs them.** Each `bad` snippet must produce a finding and each `good`
   snippet must not. A rule without examples fails the test, so nobody can add a check that was never tried.
2. **Every pattern is checked when the program starts** (`compileRules`): id format, a pattern that compiles, only safe
   flags, a length limit, no duplicate ids, a fix and a message. A broken rule stops the tests, not a user's run.
3. **Speed guard.** Lines longer than 500 characters are skipped (minified code), and a test runs every rule against
   a long hostile line to catch patterns that explode.
4. **No secret ever reaches the report.** A finding says the rule's own message plus file and line. It never repeats the
   matched text, because the match may be a key.
5. **Fewer false alarms by default.** Test, example, fixture and docs folders are skipped. Comment lines are skipped
   (by file type). A line or the line above it containing `crashbuddy-ignore` is skipped, so a user can silence a case
   they have looked at.

## How it runs

- One shared pass per audit (`src/rules/scan.ts`): each file is read once and every rule that applies to that file type
  looks at its lines. The result is cached for the audit, so 60 rules do not mean 60 walks of the project.
- Each rule is a `CheckPlugin` made by `makeRuleCheck(rule)`. It reads its slice of the shared scan.
- **Not applicable is not skipped.** A PHP rule on a Node project is not "skipped", it simply is not part of that run.
  Otherwise every report would list dozens of skipped lines. A plugin may have `appliesTo(ctx)`; the audit runner
  leaves out plugins that say no. If someone asks for such a check by id (`--only`, or an MCP verify), it still runs and
  reports "skipped: no .php files in this project".
- Id prefixes decide the score area: `config/` is Security, `reliability/` is Reliability, `quality/` is Quality.

## Scope of the first wave

Rules for JavaScript/TypeScript, Python, PHP (including Laravel and Blade), Ruby on Rails, Java, Go, C#, GitHub Actions
workflows, Terraform, Kubernetes manifests, nginx config and HTML. Only patterns that are specific and well known; when a
pattern would often be a false alarm it is left out, or given a low severity and a message that says what to check.

## Not in this wave

- Rules a user writes in their own project (`crashbuddy.rules.json`). The same schema and validator would serve it;
  it needs a decision about running user-supplied patterns.
- Multi-file rules ("every route has a check"), and anything that needs a real parser.
- Vulnerable-dependency lookup (needs the network, so it must be opt-in), git-history secret scan, and the optional
  Semgrep, gitleaks and Lighthouse wrappers. These come after the engine.

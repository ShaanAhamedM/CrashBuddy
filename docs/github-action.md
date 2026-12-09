# Run CrashBuddy in GitHub Actions

CrashBuddy ships a ready-made GitHub Action (`action.yml` at the root of this repository). It runs the audit on your
project, writes the score and the fix list into the job summary, and fails the job when the launch gate fails (a
critical or high issue was found).

## The short version

```yaml
name: CrashBuddy
on:
  pull_request:
  push:
    branches: [main]

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # Install your own dependencies so CrashBuddy can start your app.
      - run: npm ci
      - uses: ShaanAhamedM/CrashBuddy@v1
```

CrashBuddy audits your project on the runner. It does not send your code anywhere.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `path` | `.` | Folder of the project to audit, relative to the repository root. |
| `version` | `latest` | Version of the `crashbuddy` npm package to run. Pin it (for example `1.2.0`) for repeatable runs. |
| `browser` | `false` | Also run the browser checks. Needs Chromium installed first (`npx playwright install --with-deps chromium`). |
| `args` | empty | Extra arguments for `crashbuddy run`, for example `--ignore-routes /api/internal/*`. |
| `fail-on-gate` | `true` | Fail the step when the launch gate fails. Set to `false` to only report. |

## Outputs

| Output | What it holds |
| --- | --- |
| `score` | The 0-100 survival score. |
| `verdict` | `SHIP READY`, `RISKY` or `DO NOT SHIP`. |
| `report-file` | Path of the JSON report. |
| `dossier-file` | Path of the Markdown Fix Dossier. |
| `badge-file` | Path of a shields.io badge JSON (see below). |

Upload the files as artifacts if you want to keep them:

```yaml
      - id: crashbuddy
        uses: ShaanAhamedM/CrashBuddy@v1
        with:
          fail-on-gate: 'false'
      - uses: actions/upload-artifact@v4
        with:
          name: crashbuddy
          path: |
            ${{ steps.crashbuddy.outputs.report-file }}
            ${{ steps.crashbuddy.outputs.dossier-file }}
```

## A score badge

`crashbuddy run --badge badge.json` (the Action does this for you) writes a small JSON file in the format that
[shields.io](https://shields.io/badges/endpoint-badge) reads:

```json
{"schemaVersion":1,"label":"crashbuddy","message":"92/100","color":"brightgreen"}
```

Publish that file anywhere that serves JSON (a public gist, or GitHub Pages), then show the badge in your README:

```markdown
![CrashBuddy](https://img.shields.io/endpoint?url=https%3A%2F%2Fexample.com%2Fcrashbuddy-badge.json)
```

Green means `SHIP READY` (90 and up), orange `RISKY`, red `DO NOT SHIP`.

## Good to know

- The run is private to the job: services are fake and local, and load checks only hit the app on the runner.
- Inputs are handed to the script through environment variables, never pasted into the shell command, so a value
  cannot become code.
- Only run it on projects you own. See "Only Test Projects You Own" in the README.
- The Action runs `npx crashbuddy`, so the package must be published to npm first.

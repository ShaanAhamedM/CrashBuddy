# Journeys: test the flows that matter most

Some bugs only show up when someone does a whole task: sign up, add to cart, pay. A **journey** is
a short list of steps that CrashBuddy plays in a real (headless) browser. It plays each journey
once, then again with several visitors at the same time.

Put a file named `crashbuddy.journeys.json` in your project folder. It is optional. Without it the
two journey checks are skipped and the report says so.

## Example

```json
{
  "accounts": {
    "userA": { "email": "tester@example.test", "password": "env:TEST_USER_A_PASSWORD" }
  },
  "journeys": [
    {
      "name": "Sign up",
      "visitors": 5,
      "steps": [
        { "action": "goto", "path": "/signup" },
        { "action": "fill", "target": "Email", "value": "{{unique}}@example.test" },
        { "action": "fill", "target": "Password", "value": "{{userA.password}}" },
        { "action": "click", "target": "Create account" },
        { "action": "expect", "text": "Welcome" },
        { "action": "expect", "urlContains": "/welcome" }
      ]
    }
  ]
}
```

## Steps

| Action | What it does | Fields |
| --- | --- | --- |
| `goto` | Opens a page of your app. A page that answers with an error status fails the step. | `path` (starts with `/`) |
| `click` | Clicks a button, a link or text. | `target` or `selector` |
| `fill` | Types into a field, found by its label or placeholder. | `target` or `selector`, `value` |
| `expect` | Waits for something to be true. | one of `text`, `noText`, `urlContains` |
| `wait` | Pauses, at most 5000 ms. | `ms` |

- `target` is what a person sees: a button name, a link, a field label. Use `selector` (a CSS
  selector such as `#buy`) only when there is no good text.
- The first failing step ends the journey. The report names the journey, the step and the reason.

## Values you can use inside `value`, `text`, `noText` and `urlContains`

- `{{unique}}` becomes a short random token, different for every visitor and every run. Use it for
  anything that must be new, such as an email address or a username.
- `{{userA.email}}` and `{{userA.password}}` read a field of a test account from `accounts`.
- A value that starts with `env:` reads an environment variable, so passwords stay out of git:
  `"password": "env:TEST_USER_A_PASSWORD"`. If the variable is not set, the journey checks are
  skipped and the message names the variable.

Test account values are never printed. If one shows up in text that CrashBuddy would show, it is
replaced by `[hidden]`. Use test accounts only, never real ones.

## Exploring while logged in

Name one journey that logs in, and the automatic explorer plays it first and then explores the
site as that user (so it also tries the buttons and forms on pages behind the login):

```json
{ "accounts": { "userA": { "email": "tester@example.test", "password": "env:TEST_USER_A_PASSWORD" } },
  "loginJourney": "Log in",
  "journeys": [ { "name": "Log in", "steps": [ ... ] } ] }
```

If the login does not work (or the password variable is not set), the explorer carries on without
logging in and the report says why. The explorer still never uses a log-out, delete or pay control.

## Under load

`explorer/journeys-under-load` first plays the journey alone, then with `visitors` visitors at the
same moment (2 to 20, default 5), each in its own browser window with its own cookies and its own
`{{unique}}` values. It reports visitors that failed, errors the app reported along the way, and a
journey that became much slower (at least 5 times, and at least 4 seconds longer than alone).

This is a realistic-use test with a few real browsers. It is not a high-volume traffic test; the
API load checks do that.

**A journey must be repeatable.** It is played more than once, and sometimes at the same time as
itself. Use `{{unique}}` for anything that has to be new. A journey that fails when played a second
time is not load-tested and the report says why.

## Limits

At most 20 journeys, 40 steps per journey and 10 accounts. A file with a mistake stops the journey
checks with a message that says what to fix (the other checks still run).

## Safety

- The browser can only reach your own app. Anything that would leave it is blocked.
- Faking outside services (payments, email) is not done yet (Phase 5). If your journey makes your
  app call a real payment or email service with real keys, that call is real. Use test keys.

# Break what's underneath: `services` in crashbuddy.json

Most apps lean on something outside themselves: a payment service, an email service, a database, a
cache. When that thing fails, does your app crash, hang, show visitors an error trace, or carry on
calmly? CrashBuddy can answer that by standing in for those things and then breaking them on purpose.

Everything happens on your own machine. Your app never talks to the real service during the test.

AI APIs (OpenAI, Anthropic, Groq) need no setting: CrashBuddy always points the app it starts at its own AI stand-in, so tests never make paid AI calls. See the README section "No surprise AI bills".

## 1. Tell CrashBuddy what your app depends on

Add a `services` list to `crashbuddy.json`, next to your project files:

```json
{
  "start": "node server.js",
  "env": { "DATABASE_URL": "postgres://app:secret@localhost:5432/app_test" },
  "services": [
    { "name": "payments", "kind": "fake-api", "env": "PAYMENTS_URL" },
    { "name": "database", "kind": "proxy", "env": "DATABASE_URL" }
  ]
}
```

Each service has:

| Setting | Meaning |
| --- | --- |
| `name` | A short label shown in the report: lowercase letters, digits and dashes, up to 30 characters. |
| `kind` | `fake-api` or `proxy` (below). |
| `env` | The environment variable your app reads the address from. |
| `path` | `fake-api` only. Text added after the address, for apps that expect something like `<address>/v1`. |
| `reply` | `fake-api` only. The JSON the fake answers with while healthy. The default is `{"ok": true}`. |

You can list up to 8 services.

### `fake-api`: stand-in for an outside web service

CrashBuddy starts a small fake web service on a free port of your machine and puts its address in
the variable you named. Your app calls the fake instead of the real thing. Use it for payments,
email, SMS, AI services and anything else your app calls over `http://`.

Your app must read the address from that variable. For example, in Node:

```js
const paymentsUrl = process.env.PAYMENTS_URL ?? 'https://api.payments.example';
```

### `proxy`: stand-in for a database or cache

The variable must already hold the address of a database or cache **running on your machine**, either
in the `env` setting of `crashbuddy.json` or in your shell. CrashBuddy puts a pass-through in front
of it and rewrites the variable so your app connects to the pass-through. Nothing is changed in your
database. CrashBuddy can only cut or slow the line.

Works with `postgres://`, `postgresql://`, `mysql://`, `redis://`, `mongodb://` and `amqp://`
addresses that point at `localhost` or `127.x.x.x`. A missing port falls back to the usual one.

Not supported, and left out with a message: encrypted addresses (`rediss://`, `amqps://`),
`mongodb+srv://`, addresses with more than one server, and anything on another machine.

CrashBuddy does not start databases. Run a throwaway test database yourself and point the variable
at it.

## 2. What CrashBuddy does with them

1. It starts the stand-ins, then your app, with the new addresses in its environment.
2. It opens your simple pages one at a time and watches which of them use each service.
   Pages that never touch a service are never blamed for it.
3. For each service it breaks things one way at a time and opens those pages again:

   | Service | Breakage |
   | --- | --- |
   | fake-api | answers 500, answers 429, drops the connection, sends a body that is not JSON, sends an empty body, answers after 8 seconds, never answers |
   | proxy | refuses connections and drops the open ones, slows everything by 3 seconds |

4. After each breakage it puts the service back and checks the pages work again within 5 seconds.
5. If the app died, it starts it again so the remaining breakages can still be tried.

### What counts as a problem

| What happened | Severity |
| --- | --- |
| The app stopped answering (it crashed) | high |
| A page never answered (it hangs) | high |
| A page did not work again once the service was back | high |
| A page showed visitors an error trace | medium |
| A page waited the full 8 seconds for a slow service, so it has no timeout of its own | medium |

A calm error page (a 500 or 503 with no trace) is **not** a problem. If your database is gone, an
honest "try again later" is the right answer.

### The checks

| Check | Question |
| --- | --- |
| `underneath/outside-service-errors` | Does the app survive the service answering errors or dropping the line? |
| `underneath/outside-service-bad-answers` | Does it survive an empty or garbled answer? |
| `underneath/outside-service-slow` | Does it give up on a slow or silent service? |
| `underneath/dependency-down` | Does it survive the database or cache disappearing? |
| `underneath/dependency-slow` | Does it survive the database being slow? |
| `underneath/recovery` | Does it come back by itself once the service is back? |
| `underneath/restart-recovery` | Does it start again after being stopped, with its pages working? Needs no `services`. |

A check with nothing to test is skipped, with the reason shown, and a skipped check never changes
your score. They count under Reliability.

## 3. Limits to know about

- The address must come from the environment. If your code has the address written in, CrashBuddy
  cannot redirect it, and the check says "no page used the service".
- Only simple pages are opened (GET). Pages with a variable part (`/blog/[slug]`) and pages whose
  name suggests they change something (`/logout`, `/checkout`, `/delete`) are left alone, so a
  failure that only happens when a form is sent or a payment is made is not tested yet.
- `https://` services cannot be faked and encrypted database addresses cannot go through the proxy.
- It does not work with `--url` (CrashBuddy has to start the app to rewire it and restart it), with
  Next.js projects (they use the Production Cage instead), or with plain HTML sites.
- The restart check stops the app abruptly. It does not test a graceful shutdown.

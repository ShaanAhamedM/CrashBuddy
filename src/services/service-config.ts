/** What a project can ask CrashBuddy to stand in for. */
export type ServiceKind = 'fake-api' | 'proxy';

export interface FakeApiServiceConfig {
  readonly kind: 'fake-api';
  readonly name: string;
  /** Environment variable that receives the fake service's address. */
  readonly env: string;
  /** Text added after the address, for apps whose variable holds something like `<base>/v1`. */
  readonly path?: string;
  /** JSON answered while the service is healthy. */
  readonly reply?: unknown;
}

export interface ProxyServiceConfig {
  readonly kind: 'proxy';
  readonly name: string;
  /** Environment variable that already holds the dependency's address. Rewritten to the proxy's. */
  readonly env: string;
}

export type ServiceConfig = FakeApiServiceConfig | ProxyServiceConfig;

export const MAX_SERVICES = 8;
export const MAX_REPLY_LENGTH = 10_000;

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,29}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The app's own address variables. Pointing a service at one would break the start. */
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set(['PORT', 'HOST', 'HOSTNAME']);
const KNOWN_ENTRY_KEYS: Readonly<Record<ServiceKind, ReadonlySet<string>>> = {
  'fake-api': new Set(['name', 'kind', 'env', 'path', 'reply']),
  proxy: new Set(['name', 'kind', 'env']),
};

export interface ParsedServices {
  readonly services: readonly ServiceConfig[];
  /** Plain notes such as ignored setting names. Contain no setting values. */
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !/[\s?#]/.test(value) &&
    value.length <= 100
  );
}

/**
 * Validates the `services` setting of crashbuddy.json. `fail` throws the error that stops the run,
 * because quietly ignoring a service the user listed would leave them thinking it was tested.
 */
export function parseServiceConfigs(
  raw: unknown,
  fail: (message: string) => never,
): ParsedServices {
  if (!Array.isArray(raw)) {
    return fail(
      '"services" must be a list, for example [{"name": "payments", "kind": "fake-api", "env": "PAYMENTS_URL"}].',
    );
  }
  if (raw.length > MAX_SERVICES) {
    return fail(`"services" can list at most ${String(MAX_SERVICES)} services.`);
  }

  const warnings: string[] = [];
  const services: ServiceConfig[] = [];
  const names = new Set<string>();
  const envNames = new Set<string>();

  raw.forEach((entry: unknown, index) => {
    const where = `services[${String(index)}]`;
    if (!isRecord(entry)) {
      return fail(`${where} must be an object with a name, a kind and an env.`);
    }
    const kind = entry['kind'];
    if (kind !== 'fake-api' && kind !== 'proxy') {
      return fail(`${where} needs "kind" to be "fake-api" or "proxy".`);
    }
    const name = entry['name'];
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
      return fail(
        `${where} needs a "name" of lowercase letters, digits and dashes (up to 30), such as "payments".`,
      );
    }
    if (names.has(name)) {
      return fail(`${where}: the name "${name}" is used twice.`);
    }
    const env = entry['env'];
    if (typeof env !== 'string' || !ENV_NAME_RE.test(env) || RESERVED_ENV_NAMES.has(env)) {
      return fail(
        `${where} ("${name}") needs an "env" that is a variable name your app reads, other than PORT or HOST.`,
      );
    }
    if (envNames.has(env)) {
      return fail(`${where} ("${name}"): the variable ${env} is already used by another service.`);
    }
    names.add(name);
    envNames.add(env);

    for (const key of Object.keys(entry)) {
      if (!KNOWN_ENTRY_KEYS[kind].has(key)) {
        warnings.push(`${where} ("${name}"): the setting "${key.slice(0, 40)}" was ignored.`);
      }
    }

    if (kind === 'proxy') {
      services.push({ kind, name, env });
      return;
    }

    const path = entry['path'];
    if (path !== undefined && !isValidPath(path)) {
      return fail(
        `${where} ("${name}"): "path" must start with a single "/" and have no spaces, "?" or "#".`,
      );
    }
    const reply = entry['reply'];
    if (reply !== undefined) {
      const text = JSON.stringify(reply);
      if (text === undefined || text.length > MAX_REPLY_LENGTH) {
        return fail(
          `${where} ("${name}"): "reply" must be JSON of at most ${String(MAX_REPLY_LENGTH)} characters.`,
        );
      }
    }
    services.push({
      kind,
      name,
      env,
      ...(path !== undefined ? { path } : {}),
      ...(reply !== undefined ? { reply } : {}),
    });
  });

  return { services, warnings };
}

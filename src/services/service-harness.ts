import { planProxy } from './connection-url.js';
import { FAKE_API_FAULTS, isFakeApiFault, startFakeApi } from './fake-api.js';
import type { ServiceConfig, ServiceKind } from './service-config.js';
import { PROXY_FAULTS, isProxyFault, startTcpProxy } from './tcp-proxy.js';

/** One running stand-in, seen the same way whatever kind it is. */
export interface LiveService {
  readonly name: string;
  readonly kind: ServiceKind;
  /** The names of the ways this service can be broken, such as `error-500` or `down`. */
  readonly faults: readonly string[];
  /** How much the app has used it so far. Only compared before and after, never shown. */
  usage(): number;
  /** Breaks the service in the named way. Throws for a name it does not know. */
  breakIt(fault: string): Promise<void>;
  /** Puts the service back to normal. */
  fix(): Promise<void>;
}

export interface ServiceHarness {
  /** Variables to add to the app's environment. They hold addresses, so never print them. */
  readonly env: Readonly<Record<string, string>>;
  readonly services: readonly LiveService[];
  /** Plain notes about services that could not be set up. Contain no addresses or secrets. */
  readonly notes: readonly string[];
  stop(): Promise<void>;
}

export interface ServiceOptions {
  /** How long the `slow` fault holds things back. Meant for tests. */
  readonly slowDelayMs?: number;
}

function unknownFault(name: string, fault: string): Error {
  return new Error(`The service "${name}" has no fault called "${fault}".`);
}

/**
 * Starts the stand-ins a project listed. `appEnv` is what the app will see (the shell environment
 * plus the `env` setting), which is where a proxy finds the address it has to stand in front of.
 * A service that cannot be set up is left out with a note; it never stops the audit.
 */
export async function startServices(
  configs: readonly ServiceConfig[],
  appEnv: Readonly<Record<string, string | undefined>>,
  options: ServiceOptions = {},
): Promise<ServiceHarness> {
  const env: Record<string, string> = {};
  const services: LiveService[] = [];
  const notes: string[] = [];
  const stoppers: (() => Promise<void>)[] = [];

  const stopAll = async (): Promise<void> => {
    await Promise.allSettled(stoppers.map((stop) => stop()));
  };

  try {
    for (const config of configs) {
      if (config.kind === 'fake-api') {
        const api = await startFakeApi({
          ...(config.reply !== undefined ? { reply: config.reply } : {}),
          ...(options.slowDelayMs !== undefined ? { slowDelayMs: options.slowDelayMs } : {}),
        });
        stoppers.push(() => api.stop());
        env[config.env] = `${api.url}${config.path ?? ''}`;
        services.push({
          name: config.name,
          kind: 'fake-api',
          faults: FAKE_API_FAULTS,
          usage: () => api.requestCount(),
          breakIt: (fault) => {
            if (!isFakeApiFault(fault)) {
              return Promise.reject(unknownFault(config.name, fault));
            }
            api.setFault(fault);
            return Promise.resolve();
          },
          fix: () => {
            api.setFault(undefined);
            return Promise.resolve();
          },
        });
        continue;
      }

      const original = appEnv[config.env];
      if (original === undefined || original.trim() === '') {
        notes.push(
          `The service "${config.name}" was left out: ${config.env} is not set, so there is nothing to stand in front of. Put it in the "env" setting or your shell.`,
        );
        continue;
      }
      const plan = planProxy(original);
      if (!plan.ok) {
        notes.push(`The service "${config.name}" was left out: ${config.env} ${plan.reason}.`);
        continue;
      }
      const proxy = await startTcpProxy({
        target: plan.target,
        ...(options.slowDelayMs !== undefined ? { slowDelayMs: options.slowDelayMs } : {}),
      });
      stoppers.push(() => proxy.stop());
      env[config.env] = plan.addressVia(proxy.port);
      services.push({
        name: config.name,
        kind: 'proxy',
        faults: PROXY_FAULTS,
        usage: () => proxy.carried(),
        breakIt: (fault) => {
          if (!isProxyFault(fault)) {
            return Promise.reject(unknownFault(config.name, fault));
          }
          return proxy.setFault(fault);
        },
        fix: () => proxy.setFault(undefined),
      });
    }
  } catch (error: unknown) {
    await stopAll();
    throw error;
  }

  return { env, services, notes, stop: stopAll };
}

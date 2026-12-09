import type { ProxyTarget } from './tcp-proxy.js';

/** Ports used when a connection string leaves the port out. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  'postgres:': 5432,
  'postgresql:': 5432,
  'mysql:': 3306,
  'redis:': 6379,
  'mongodb:': 27017,
  'amqp:': 5672,
};

/** Address types where the proxy cannot work, with the reason shown to the user. */
const REFUSED_SCHEMES: Readonly<Record<string, string>> = {
  'rediss:': 'uses an encrypted connection (rediss), which the proxy cannot stand in front of',
  'mongodb+srv:': 'is a mongodb+srv address, which looks its servers up by name',
  'amqps:': 'uses an encrypted connection (amqps), which the proxy cannot stand in front of',
  'https:': 'is a web address, use a fake-api service for those',
  'http:': 'is a web address, use a fake-api service for those',
};

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '[::1]']);
const IPV4_LOOPBACK_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export type ProxyPlan =
  | {
      readonly ok: true;
      readonly target: ProxyTarget;
      /** The same connection string, pointing at the proxy instead. Contains secrets: never print. */
      readonly addressVia: (proxyPort: number) => string;
    }
  | { readonly ok: false; readonly reason: string };

function refuse(reason: string): ProxyPlan {
  return { ok: false, reason };
}

/**
 * Reads a connection string such as `postgres://user:pass@localhost:5432/app` and works out where
 * the real dependency is and how to point the same string at the proxy. Only dependencies on this
 * machine are accepted, because CrashBuddy only tests what runs locally. The reasons never contain
 * the connection string, which may hold a password.
 */
export function planProxy(value: string): ProxyPlan {
  // Replica-set style strings (host1:1,host2:2) are not valid URLs, so spot them before parsing.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1] ?? '';
  if (authority.slice(authority.lastIndexOf('@') + 1).includes(',')) {
    return refuse('lists more than one server, which the proxy does not support');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse('is not a connection address CrashBuddy can read');
  }
  const refusedBecause = REFUSED_SCHEMES[url.protocol];
  if (refusedBecause !== undefined) {
    return refuse(refusedBecause);
  }
  if (url.hostname === '') {
    return refuse('has no host in it');
  }
  const host = url.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host) && !IPV4_LOOPBACK_RE.test(host)) {
    return refuse(
      'points at another machine. CrashBuddy only puts the proxy in front of a dependency on this machine',
    );
  }
  const port = url.port !== '' ? Number(url.port) : DEFAULT_PORTS[url.protocol];
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    return refuse('has no port and CrashBuddy does not know the usual one for it');
  }
  return {
    ok: true,
    target: { host: host === '[::1]' ? '::1' : host, port },
    addressVia: (proxyPort) => {
      const rewritten = new URL(value);
      rewritten.hostname = '127.0.0.1';
      rewritten.port = String(proxyPort);
      return rewritten.toString();
    },
  };
}

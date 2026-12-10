import { createServer, type Server } from 'node:http';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
};

const MAX_SERVED_BYTES = 20 * 1024 * 1024;

export interface StaticServerOptions {
  /** Folder to serve. Everything inside it is served, like a basic web host would. */
  readonly rootDir: string;
  readonly port: number;
}

export interface StaticServerHandle {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

/**
 * Serves a plain HTML folder on 127.0.0.1 for testing. Read-only (GET and HEAD), never follows a
 * path outside the folder (including through symlinks), and serves `index.html` for folders.
 * Every file in the folder is served on purpose: that is what uploading the folder to a basic
 * host would publish, so the exposed-files check can say so.
 */
export async function startStaticServer(options: StaticServerOptions): Promise<StaticServerHandle> {
  const rootReal = await realpath(resolve(options.rootDir));
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const method = request.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' }).end();
        return;
      }
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
      } catch {
        response.writeHead(400).end('Bad request');
        return;
      }
      if (pathname.includes('\0')) {
        response.writeHead(400).end('Bad request');
        return;
      }

      let candidate = resolve(rootReal, `.${pathname}`);
      try {
        const first = await stat(candidate);
        if (first.isDirectory()) {
          candidate = join(candidate, 'index.html');
        }
        const real = await realpath(candidate);
        if (real !== rootReal && !real.startsWith(rootPrefix)) {
          response.writeHead(404).end('Not found');
          return;
        }
        const info = await stat(real);
        if (!info.isFile() || info.size > MAX_SERVED_BYTES) {
          response.writeHead(404).end('Not found');
          return;
        }
        const type = MIME_TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream';
        response.writeHead(200, { 'content-type': type, 'content-length': String(info.size) });
        if (method === 'HEAD') {
          response.end();
          return;
        }
        // pipeline closes the file when the browser gives up mid-download, which animated pages
        // do often. A bare pipe would leave the file open until garbage collection.
        pipeline(createReadStream(real), response, () => {
          // An aborted or failed download is normal here: pipeline has already closed both sides.
        });
      } catch {
        if (!response.headersSent) {
          response.writeHead(404).end('Not found');
        } else {
          response.destroy();
        }
      }
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  return {
    url: `http://127.0.0.1:${String(options.port)}`,
    port: options.port,
    stop: () =>
      new Promise<void>((resolveStop) => {
        server.close(() => {
          resolveStop();
        });
        server.closeAllConnections();
      }),
  };
}

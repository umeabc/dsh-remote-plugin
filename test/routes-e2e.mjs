/**
 * Host-route admission across the two DSH web server shapes this plugin runs on:
 *
 * - DSH 0.3 authenticates named Web routes before dispatch and hands the
 *   admitted Peer to the handler as a third argument. The plugin must trust
 *   that Peer instead of re-running `connection.admit` (which needs a service
 *   injection 0.3 hosts do not give the plugin).
 * - DSH 0.2 calls the handler with (request, response) only; the plugin keeps
 *   calling `connection.admit` itself as the fallback.
 */

import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
}

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dshmb-routes-'));
const { apply } = await import('../index.js');

// Minimal owner-authenticated DSH origin: token exchange issues a cookie, every
// other request without it answers 401.
const origin = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/' && url.searchParams.get('token') === 'launch-token') {
    response.writeHead(303, {
      location: './',
      'set-cookie': 'dsh-auth-test=secret; Path=/; HttpOnly; SameSite=Strict',
    });
    response.end();
    return;
  }
  if (!String(request.headers.cookie ?? '').includes('dsh-auth-test=secret')) {
    response.writeHead(401, { 'content-type': 'text/plain' });
    response.end('unauthenticated');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.end('real dsh page');
});
await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve));
const originUrl = `http://127.0.0.1:${origin.address().port}`;

/** Stand up one host shape and expose its registered routes. */
async function startHost(kind) {
  const routes = [];
  const disposers = [];
  const webServer = {
    getOrigin: () => originUrl,
    register: (route) => {
      routes.push(route);
      return () => {
        const at = routes.indexOf(route);
        if (at !== -1) routes.splice(at, 1);
      };
    },
  };
  const ctx = {
    webServer,
    connection: kind === '0.2'
      ? {
          authenticatedUrl: (base) => `${base}?token=launch-token`,
          admit: () => ({ ok: true }),
        }
      : {
          admit: () => {
            throw new Error('0.3 hosts must use the Peer passed to the handler');
          },
        },
    emit(target, event, base, entries) {
      if (kind === '0.3' && target === webServer && event === 'webserver/entry-url') {
        entries.push({ label: 'dsh web', url: `${base}?token=launch-token`, open: true });
      }
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
    get: () => undefined,
  };
  await apply(ctx, {
    lan: { enabled: false },
    relay: { enabled: false },
    direct: { enabled: false },
  });

  // A tiny dispatcher with the two calling conventions: 0.3 passes an admitted
  // Peer, 0.2 does not. `admitPeer` lets one test send an unauthenticated 0.3
  // request to prove the plugin does not trust anonymous calls.
  const dispatch = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const route = routes.find((candidate) => candidate.kind === 'exact' && candidate.path === pathname);
    if (route === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    const peer = kind === '0.3' && dispatch.admitPeer !== false ? { principal: { kind: 'owner' } } : undefined;
    Promise.resolve(route.handler(request, response, peer)).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((resolve) => dispatch.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dispatch.address().port}`;

  return {
    dispatch,
    base,
    async stop() {
      await new Promise((resolve) => dispatch.close(resolve));
      for (const disposer of disposers.splice(0)) await disposer();
    },
  };
}

// DSH 0.3: admitted Peer is trusted; connection.admit is never called.
{
  const host = await startHost('0.3');
  const ok = await fetch(`${host.base}/__mobile/status`);
  const body = await ok.json();
  check('0.3: admitted Peer reaches the route', ok.status === 200 && typeof body.version === 'string', `status=${ok.status}`);

  host.dispatch.admitPeer = false;
  const denied = await fetch(`${host.base}/__mobile/status`);
  check('0.3: request without a Peer is refused', denied.status === 401, `status=${denied.status}`);
  await host.stop();
}

// DSH 0.2: no Peer; the plugin falls back to connection.admit.
{
  const host = await startHost('0.2');
  const ok = await fetch(`${host.base}/__mobile/status`);
  check('0.2: connection.admit fallback allows the route', ok.status === 200, `status=${ok.status}`);
  await host.stop();
}

await new Promise((resolve) => origin.close(resolve));

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length === 0 ? 0 : 1;

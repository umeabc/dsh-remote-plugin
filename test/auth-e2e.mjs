/**
 * Auth self-test for the two DSH host shapes the bridge must support:
 *
 * - DSH 0.3 publishes the launch token through `webserver/entry-url` and may
 *   activate the authentication provider after this plugin. The first proxied
 *   request must retry the exchange instead of staying unauthenticated until a
 *   host restart.
 * - DSH 0.2 exposes `connection.authenticatedUrl`; that path stays supported.
 */

import { createServer } from 'node:http';
import { Store, Upstream } from '../core.js';

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
}

const upstreamServer = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/' && url.searchParams.get('token') === 'launch-token') {
    response.writeHead(303, {
      location: './',
      'set-cookie': 'dsh-auth-abc=secret; Path=/; HttpOnly; SameSite=Strict',
    });
    response.end();
    return;
  }
  if (!String(request.headers.cookie ?? '').includes('dsh-auth-abc=secret')) {
    response.writeHead(401, { 'content-type': 'text/plain' });
    response.end('unauthenticated');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.end('authorized');
});
await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${upstreamServer.address().port}`;
const store = await new Store('./.test-auth-store.json').load();

// 1. DSH 0.3: provider not ready during activation, ready for the first request.
let ready = false;
const webServer = { getOrigin: () => origin };
const ctx03 = {
  webServer,
  connection: {},
  emit(target, event, base, entries) {
    if (ready && target === webServer && event === 'webserver/entry-url') {
      entries.push({ label: 'dsh web', url: `${base}?token=launch-token`, open: true });
    }
  },
};
const soon = new Upstream(ctx03);
await soon.start();
check('activation without a ready auth provider still starts', soon.cookie === null);
ready = true;
const proxied = await fetch(`http://127.0.0.1:${soon.port}/hello`);
const proxiedText = await proxied.text();
check(
  'first proxied request retries the launch-token exchange',
  proxied.status === 200 && proxiedText === 'authorized' && soon.cookie.startsWith('dsh-auth-abc='),
  `${proxied.status} ${proxiedText.slice(0, 20)} cookie=${soon.cookie === null ? 'null' : 'set'}`,
);
await soon.stop();

// 2. DSH 0.2: the old connection method is still used when present.
const ctx02 = {
  webServer: { getOrigin: () => origin },
  connection: { authenticatedUrl: (base) => `${base}?token=launch-token` },
};
const legacy = new Upstream(ctx02);
await legacy.start();
const legacyResponse = await fetch(`http://127.0.0.1:${legacy.port}/hello`);
check(
  'legacy connection.authenticatedUrl path still works',
  legacyResponse.status === 200 && (await legacyResponse.text()) === 'authorized',
);
await legacy.stop();

upstreamServer.close();
const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length === 0 ? 0 : 1;

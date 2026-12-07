// Round 84: public (tunnel) mode of the dev server. Synthetic requests only; the key below is a test value.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createDevServer } from '../../dev-server/server.mjs';
import { createPublicGate, COOKIE } from '../../dev-server/public-mode.mjs';

const KEY = 'test-key-0123456789abcdef', HOST = 'quiet-lake-1234.trycloudflare.com';
let temporary, server, port;
before(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), 'pz-public-test-'));
  await mkdir(path.join(temporary, 'web'));
  await mkdir(path.join(temporary, 'cp'), { recursive: true });
  await writeFile(path.join(temporary, 'web/play.html'), 'play page');
  await writeFile(path.join(temporary, 'web/boot.wasm'), Buffer.from([0, 97, 115, 109]));
  await writeFile(path.join(temporary, 'cp/probe.txt'), 'cp-bytes');
  server = await createDevServer({
    webRoot: path.join(temporary, 'web'),
    resourceRoots: [path.join(temporary, 'cp')],
    pzHome: undefined,
    publicKey: KEY,
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); port = server.address().port;
});
after(async () => { await new Promise(r => server.close(r)); await rm(temporary, { recursive: true }); });

const request = (pathname, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: { Host: `127.0.0.1:${port}`, ...headers } }, res => {
    let body = ''; res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject); req.end();
});
const tunnel = (extra = {}) => ({ Host: HOST, 'cf-connecting-ip': '203.0.113.9', ...extra });

test('local requests are unchanged and keep COOP/COEP', async () => {
  const r = await request('/play.html');
  assert.equal(r.status, 200); assert.equal(r.body, 'play page');
  assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin'); assert.equal(r.headers['cross-origin-embedder-policy'], 'require-corp');
});

test('a public request without key or cookie, or with malformed cookie encoding, is 403 (never 500)', async () => {
  assert.equal((await request('/play.html', tunnel())).status, 403);
  assert.equal((await request('/play.html?k=wrong-key-0123456789abcdef', tunnel())).status, 403);
  assert.equal((await request('/play.html', tunnel({ Cookie: `${COOKIE}=nope` }))).status, 403);
  assert.equal((await request('/play.html', tunnel({ Cookie: `${COOKIE}=%E0%A4%A` }))).status, 403, 'malformed URI encoding in cookie must not 500');
  assert.equal((await request('/play.html', { 'cf-connecting-ip': '203.0.113.9' })).status, 403, 'cf header with a local Host is still public');
  assert.equal((await request('/play.html', { Host: 'evil.example.com' })).status, 403, 'unknown host');
});

test('the right key on HTML GET navigations sets HttpOnly cookie and 302 redirects without k; subresources serve 200', async () => {
  const htmlNav = await request(`/play.html?x=1&k=${KEY}`, tunnel());
  assert.equal(htmlNav.status, 302);
  assert.equal(htmlNav.headers.location, '/play.html?x=1');
  assert.equal(htmlNav.headers['referrer-policy'], 'no-referrer');
  const htmlCookie = htmlNav.headers['set-cookie'][0];
  assert.match(htmlCookie, new RegExp(`^${COOKIE}=`));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(htmlCookie.includes(flag), flag);
  assert.equal(htmlNav.headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(htmlNav.headers['cross-origin-embedder-policy'], 'require-corp');

  const subresource = await request(`/boot.wasm?x=1&k=${KEY}`, tunnel());
  assert.equal(subresource.status, 200);
  const subCookie = subresource.headers['set-cookie'][0];
  assert.match(subCookie, new RegExp(`^${COOKIE}=`));

  const again = await request('/play.html?x=1', tunnel({ Cookie: `${COOKIE}=${KEY}`, 'sec-fetch-site': 'same-origin' }));
  assert.equal(again.status, 200); assert.equal(again.body, 'play page'); assert.equal(again.headers['set-cookie'], undefined);
  assert.equal(again.headers['referrer-policy'], 'no-referrer');
  assert.equal((await request('/play.html?k=wrong-key-0123456789abcdef', tunnel({ Cookie: `${COOKIE}=${KEY}` }))).status, 403, 'a wrong k is refused even with a good cookie');

  const cpPublic = await request('/classpath/lookup?name=probe.txt', tunnel({ Cookie: `${COOKIE}=${KEY}`, 'sec-fetch-site': 'same-origin' }));
  assert.equal(cpPublic.status, 200);
  assert.deepEqual(JSON.parse(cpPublic.body), [`https://${HOST}/classpath/resource/0/probe.txt`]);

  const cpLocal = await request('/classpath/lookup?name=probe.txt');
  assert.equal(cpLocal.status, 200);
  assert.deepEqual(JSON.parse(cpLocal.body), [`http://127.0.0.1:${port}/classpath/resource/0/probe.txt`]);
});

test('public static code and the favicon need no key; the game files and pages still do', async () => {
  assert.equal((await request('/favicon.ico', tunnel())).status, 204);
  assert.equal((await request('/style.css', tunnel())).status, 404, 'allowed through the gate (the file does not exist in this fixture)');
  assert.equal((await request('/runtime/gl.mjs', tunnel())).status, 404);
  for (const p of ['/play.html', '/boot.wasm', '/media/x.bin', '/warm-media.json', '/packs/a.pack']) assert.equal((await request(p, tunnel())).status, 403, p);
});

test('a valid cookie does not open cross-site subresources', async () => {
  const cookie = `${COOKIE}=${KEY}`;
  assert.equal((await request('/boot.wasm', tunnel({ Cookie: cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }))).status, 403);
  assert.equal((await request('/play.html', tunnel({ Cookie: cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }))).status, 200);
});

test('websocket upgrades: 403 without the cookie or with a foreign Origin, local rules untouched', async () => {
  const upgrade = (headers, url = '/ws') => request(url, { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers });
  assert.equal((await upgrade(tunnel({ Origin: `https://${HOST}` }))).status, 403);
  assert.equal((await upgrade(tunnel({ Origin: `https://${HOST}` }), '/ws?k=wrong-key-0123456789abcdef')).status, 403);
  assert.equal((await upgrade(tunnel({ Origin: 'https://other.trycloudflare.com', Cookie: `${COOKIE}=${KEY}` }))).status, 403);
  assert.equal((await upgrade({ Origin: 'http://evil.example.com' })).status, 403);
});

test('gate unit: verdicts and a missing/short key', () => {
  const gate = createPublicGate({ key: KEY });
  const req = (h) => ({ headers: h, url: '/' });
  assert.equal(gate.wsAllowed(req({ host: '127.0.0.1:8098' })), null);
  assert.equal(gate.wsAllowed(req({ host: HOST, origin: `https://${HOST}`, cookie: `a=b; ${COOKIE}=${KEY}` })), true);
  assert.equal(gate.wsAllowed(req({ host: HOST, origin: `https://${HOST}`, cookie: `${COOKIE}=x` })), false);
  assert.equal(gate.wsAllowed({ headers: { host: HOST, origin: `https://${HOST}` }, url: `/ws?k=${KEY}` }), true, 'the key in the query works without a cookie');
  assert.equal(gate.wsAllowed({ headers: { host: HOST, origin: `https://${HOST}` }, url: '/ws?k=nope' }), false);
  assert.equal(gate.wsAllowed(req({ host: HOST, cookie: `${COOKIE}=${KEY}` })), false, 'Origin is required');
  const off = createPublicGate({ key: 'short' });
  assert.equal(off.enabled, false); assert.equal(off.wsAllowed(req({ host: HOST, origin: `https://${HOST}`, cookie: `${COOKIE}=short` })), false);
});

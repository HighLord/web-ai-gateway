import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { checkRequest, hostnameOf } from '../src/http/guard.js';
import { resolveInside } from '../src/http/staticFiles.js';
import { readJsonBody } from '../src/http/body.js';

const request = (headers) => ({ headers });

test('hostnameOf strips ports and keeps IPv6 brackets', () => {
  assert.equal(hostnameOf('127.0.0.1:8089'), '127.0.0.1');
  assert.equal(hostnameOf('LocalHost:80'), 'localhost');
  assert.equal(hostnameOf('[::1]:8089'), '[::1]');
});

test('loopback binding rejects foreign Host headers (DNS rebinding)', () => {
  const bound = { boundHost: '127.0.0.1' };
  assert.equal(checkRequest(request({ host: '127.0.0.1:8089' }), bound), null);
  assert.equal(checkRequest(request({ host: 'localhost:8089' }), bound), null);
  assert.equal(checkRequest(request({ host: 'attacker.example:8089' }), bound).code, 'invalid_host');
});

test('requests without an Origin header (SDKs, curl) pass', () => {
  assert.equal(checkRequest(request({ host: '127.0.0.1:8089' }), { boundHost: '127.0.0.1' }), null);
});

test('same-origin browser requests pass; other sites are blocked unless allow-listed', () => {
  const bound = { boundHost: '127.0.0.1', allowedOrigins: ['https://app.example'] };
  assert.equal(checkRequest(request({ host: '127.0.0.1:8089', origin: 'http://127.0.0.1:8089' }), bound), null);
  assert.equal(checkRequest(request({ host: '127.0.0.1:8089', origin: 'https://evil.example' }), bound).code, 'origin_not_allowed');
  assert.equal(checkRequest(request({ host: '127.0.0.1:8089', origin: 'https://app.example' }), bound), null);
  assert.equal(checkRequest(request({ host: '127.0.0.1:8089', origin: 'garbage' }), bound).code, 'origin_not_allowed');
});

test('extension origins are accepted only where explicitly allowed', () => {
  const headers = { host: '127.0.0.1:8089', origin: 'chrome-extension://abcdef' };
  assert.equal(checkRequest(request(headers), { boundHost: '127.0.0.1' }).code, 'origin_not_allowed');
  assert.equal(checkRequest(request(headers), { boundHost: '127.0.0.1', allowExtensionOrigin: true }), null);
});

test('REGRESSION: static path check rejects traversal, including sibling directories sharing a prefix', () => {
  const publicDir = path.resolve('/app/public');
  assert.equal(resolveInside(publicDir, 'app.js'), path.resolve('/app/public/app.js'));
  assert.equal(resolveInside(publicDir, '../config.json'), null);
  assert.equal(resolveInside(publicDir, '../public-secrets/x.json'), null);
  assert.equal(resolveInside(publicDir, ''), null);
});

async function withBodyServer(maxBytes, send) {
  const server = http.createServer(async (req, res) => {
    try {
      res.end(JSON.stringify({ ok: true, body: await readJsonBody(req, maxBytes) }));
    } catch (error) {
      res.statusCode = error.status ?? 500;
      res.end(JSON.stringify({ code: error.code }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await send(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('request bodies are parsed, size-limited and validated', async () => {
  await withBodyServer(100, async (base) => {
    const ok = await fetch(base, { method: 'POST', body: '{"a":1}' });
    assert.deepEqual((await ok.json()).body, { a: 1 });
    assert.equal((await fetch(base, { method: 'POST', body: '' }).then((r) => r.json())).ok, true);
    const tooBig = await fetch(base, { method: 'POST', body: JSON.stringify({ text: 'x'.repeat(500) }) });
    assert.equal(tooBig.status, 413);
    const bad = await fetch(base, { method: 'POST', body: '{nope' });
    assert.equal(bad.status, 400);
  });
});

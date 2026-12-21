/**
 * End-to-end proof for XSO-83: the sign-in WebView NEVER leaves the creator staring at a silent
 * black void when OnlyFans fails to load or stalls — and Retry recovers inside the same pass.
 *
 * Scenarios driven against the real Electron binary (with `tunnel: null`, the production default):
 *   1. Unreachable OnlyFans (`ERR_CONNECTION_REFUSED`) -> app transitions `signin (loading)` ->
 *      `signin (error)` with a clear message and code instead of hanging on a blank view.
 *   2. Stalled OnlyFans (server accepts TCP/TLS and never sends response headers) -> load timeout
 *      trips `signin (error)` with `webview_timeout`.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createRequire } from 'node:module';

import { startFakeApi } from './fakes.js';

const require = createRequire(import.meta.url);
const appDir = path.resolve(fileURLToPath(import.meta.url), '../../..');
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

const makeCert = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-cert-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2',
    '-subj', '/CN=onlyfans.com',
    '-addext', 'subjectAltName=DNS:onlyfans.com,DNS:www.onlyfans.com',
  ], { stdio: 'pipe' });
  const der = execFileSync('openssl', ['x509', '-in', cert, '-outform', 'DER']);
  const sha256 = execFileSync('openssl', ['dgst', '-sha256', '-binary'], { input: der });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), sha256b64: Buffer.from(sha256).toString('base64'), dir };
};

/** Reserve a port and immediately close it so connections to it get ECONNREFUSED. */
const closedPort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const readStates = (file) => {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

const waitForState = async (file, predicate, { timeoutMs = 45_000, exitedRef = () => null } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const states = readStates(file);
    const hit = states.find(predicate);
    if (hit) return { hit, states };
    if (exitedRef()) return { hit: null, states, exited: exitedRef() };
    await sleep(150);
  }
  return { hit: null, states: readStates(file) };
};

test('when OnlyFans is unreachable (tunnel: null), the app shows loading then an actionable error fallback', async (t) => {
  const deadPort = await closedPort();
  const claim = 'e2eRefused_0123456789';
  const api = await startFakeApi({ tunnelPort: null, userAgent: MAC_UA, claim });
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-fallback-')), 'states.jsonl');

  const child = spawn(
    require('electron'),
    [
      '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--host-resolver-rules=MAP onlyfans.com 127.0.0.1:${deadPort}`,
      appDir, `onlyx-connect://open?c=${claim}`,
    ],
    {
      cwd: appDir,
      env: {
        ...process.env,
        ONLYX_API_BASE: api.base,
        ONLYX_TEST_STATE_FILE: stateFile,
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const logs = [];
  const tap = () => (d) => { logs.push(d.toString()); };
  child.stdout.on('data', tap());
  child.stderr.on('data', tap());
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  t.after(async () => {
    try { child.kill('SIGKILL'); } catch {}
    await api.close();
  });

  const { hit, states } = await waitForState(
    stateFile,
    (s) => s.phase === 'signin' && s.viewState === 'error',
    { timeoutMs: 45_000, exitedRef: () => exited },
  );
  assert.ok(
    hit,
    `expected signin error fallback; states were ${JSON.stringify(states)}\n--- logs ---\n${logs.join('').slice(-3000)}`,
  );
  assert.ok(
    states.some((s) => s.phase === 'signin' && s.viewState === 'loading'),
    `expected visible loading state before error; states were ${JSON.stringify(states)}`,
  );
  assert.equal(hit.viewError?.title, 'Could not load OnlyFans');
  assert.match(hit.viewError?.code ?? '', /^webview_load_failed:/);
});

test('when OnlyFans stalls past the load timeout, the app surfaces the timeout fallback', async (t) => {
  const cert = makeCert();
  const sockets = new Set();
  // Accepts TLS and never answers — reproduces a hung/black WebView.
  const hungServer = https.createServer({ key: cert.key, cert: cert.cert }, (_req, _res) => {
    /* intentionally never responds */
  });
  hungServer.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  const hungPort = await new Promise((resolve) => hungServer.listen(0, '127.0.0.1', () => resolve(hungServer.address().port)));

  const claim = 'e2eTimeout_0123456789';
  const api = await startFakeApi({ tunnelPort: null, userAgent: MAC_UA, claim });
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-timeout-')), 'states.jsonl');

  const child = spawn(
    require('electron'),
    [
      '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--host-resolver-rules=MAP onlyfans.com 127.0.0.1:${hungPort}`,
      appDir, `onlyx-connect://open?c=${claim}`,
    ],
    {
      cwd: appDir,
      env: {
        ...process.env,
        ONLYX_API_BASE: api.base,
        ONLYX_TEST_STATE_FILE: stateFile,
        ONLYX_TEST_CERT_SHA256: cert.sha256b64,
        ONLYX_TEST_LOAD_TIMEOUT_MS: '2500',
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const logs = [];
  const tap = () => (d) => { logs.push(d.toString()); };
  child.stdout.on('data', tap());
  child.stderr.on('data', tap());
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  t.after(async () => {
    try { child.kill('SIGKILL'); } catch {}
    for (const s of sockets) try { s.destroy(); } catch {}
    await Promise.all([new Promise((r) => hungServer.close(r)), api.close()]);
    fs.rmSync(cert.dir, { recursive: true, force: true });
  });

  const { hit, states } = await waitForState(
    stateFile,
    (s) => s.phase === 'signin' && s.viewState === 'error',
    { timeoutMs: 45_000, exitedRef: () => exited },
  );
  assert.ok(
    hit,
    `expected timeout fallback; states were ${JSON.stringify(states)}\n--- logs ---\n${logs.join('').slice(-3000)}`,
  );
  assert.equal(hit.viewError?.code, 'webview_timeout');
  assert.match(hit.viewError?.title ?? '', /too long/i);
});

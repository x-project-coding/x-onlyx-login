/**
 * End-to-end proof for XSO-83: the sign-in WebView NEVER leaves the creator staring at a silent
 * black void when OnlyFans fails to load, hits a TLS error, or stalls — and Retry recovers inside
 * the same pass while a new deep link resets Help.
 *
 * Scenarios driven against the real Electron binary (with `tunnel: null`, the production default):
 *   1. Unreachable OnlyFans (`ERR_CONNECTION_REFUSED`) -> app transitions `signin (loading)` ->
 *      `signin (error)` with `webview_load_failed:*`.
 *   2. Stalled OnlyFans (server accepts TLS and never responds) -> load timeout trips
 *      `signin (error)` with `webview_timeout`.
 *   3. Untrusted TLS certificate (self-signed cert without `ONLYX_TEST_CERT_SHA256`) ->
 *      `webview_cert_error` is reported and NOT overwritten by Chromium's follow-up
 *      `did-fail-provisional-load` / `did-fail-load`.
 *   4. Retry recovery + rapid double-Retry + `helpOpen` reset on a new deep link.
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

import { startFakeApi, startFakeOnlyFans } from './fakes.js';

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

const killAndClean = async (child, exitPromise, dirs) => {
  try { child.kill('SIGKILL'); } catch {}
  await Promise.race([exitPromise, sleep(2_000)]);
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
};

test('when OnlyFans is unreachable (tunnel: null), the app shows loading then an actionable error fallback', async (t) => {
  const deadPort = await closedPort();
  const claim = 'e2eRefused_0123456789';
  const api = await startFakeApi({ tunnelPort: null, userAgent: MAC_UA, claim });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-fallback-'));
  const stateFile = path.join(tmpDir, 'states.jsonl');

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
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => { exited = { code, signal }; resolve(); });
  });

  t.after(async () => {
    await killAndClean(child, exitPromise, [tmpDir]);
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-timeout-'));
  const stateFile = path.join(tmpDir, 'states.jsonl');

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
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => { exited = { code, signal }; resolve(); });
  });

  t.after(async () => {
    await killAndClean(child, exitPromise, [tmpDir, cert.dir]);
    for (const s of sockets) try { s.destroy(); } catch {}
    await Promise.all([new Promise((r) => hungServer.close(r)), api.close()]);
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

test('an untrusted TLS certificate preserves webview_cert_error and is not clobbered by did-fail-load', async (t) => {
  const cert = makeCert();
  const of = await startFakeOnlyFans({ key: cert.key, cert: cert.cert });
  const claim = 'e2eCertErr_0123456789';
  const api = await startFakeApi({ tunnelPort: null, userAgent: MAC_UA, claim });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-cert-err-'));
  const stateFile = path.join(tmpDir, 'states.jsonl');

  const env = {
    ...process.env,
    ONLYX_API_BASE: api.base,
    ONLYX_TEST_STATE_FILE: stateFile,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  };
  // Deliberately omit ONLYX_TEST_CERT_SHA256 so Chromium rejects the self-signed cert.
  delete env.ONLYX_TEST_CERT_SHA256;

  const child = spawn(
    require('electron'),
    [
      '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--host-resolver-rules=MAP onlyfans.com 127.0.0.1:${of.port}`,
      appDir, `onlyx-connect://open?c=${claim}`,
    ],
    { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const logs = [];
  const tap = () => (d) => { logs.push(d.toString()); };
  child.stdout.on('data', tap());
  child.stderr.on('data', tap());
  let exited = null;
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => { exited = { code, signal }; resolve(); });
  });

  t.after(async () => {
    await killAndClean(child, exitPromise, [tmpDir, cert.dir]);
    await Promise.all([of.close(), api.close()]);
  });

  const { hit, states } = await waitForState(
    stateFile,
    (s) => s.phase === 'signin' && s.viewState === 'error',
    { timeoutMs: 45_000, exitedRef: () => exited },
  );
  assert.ok(
    hit,
    `expected certificate_error fallback; states were ${JSON.stringify(states)}\n--- logs ---\n${logs.join('').slice(-3000)}`,
  );
  // Wait briefly so any follow-up did-fail-provisional-load / did-fail-load events would have fired.
  await sleep(1_500);
  const errorStates = readStates(stateFile).filter((s) => s.phase === 'signin' && s.viewState === 'error');
  assert.equal(
    errorStates.length,
    1,
    `expected exactly one error state (no duplicate clobbering); saw ${JSON.stringify(errorStates)}`,
  );
  assert.equal(errorStates[0].viewError?.code, 'webview_cert_error');
});

test('Retry recovers inside the same pass (even on rapid double-Retry) and a new deep link resets Help', async (t) => {
  const cert = makeCert();
  const claim = 'e2eRetryOk_0123456789';
  const api = await startFakeApi({ tunnelPort: null, userAgent: MAC_UA, claim, connectAfter: 1 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyx-e2e-retry-'));
  const stateFile = path.join(tmpDir, 'states.jsonl');
  const reportFile = path.join(tmpDir, 'report.json');
  const signalFile = path.join(tmpDir, 'sig');

  // Bind a real TCP proxy on a fixed port: initially rejects connections (ECONNREFUSED-style destroy),
  // then forwards to fake OnlyFans once the probe signals it reached the error screen.
  const of = await startFakeOnlyFans({ key: cert.key, cert: cert.cert });
  let allowUpstream = false;
  const gate = net.createServer((client) => {
    if (!allowUpstream) {
      client.destroy();
      return;
    }
    const upstream = net.connect(of.port, '127.0.0.1');
    client.pipe(upstream);
    upstream.pipe(client);
    const shut = () => { try { client.destroy(); } catch {} try { upstream.destroy(); } catch {} };
    client.on('error', shut);
    upstream.on('error', shut);
  });
  const gatePort = await new Promise((resolve) => gate.listen(0, '127.0.0.1', () => resolve(gate.address().port)));

  const probe = path.join(appDir, 'test', 'e2e', 'webview-retry-probe.cjs');
  const child = spawn(
    require('electron'),
    [
      '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--host-resolver-rules=MAP onlyfans.com 127.0.0.1:${gatePort}`,
      probe, `onlyx-connect://open?c=${claim}`,
    ],
    {
      cwd: appDir,
      env: {
        ...process.env,
        ONLYX_API_BASE: api.base,
        ONLYX_TEST_STATE_FILE: stateFile,
        ONLYX_TEST_CERT_SHA256: cert.sha256b64,
        ONLYX_RETRY_REPORT: reportFile,
        ONLYX_RETRY_SIGNAL: signalFile,
        ONLYX_RETRY_CLAIM2: 'e2eSecond_0123456789',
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
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => { exited = { code, signal }; resolve(); });
  });

  t.after(async () => {
    await killAndClean(child, exitPromise, [tmpDir, cert.dir]);
    await Promise.all([new Promise((r) => gate.close(r)), of.close(), api.close()]);
  });

  // Wait for the probe to reach the initial error state, then open the gate and signal it to Retry.
  const readyDeadline = Date.now() + 45_000;
  while (Date.now() < readyDeadline && !fs.existsSync(`${signalFile}.ready`) && !exited) {
    await sleep(100);
  }
  allowUpstream = true;
  fs.writeFileSync(`${signalFile}.up`, '1');

  await Promise.race([exitPromise, sleep(75_000)]);
  assert.ok(fs.existsSync(reportFile), `probe never wrote report; exited=${JSON.stringify(exited)}\n--- logs ---\n${logs.join('').slice(-3000)}`);
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(report.sawInitialError, true, `expected initial error: ${JSON.stringify(report)}`);
  assert.equal(report.retryClicked, true, `Retry button not found/clicked: ${JSON.stringify(report)}`);
  assert.equal(report.recoveredToSuccess, true, `Retry did not recover to success: ${JSON.stringify(report)}`);
  assert.equal(api.record.open, 1, 'Retry must reuse the active pass without calling /connect-app/open again');
  assert.equal(report.helpOpenedBeforeLink2, true, `Help did not open before link 2: ${JSON.stringify(report)}`);
  assert.equal(report.helpResetAfterLink2, true, `Help did not reset when new deep link arrived: ${JSON.stringify(report)}`);
});

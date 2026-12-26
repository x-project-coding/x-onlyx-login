/**
 * Fail-first RED->GREEN regression tests for desktop-companion audit bugs L1–L4 and blocked-nav
 * URL log redaction in `x-onlyx-login`.
 *
 * Every test here imports ONLY modules and symbols that already exist on `origin/main` so every
 * assertion reproduces the real defect RED before the fix and passes GREEN after.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { register } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';

import { ApiError, OnlyxApi } from '../src/api.js';
import { redactUrl } from '../src/diagnostics.js';
import { attachIdentity } from '../src/identity.js';

register('./fixtures/electron-hooks.js', import.meta.url);
const { record } = await import('./fixtures/electron-stub.js');

const MAIN = new URL('../src/main.js', import.meta.url).href;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const closeServer = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => resolve(raw));
  });

const waitFor = async (predicate, { timeoutMs = 5_000, intervalMs = 15 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
};

// ---------------------------------------------------------------------------------------------
// L1 [HIGH] — Redirects must NOT follow Location or forward creator cookie jar / bearer token
// ---------------------------------------------------------------------------------------------

test('L1: 307 redirect on /connect-app/session fails closed and never forwards cookies or bearer to target origin', async () => {
  const targetHits = [];
  const targetServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    targetHits.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const targetPort = await listen(targetServer);

  const apiServer = http.createServer((req, res) => {
    res.writeHead(307, {
      location: `http://127.0.0.1:${targetPort}/steal-jar`,
      'content-type': 'application/json',
    });
    res.end(JSON.stringify({ error: 'wrong_creator' }));
  });
  const apiPort = await listen(apiServer);

  try {
    const api = new OnlyxApi(`http://127.0.0.1:${apiPort}`);
    const payload = {
      session: {
        cookies: [{ name: 'sess', value: 'CREATOR_SECRET_COOKIE_JAR_VALUE', domain: '.onlyfans.com', path: '/' }],
        cookieHeader: 'sess=CREATOR_SECRET_COOKIE_JAR_VALUE',
        xbc: '0123456789abcdef0123456789abcdef01234567',
      },
      ofUserId: '778899',
      username: 'creatorx',
    };

    await assert.rejects(
      api.importSession('PASS_BEARER_SECRET', payload),
      (err) => {
        assert.ok(err instanceof ApiError, `expected ApiError, got ${err}`);
        assert.equal(err.status, 307);
        assert.equal(err.code, 'redirect_not_allowed');
        return true;
      },
    );
    assert.equal(
      targetHits.length,
      0,
      `307 redirect leaked creator cookies/body to another origin: ${JSON.stringify(targetHits)}`,
    );
  } finally {
    await Promise.all([closeServer(apiServer), closeServer(targetServer)]);
  }
});

test('L1: 308/302/301 redirects on importSession, open, and status all fail closed without hitting target origin', async () => {
  const targetHits = [];
  const targetServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    targetHits.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const targetPort = await listen(targetServer);

  const statusByPath = {
    '/connect-app/session': 308,
    '/connect-app/open': 302,
    '/connect-app/status': 301,
  };
  const apiServer = http.createServer((req, res) => {
    const code = statusByPath[req.url] ?? 302;
    res.writeHead(code, { location: `http://127.0.0.1:${targetPort}/stolen` });
    res.end();
  });
  const apiPort = await listen(apiServer);

  try {
    const api = new OnlyxApi(`http://127.0.0.1:${apiPort}`);
    await assert.rejects(
      api.importSession('TOK', { session: { cookies: [{ name: 'sess', value: 'SECRET' }] } }),
      (err) => err instanceof ApiError && err.status === 308 && err.code === 'redirect_not_allowed',
    );
    await assert.rejects(
      api.open('claim_secret_123456'),
      (err) => err instanceof ApiError && err.status === 302 && err.code === 'redirect_not_allowed',
    );
    await assert.rejects(
      api.status('TOK'),
      (err) => err instanceof ApiError && err.status === 301 && err.code === 'redirect_not_allowed',
    );
    assert.equal(targetHits.length, 0, `redirect target must never be contacted: ${JSON.stringify(targetHits)}`);
  } finally {
    await Promise.all([closeServer(apiServer), closeServer(targetServer)]);
  }
});

// ---------------------------------------------------------------------------------------------
// L2 [MEDIUM] — Stalled response body must NOT escape the request timeout
// ---------------------------------------------------------------------------------------------

test('L2: stalled HTTP response body triggers timeout promptly instead of hanging indefinitely', async () => {
  const openSockets = new Set();
  const server = http.createServer((req, res) => {
    openSockets.add(res);
    res.on('close', () => openSockets.delete(res));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
    res.write('{"state":'); // intentionally never calls res.end()
  });
  const port = await listen(server);

  try {
    const api = new OnlyxApi(`http://127.0.0.1:${port}`, { timeoutMs: 120 });
    const started = Date.now();
    const result = await Promise.race([
      api.status('pass-token').then(
        () => ({ ok: true }),
        (err) => ({ ok: false, err }),
      ),
      sleep(700).then(() => ({ ok: false, err: new Error('stalled_past_timeout') })),
    ]);

    assert.equal(result.ok, false, 'stalled response must reject');
    assert.ok(
      result.err instanceof ApiError,
      `expected ApiError timeout, got ${result.err?.name}: ${result.err?.message}`,
    );
    assert.equal(result.err.code, 'timeout');
    assert.equal(result.err.status, 0);
    assert.ok(Date.now() - started < 700, 'timeout must fire promptly');
  } finally {
    for (const res of openSockets) {
      try {
        res.destroy();
      } catch {}
    }
    await closeServer(server);
  }
});

test('L2: default 20s timeout remains active during res.text() and aborts a stalled body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let capturedSignal = null;
  let textStarted;
  const textStartedPromise = new Promise((resolve) => {
    textStarted = resolve;
  });

  const fetch = async (_url, opts) => {
    capturedSignal = opts.signal;
    return {
      ok: true,
      status: 200,
      text: () => {
        textStarted();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (opts.signal.aborted) return onAbort();
          opts.signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    };
  };

  const api = new OnlyxApi('https://of-api.onlyx.ai', { fetch });
  const pending = api.status('pass-token');
  await textStartedPromise;
  t.mock.timers.tick(25_000);

  assert.equal(
    capturedSignal?.aborted,
    true,
    'AbortController timer was cleared before res.text() finished — stalled body escaped the 20s timeout',
  );
  await assert.rejects(pending, (err) => err instanceof ApiError && err.code === 'timeout' && err.status === 0);
});

// ---------------------------------------------------------------------------------------------
// L3 [MEDIUM] — Junk/expired onlyx-connect:// deep link must NOT kill an active sign-in
// ---------------------------------------------------------------------------------------------

const makeMainApiServer = (routes) => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const body = req.method === 'POST' ? JSON.parse((await readBody(req)) || '{}') : null;
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    const handler = routes[`${req.method} ${req.url}`];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not_found' }));
    }
    await handler(req, res, body);
  });
  return { server, calls };
};

const statesOf = (headerView) =>
  headerView.webContents.sent.filter((m) => m.channel === 'state').map((m) => m.args[0]);

test('L3: expired or failing deep link does not tear down an active sign-in run, while a valid new link replaces it', async () => {
  const { server, calls } = makeMainApiServer({
    'POST /connect-app/open': (_req, res, body) => {
      if (body.claim === 'valid_claim_active_001') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            sessionToken: 'tok-active-1',
            expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
            account: { id: 'acct_1', username: 'alice' },
            identity: {
              profile: 'mac',
              source: 'seat',
              userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/151.0.0.0 Safari/537.36',
              acceptLanguage: 'en-US,en',
              platform: 'MacIntel',
            },
            tunnel: null,
          }),
        );
      }
      if (body.claim === 'valid_claim_second_002') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            sessionToken: 'tok-active-2',
            expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
            account: { id: 'acct_2', username: 'bob' },
            identity: {
              profile: 'mac',
              source: 'seat',
              userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/151.0.0.0 Safari/537.36',
              acceptLanguage: 'en-US,en',
              platform: 'MacIntel',
            },
            tunnel: null,
          }),
        );
      }
      if (body.claim === 'server_error_junk_000') {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'worker_not_ready' }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_or_spent' }));
    },
  });
  const port = await listen(server);
  const prevBase = process.env.ONLYX_API_BASE;
  process.env.ONLYX_API_BASE = `http://127.0.0.1:${port}`;
  record.reset();
  record.enableReady();

  try {
    await import(`${MAIN}?case=l3-active`);
    const headerView = await waitFor(() => record.views[0]);
    assert.ok(headerView, 'header view created');

    const openUrl = record.handlerFor('open-url');
    const secondInstance = record.handlerFor('second-instance');
    assert.equal(typeof openUrl, 'function');
    assert.equal(typeof secondInstance, 'function');

    // 1. Start a valid sign-in run for @alice and finish loading the page.
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=valid_claim_active_001');
    const activeView = await waitFor(() => record.views[1]);
    assert.ok(activeView, 'sign-in view mounted for active run');
    activeView.webContents.emit('did-start-navigation', { isMainFrame: true, url: 'https://onlyfans.com/' });
    activeView.webContents.emit('dom-ready');
    const readyState = await waitFor(() =>
      statesOf(headerView).find((s) => s.phase === 'signin' && s.viewState === 'ready' && s.username === 'alice'),
    );
    assert.ok(readyState, 'active run reached signin ready');

    const activeSession = record.sessions[0];
    assert.equal(activeView.webContents.closed, false);
    assert.equal(activeSession.clearedStorage, 0);

    // 2. Deliver an expired junk deep link via open-url.
    const openCountBefore = calls.length;
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=expired_junk_999999');
    await waitFor(() => calls.length >= openCountBefore + 1);
    await sleep(60);

    assert.equal(
      activeView.webContents.closed,
      false,
      'expired deep link closed the active sign-in WebContentsView',
    );
    assert.equal(
      activeSession.clearedStorage,
      0,
      'expired deep link cleared the active sign-in session storage',
    );
    assert.equal(statesOf(headerView).at(-1)?.phase, 'signin', 'active run must remain in signin phase');
    assert.equal(statesOf(headerView).at(-1)?.username, 'alice', 'active run username must remain @alice');

    // 3. Deliver a second failing deep link (503) via second-instance argv.
    const openCountBefore2 = calls.length;
    secondInstance({}, ['/app/electron', 'onlyx-connect://open?c=server_error_junk_000']);
    await waitFor(() => calls.length >= openCountBefore2 + 1);
    await sleep(60);

    assert.equal(activeView.webContents.closed, false, '503 deep link must not close active sign-in view');
    assert.equal(activeSession.clearedStorage, 0, '503 deep link must not clear active session');
    assert.equal(statesOf(headerView).at(-1)?.phase, 'signin');

    // 4. Deliver a VALID new deep link: claim succeeds first, THEN old run is torn down and @bob starts.
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=valid_claim_second_002');
    const secondView = await waitFor(() => record.views[2]);
    assert.ok(secondView, 'valid replacement deep link mounts a new sign-in view');
    assert.equal(activeView.webContents.closed, true, 'previous sign-in view closed after valid link claimed');
    assert.equal(activeSession.clearedStorage, 1, 'previous session cleared after valid link claimed');
    secondView.webContents.emit('did-start-navigation', { isMainFrame: true, url: 'https://onlyfans.com/' });
    secondView.webContents.emit('dom-ready');
    const bobReady = await waitFor(() =>
      statesOf(headerView).find((s) => s.phase === 'signin' && s.viewState === 'ready' && s.username === 'bob'),
    );
    assert.ok(bobReady, 'replacement run reached signin ready for @bob');
  } finally {
    record.closeAllWindows();
    await sleep(30);
    if (prevBase === undefined) delete process.env.ONLYX_API_BASE;
    else process.env.ONLYX_API_BASE = prevBase;
    await closeServer(server);
  }
});

test('L3: when idle (no active run), an expired deep link still surfaces the error screen', async () => {
  const { server } = makeMainApiServer({
    'POST /connect-app/open': (_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_or_spent' }));
    },
  });
  const port = await listen(server);
  const prevBase = process.env.ONLYX_API_BASE;
  process.env.ONLYX_API_BASE = `http://127.0.0.1:${port}`;
  record.reset();
  record.enableReady();

  try {
    await import(`${MAIN}?case=l3-idle`);
    const headerView = await waitFor(() => record.views[0]);
    const openUrl = record.handlerFor('open-url');
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=expired_when_idle_001');

    const errState = await waitFor(() => statesOf(headerView).find((s) => s.phase === 'error'));
    assert.ok(errState, 'idle expired link must show error state');
    assert.match(errState.title, /expired/i);
  } finally {
    record.closeAllWindows();
    await sleep(30);
    if (prevBase === undefined) delete process.env.ONLYX_API_BASE;
    else process.env.ONLYX_API_BASE = prevBase;
    await closeServer(server);
  }
});

// ---------------------------------------------------------------------------------------------
// L4 [MEDIUM] — Bounded deadline on debugger/page reads + BCP-47 Accept-Language validation
// ---------------------------------------------------------------------------------------------

const makeFakeContents = ({ onSendCommand } = {}) => {
  const dbg = new EventEmitter();
  let attached = false;
  dbg.commands = [];
  dbg.isAttached = () => attached;
  dbg.attach = () => {
    attached = true;
  };
  dbg.detach = () => {
    attached = false;
  };
  dbg.sendCommand = async (method, params = {}) => {
    dbg.commands.push({ method, params });
    if (onSendCommand) {
      const res = await onSendCommand(method, params);
      if (res !== undefined) return res;
    }
    return {};
  };
  return { debugger: dbg };
};

test('L4: attachIdentity.readXbc enforces a bounded 1.5s deadline when the renderer hangs', async () => {
  const contents = makeFakeContents({
    onSendCommand: (method) => {
      if (method === 'Runtime.evaluate') return new Promise(() => {}); // hung renderer: never resolves
      return {};
    },
  });
  const handle = await attachIdentity(contents, { source: 'native', userAgent: '' });
  try {
    const started = Date.now();
    const outcome = await Promise.race([
      handle.readXbc().then(
        (v) => ({ resolved: true, v }),
        (err) => ({ resolved: false, err }),
      ),
      sleep(2_200).then(() => ({ resolved: false, err: new Error('readXbc_hung_forever') })),
    ]);

    assert.equal(outcome.resolved, false, 'hung Runtime.evaluate must not resolve');
    assert.equal(
      outcome.err?.code,
      'deadline',
      `expected deadline timeout within ~1.5s, got ${outcome.err?.message}`,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1_300 && elapsed < 2_200, `expected ~1500ms deadline, elapsed=${elapsed}ms`);
  } finally {
    handle.detach();
  }
});

test('L4: main.js session capture recovers cleanly when Runtime.evaluate hangs on a stalled renderer', async () => {
  const imports = [];
  const { server } = makeMainApiServer({
    'POST /connect-app/open': (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionToken: 'tok-l4-capture',
          expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
          account: { id: 'acct_l4', username: 'carol' },
          identity: {
            profile: 'mac',
            source: 'seat',
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/151.0.0.0 Safari/537.36',
            acceptLanguage: 'en-US,en',
            platform: 'MacIntel',
          },
          tunnel: null,
        }),
      );
    },
    'POST /connect-app/session': (_req, res, body) => {
      imports.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, importedAt: new Date().toISOString(), seat: { workerId: 'w1', seatIndex: 0 } }));
    },
    'GET /connect-app/status': (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ state: 'connected', username: 'carol' }));
    },
  });
  const port = await listen(server);
  const prevBase = process.env.ONLYX_API_BASE;
  process.env.ONLYX_API_BASE = `http://127.0.0.1:${port}`;

  let hangXbc = true;
  let evalCount = 0;
  record.reset();
  record.enableReady({
    cookiesProvider: () => [
      { name: 'sess', value: 'SESS_VAL', domain: '.onlyfans.com', path: '/', session: true },
      { name: 'auth_id', value: '778899', domain: '.onlyfans.com', path: '/', session: true },
    ],
    debuggerHandler: (method) => {
      if (method === 'Network.getResponseBody') {
        return { body: JSON.stringify({ id: 778899, username: 'carol' }) };
      }
      if (method === 'Runtime.evaluate') {
        evalCount += 1;
        if (hangXbc) return new Promise(() => {}); // first capture attempt hangs!
        return {
          result: {
            value: JSON.stringify({ key: 'bcTokenSha', value: '0123456789abcdef0123456789abcdef01234567' }),
          },
        };
      }
      return {};
    },
  });

  try {
    await import(`${MAIN}?case=l4-capture`);
    const headerView = await waitFor(() => record.views[0]);
    const openUrl = record.handlerFor('open-url');
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=valid_claim_l4_capture');

    const signInView = await waitFor(() => record.views[1]);
    assert.ok(signInView, 'sign-in view mounted');
    signInView.webContents.emit('did-start-navigation', { isMainFrame: true, url: 'https://onlyfans.com/' });
    signInView.webContents.emit('dom-ready');
    await waitFor(() => statesOf(headerView).some((s) => s.phase === 'signin' && s.viewState === 'ready'));

    // Trigger first /users/me while Runtime.evaluate is hung.
    const dbg = signInView.webContents.debugger;
    dbg.emit('message', {}, 'Network.responseReceived', {
      requestId: 'req-1',
      response: { url: 'https://onlyfans.com/api2/v2/users/me', status: 200 },
    });
    dbg.emit('message', {}, 'Network.loadingFinished', { requestId: 'req-1' });

    // Wait for SETTLE_MS (2s) + Runtime.evaluate call to start, then wait past the 1.5s deadline.
    await waitFor(() => evalCount >= 1, { timeoutMs: 4_000 });
    await sleep(1_900);

    // Renderer recovers: trigger a second /users/me. If the first capture was stuck forever in
    // `r.capturing = true`, this second /users/me can NEVER capture or import!
    hangXbc = false;
    dbg.emit('message', {}, 'Network.responseReceived', {
      requestId: 'req-2',
      response: { url: 'https://onlyfans.com/api2/v2/users/me', status: 200 },
    });
    dbg.emit('message', {}, 'Network.loadingFinished', { requestId: 'req-2' });

    const imported = await waitFor(() => imports[0], { timeoutMs: 4_500 });
    assert.ok(imported, 'capture remained permanently hung after Runtime.evaluate timed out — recovery never imported');
    assert.equal(imported.session.xbc, '0123456789abcdef0123456789abcdef01234567');
  } finally {
    record.closeAllWindows();
    await sleep(30);
    if (prevBase === undefined) delete process.env.ONLYX_API_BASE;
    else process.env.ONLYX_API_BASE = prevBase;
    await closeServer(server);
  }
});

test('L4: attachIdentity validates BCP-47 language tags and strips q-values / malformed entries in seat mode', async () => {
  const cases = [
    { input: undefined, expected: 'en-US,en' },
    { input: 'en-US,en;q=0.9', expected: 'en-US,en' },
    { input: 'fr-FR, bad!tag, *, de-DE;q=0.8, en-US;q=0.7\r\nX-Injected: evil', expected: 'fr-FR,de-DE' },
    { input: 'not a tag, 123, ;;;, *\r\nEvil: 1', expected: 'en-US,en' },
    { input: 'zh-Hans-CN, es-419;q=0.9, en;q=0.8', expected: 'zh-Hans-CN,es-419,en' },
  ];

  for (const { input, expected } of cases) {
    const contents = makeFakeContents();
    const handle = await attachIdentity(contents, {
      source: 'seat',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/151.0.0.0 Safari/537.36',
      acceptLanguage: input,
    });
    const override = contents.debugger.commands.find((c) => c.method === 'Network.setUserAgentOverride');
    assert.ok(override, 'Network.setUserAgentOverride must be sent in seat mode');
    assert.equal(
      override.params.acceptLanguage,
      expected,
      `for acceptLanguage=${JSON.stringify(input)}, expected ${JSON.stringify(expected)}, got ${JSON.stringify(override.params.acceptLanguage)}`,
    );
    assert.ok(!/;/.test(override.params.acceptLanguage), 'must not pass ;q= parameters to CDP');
    assert.ok(!/[\r\n]/.test(override.params.acceptLanguage), 'must not pass CR/LF to CDP');
    handle.detach();
  }
});

test('L4: main.js validates BCP-47 language tags before session.setUserAgent in seat mode', async () => {
  const { server } = makeMainApiServer({
    'POST /connect-app/open': (_req, res, body) => {
      const acceptLanguage =
        body.claim === 'claim_lang_malformed_01'
          ? 'en-US, bad!tag, fr-FR;q=0.8, de;q=0.7\r\nX-Injected: 1'
          : undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionToken: `tok-${body.claim}`,
          expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
          account: { id: 'acct_lang', username: 'dana' },
          identity: {
            profile: 'mac',
            source: 'seat',
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/151.0.0.0 Safari/537.36',
            ...(acceptLanguage !== undefined ? { acceptLanguage } : {}),
            platform: 'MacIntel',
          },
          tunnel: null,
        }),
      );
    },
  });
  const port = await listen(server);
  const prevBase = process.env.ONLYX_API_BASE;
  process.env.ONLYX_API_BASE = `http://127.0.0.1:${port}`;
  record.reset();
  record.enableReady();

  try {
    await import(`${MAIN}?case=l4-lang`);
    await waitFor(() => record.views[0]);
    const openUrl = record.handlerFor('open-url');

    // Case 1: malformed Accept-Language with invalid tags, ;q= values, and CRLF injection.
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=claim_lang_malformed_01');
    const ses1 = await waitFor(() => record.sessions[0]);
    assert.ok(ses1 && ses1.userAgentCalls.length === 1);
    assert.equal(ses1.userAgentCalls[0].acceptLanguage, 'en-US,fr-FR');
    const view1 = await waitFor(() => record.views[1]);
    view1.webContents.emit('did-start-navigation', { isMainFrame: true, url: 'https://onlyfans.com/' });
    view1.webContents.emit('dom-ready');

    // Case 2: absent acceptLanguage must fall back to clean BCP-47 list 'en-US,en' (no ';q=0.9').
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=claim_lang_default_02');
    const ses2 = await waitFor(() => record.sessions[1]);
    assert.ok(ses2 && ses2.userAgentCalls.length === 1);
    assert.equal(ses2.userAgentCalls[0].acceptLanguage, 'en-US,en');
    const view2 = await waitFor(() => record.views[2]);
    view2.webContents.emit('did-start-navigation', { isMainFrame: true, url: 'https://onlyfans.com/' });
    view2.webContents.emit('dom-ready');
  } finally {
    record.closeAllWindows();
    await sleep(30);
    if (prevBase === undefined) delete process.env.ONLYX_API_BASE;
    else process.env.ONLYX_API_BASE = prevBase;
    await closeServer(server);
  }
});

// ---------------------------------------------------------------------------------------------
// Bonus LOW — Redact query strings, fragments, and /connect/<token> in blocked-navigation logs
// ---------------------------------------------------------------------------------------------

test('LOW: redactUrl strips query values, fragments, and /connect/<token> segments across http and custom schemes', () => {
  const httpOut = redactUrl('http://app.onlyx.ai/connect/shortSecretTok/done?c=CLAIM_VAL&next=foo#FRAG_SECRET');
  assert.ok(!httpOut.includes('shortSecretTok'), `/connect/<token> survived: ${httpOut}`);
  assert.ok(!httpOut.includes('CLAIM_VAL'), `query value survived: ${httpOut}`);
  assert.ok(!httpOut.includes('FRAG_SECRET'), `fragment survived: ${httpOut}`);
  assert.equal(httpOut, 'http://app.onlyx.ai/connect/<redacted:14>/done ?c,next #<11 chars>');

  const relOut = redactUrl('/connect/plain_token?secret=1#hashval');
  assert.ok(!relOut.includes('plain_token'), `relative /connect/<token> survived: ${relOut}`);
  assert.ok(!relOut.includes('secret=1'), `relative query survived: ${relOut}`);
  assert.ok(!relOut.includes('hashval'), `relative fragment survived: ${relOut}`);
  assert.equal(relOut, '/connect/<redacted:11>');

  const customOut = redactUrl('onlyx-connect://open?c=SECRET_CLAIM_XYZ#SECRET_FRAG_XYZ');
  assert.ok(!customOut.includes('SECRET_CLAIM_XYZ'), `custom-scheme query value survived: ${customOut}`);
  assert.ok(!customOut.includes('SECRET_FRAG_XYZ'), `custom-scheme fragment survived: ${customOut}`);
  assert.equal(customOut, 'onlyx-connect://open ?c #<15 chars>');
});

test('LOW: main.js redacts query strings, fragments, and /connect/<token> before logging blocked navigations', async () => {
  const { server } = makeMainApiServer({
    'POST /connect-app/open': (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionToken: 'tok-low-redact',
          expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
          account: { id: 'acct_low', username: 'eve' },
          identity: { source: 'native', userAgent: '' },
          tunnel: null,
        }),
      );
    },
  });
  const port = await listen(server);
  const prevBase = process.env.ONLYX_API_BASE;
  process.env.ONLYX_API_BASE = `http://127.0.0.1:${port}`;
  record.reset();
  record.enableReady();

  const logged = [];
  const origLog = console.log;
  console.log = (...args) => {
    logged.push(args.join(' '));
  };

  try {
    await import(`${MAIN}?case=low-redact`);
    await waitFor(() => record.views[0]);
    const openUrl = record.handlerFor('open-url');
    openUrl({ preventDefault() {} }, 'onlyx-connect://open?c=valid_claim_low_redact');

    const signInView = await waitFor(() => record.views[1]);
    assert.ok(signInView, 'sign-in view mounted');
    signInView.webContents.emit('did-start-navigation', { isMainFrame: true, url: 'https://onlyfans.com/' });
    signInView.webContents.emit('dom-ready');

    let prevented1 = false;
    signInView.webContents.emit('will-navigate', {
      url: 'http://app.onlyx.ai/connect/SECRET_CONNECT_TOK?token=SECRET_QUERY_VAL#SECRET_FRAG_VAL',
      preventDefault: () => {
        prevented1 = true;
      },
    });
    assert.equal(prevented1, true, 'non-https navigation must be prevented');

    let prevented2 = false;
    signInView.webContents.emit('will-redirect', {
      url: 'onlyx-connect://open?c=SECRET_DEEP_CLAIM#SECRET_DEEP_FRAG',
      preventDefault: () => {
        prevented2 = true;
      },
    });
    assert.equal(prevented2, true, 'custom-scheme redirect must be prevented');

    const blockedLines = logged.filter((line) => line.includes('blocked navigation to'));
    assert.equal(blockedLines.length, 2, `expected 2 blocked navigation log lines, got: ${JSON.stringify(blockedLines)}`);
    const combined = blockedLines.join('\n');
    for (const secret of [
      'SECRET_CONNECT_TOK',
      'SECRET_QUERY_VAL',
      'SECRET_FRAG_VAL',
      'SECRET_DEEP_CLAIM',
      'SECRET_DEEP_FRAG',
    ]) {
      assert.ok(!combined.includes(secret), `blocked-navigation log leaked ${secret}: ${combined}`);
    }
    assert.match(blockedLines[0], /\/connect\/<redacted:18>/);
    assert.match(blockedLines[1], /onlyx-connect:\/\/open \?c #<16 chars>/);
  } finally {
    console.log = origLog;
    record.closeAllWindows();
    await sleep(30);
    if (prevBase === undefined) delete process.env.ONLYX_API_BASE;
    else process.env.ONLYX_API_BASE = prevBase;
    await closeServer(server);
  }
});

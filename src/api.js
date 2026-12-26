/**
 * The three calls the app makes, and the one thing it holds: the pass's session token.
 *
 *   open(claim)                spend the link; get the identity to present, the token, and the
 *                              server's routing decision: a tunnel to ride, or `tunnel: null` for
 *                              a sign-in over this machine's own network
 *   importSession(payload)     hand over the signed-in jar
 *   status()                   what the seat made of it
 *
 * Every failure is an `ApiError` carrying the server's `error` code, so the UI maps codes to words
 * for the creator in one place (messages.js) and the transport stays free of prose.
 */

import { APP_CAPS } from './native-identity.js';

export class ApiError extends Error {
  constructor(status, code, detail = null) {
    super(`api ${status} ${code}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

const TIMEOUT_MS = 20_000;

export class OnlyxApi {
  #base;
  #fetch;
  #meta;
  #timeoutMs;

  constructor(
    base,
    { fetch = globalThis.fetch, appVersion = null, platform = null, caps = APP_CAPS, timeoutMs = TIMEOUT_MS } = {},
  ) {
    this.#base = base.replace(/\/+$/, '');
    this.#fetch = fetch;
    this.#timeoutMs = timeoutMs;
    // WHAT THIS BUILD CAN DO, sent with the claim. The server decides which identity a sign-in
    // wears, but it can only offer the honest one to a build that can construct it — an older app
    // told to stop overriding its User-Agent would present `Electron/44.1.1` and a brand list with
    // no `Google Chrome` in it. Declaring the capability is how the server tells the two apart; an
    // app that sends nothing keeps the seat's identity, which is exactly what v1.1.0 does.
    this.#meta = { appVersion, platform, caps };
  }

  get base() {
    return this.#base;
  }

  async #call(method, path, { token = null, body = undefined } = {}) {
    const headers = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let res;
    let text;
    try {
      res = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: 'manual',
      });
      // Fail closed on any redirect so a 307/308 can never forward the bearer token or creator
      // cookie jar to another origin.
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        void res.body?.cancel?.().catch(() => {});
        throw new ApiError(res.status || 0, 'redirect_not_allowed', { status: res.status });
      }
      // Keep the timeout active until the full response body has landed so a stalled body cannot
      // hang the call indefinitely.
      text = await res.text();
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const timedOut =
        controller.signal.aborted ||
        err?.name === 'AbortError' ||
        err?.cause?.name === 'AbortError';
      throw new ApiError(0, timedOut ? 'timeout' : 'unreachable', String(err?.message ?? err));
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) throw new ApiError(res.status, json?.error ?? `http_${res.status}`, json);
    return json;
  }

  /** Spend a claim. Returns the opened pass: token, expiry, account, identity, tunnel (or null). */
  open(claim) {
    return this.#call('POST', '/connect-app/open', { body: { claim, ...this.#meta } });
  }

  importSession(token, payload) {
    return this.#call('POST', '/connect-app/session', { token, body: payload });
  }

  status(token) {
    return this.#call('GET', '/connect-app/status', { token });
  }
}

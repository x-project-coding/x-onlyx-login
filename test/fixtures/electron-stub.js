/**
 * A stand-in for the `electron` module, so `src/main.js` can be imported by a plain Node test.
 *
 * By default `whenReady` returns a promise that never settles, so `test/lifecycle.test.js` can
 * assert what `src/main.js` wires up at load time without running ready-time window setup.
 *
 * Tests that also want to drive `src/main.js` flows (deep-link handling, seat-mode session setup,
 * blocked-navigation guards, hung-renderer capture) call `record.enableReady()` before importing
 * `src/main.js` with a unique query string.
 */

import { EventEmitter } from 'node:events';

/** Every `app.on(...)` main.js made, newest last, by event name. */
const handlers = new Map();
const calls = { quit: 0, setAsDefaultProtocolClient: [], ipc: new Map() };

let readyEnabled = false;
let readyNow = false;
const windows = [];
const views = [];
const sessions = [];
let nextDebuggerHandler = null;
let nextCookiesProvider = () => [];

class StubDebugger extends EventEmitter {
  constructor() {
    super();
    this.attached = false;
    this.commands = [];
    this.customHandler = nextDebuggerHandler;
  }

  isAttached() {
    return this.attached;
  }

  attach() {
    this.attached = true;
  }

  detach() {
    this.attached = false;
  }

  async sendCommand(method, params = {}) {
    this.commands.push({ method, params });
    if (this.customHandler) {
      const handled = await this.customHandler(method, params, this);
      if (handled !== undefined) return handled;
    }
    return {};
  }
}

class StubWebContents extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.closed = false;
    this.url = '';
    this.sent = [];
    this.loadedUrls = [];
    this.windowOpenHandler = null;
    this.debugger = new StubDebugger();
  }

  send(channel, ...args) {
    this.sent.push({ channel, args });
  }

  setWindowOpenHandler(fn) {
    this.windowOpenHandler = fn;
  }

  async loadFile(file) {
    this.url = `file://${file}`;
  }

  async loadURL(url, opts) {
    this.loadedUrls.push({ url, opts });
    this.url = url;
  }

  isDestroyed() {
    return this.destroyed;
  }

  getURL() {
    return this.url;
  }

  close() {
    this.closed = true;
    this.destroyed = true;
  }

  focus() {}

  setWebRTCIPHandlingPolicy() {}
}

class StubSession extends EventEmitter {
  constructor(partition) {
    super();
    this.partition = partition;
    this.userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.65 Electron/44.1.1 Safari/537.36';
    this.userAgentCalls = [];
    this.proxyCalls = [];
    this.clearedStorage = 0;
    this.clearedCache = 0;
    const cookiesFn = nextCookiesProvider;
    this.cookies = {
      get: async () => cookiesFn(),
    };
  }

  async setProxy(cfg) {
    this.proxyCalls.push(cfg);
  }

  getUserAgent() {
    return this.userAgent;
  }

  setUserAgent(ua, acceptLanguage) {
    if (typeof ua !== 'string') throw new TypeError('userAgent must be a string');
    this.userAgent = ua;
    this.userAgentCalls.push({ ua, acceptLanguage });
  }

  setPermissionRequestHandler() {}

  setPermissionCheckHandler() {}

  setCertificateVerifyProc() {}

  async clearStorageData() {
    this.clearedStorage += 1;
  }

  async clearCache() {
    this.clearedCache += 1;
  }
}

export const record = {
  handlers,
  calls,
  windows,
  views,
  sessions,
  /** The last handler registered for an event, or null — `null` is itself an assertable answer. */
  handlerFor: (event) => handlers.get(event)?.at(-1) ?? null,
  enableReady: ({ debuggerHandler = null, cookiesProvider = () => [] } = {}) => {
    readyEnabled = true;
    readyNow = true;
    nextDebuggerHandler = debuggerHandler;
    nextCookiesProvider = cookiesProvider;
  },
  setDebuggerHandler: (fn) => {
    nextDebuggerHandler = fn;
  },
  setCookiesProvider: (fn) => {
    nextCookiesProvider = fn;
  },
  closeAllWindows: () => {
    for (const w of [...windows]) {
      w.close();
    }
  },
  reset: () => {
    handlers.clear();
    calls.quit = 0;
    calls.setAsDefaultProtocolClient = [];
    calls.ipc.clear();
    windows.length = 0;
    views.length = 0;
    sessions.length = 0;
    readyEnabled = false;
    readyNow = false;
    nextDebuggerHandler = null;
    nextCookiesProvider = () => [];
    app.isPackaged = false;
    app.singleInstanceLock = true;
  },
};

export const app = {
  isPackaged: false,
  /** What `requestSingleInstanceLock()` answers: false is the "another copy is running" path. */
  singleInstanceLock: true,
  getVersion: () => '0.0.0-test',
  getPath: () => '/tmp',
  isReady: () => readyNow,
  requestSingleInstanceLock: () => app.singleInstanceLock,
  setAsDefaultProtocolClient: (...args) => {
    calls.setAsDefaultProtocolClient.push(args);
    return true;
  },
  quit: () => {
    calls.quit += 1;
  },
  exit: () => {
    calls.quit += 1;
  },
  on: (event, fn) => {
    if (!handlers.has(event)) handlers.set(event, []);
    handlers.get(event).push(fn);
    return app;
  },
  once: (event, fn) => app.on(event, fn),
  // NEVER SETTLES by default: lifecycle.test.js only checks load-time wiring.
  whenReady: () => (readyEnabled ? Promise.resolve() : new Promise(() => {})),
  dock: { hide: () => {}, show: () => {} },
};

export const ipcMain = {
  on: (channel, fn) => {
    calls.ipc.set(channel, fn);
  },
  handle: (channel, fn) => {
    calls.ipc.set(channel, fn);
  },
};

export class BrowserWindow extends EventEmitter {
  static getAllWindows = () => [...windows];

  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.destroyed = false;
    this.minimized = false;
    this.bounds = { width: opts.width ?? 1180, height: opts.height ?? 860 };
    const children = [];
    this.contentView = {
      children,
      addChildView: (child, index) => {
        const existing = children.indexOf(child);
        if (existing !== -1) children.splice(existing, 1);
        if (typeof index === 'number') children.splice(index, 0, child);
        else children.push(child);
      },
      removeChildView: (child) => {
        const existing = children.indexOf(child);
        if (existing !== -1) children.splice(existing, 1);
      },
    };
    windows.push(this);
  }

  getContentBounds() {
    return { ...this.bounds };
  }

  isMinimized() {
    return this.minimized;
  }

  restore() {
    this.minimized = false;
  }

  show() {}

  focus() {}

  isDestroyed() {
    return this.destroyed;
  }

  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    const idx = windows.indexOf(this);
    if (idx !== -1) windows.splice(idx, 1);
    this.emit('closed');
  }

  destroy() {
    this.close();
  }
}

export class WebContentsView {
  constructor(opts = {}) {
    this.opts = opts;
    this.bounds = null;
    this.visible = true;
    this.backgroundColor = null;
    this.webContents = new StubWebContents();
    views.push(this);
  }

  setBounds(bounds) {
    this.bounds = bounds;
  }

  setVisible(visible) {
    this.visible = visible;
  }

  setBackgroundColor(color) {
    this.backgroundColor = color;
  }
}

export const session = {
  fromPartition: (partition) => {
    const ses = new StubSession(partition);
    sessions.push(ses);
    return ses;
  },
  defaultSession: {},
};
export const Menu = { buildFromTemplate: (t) => t, setApplicationMenu: () => {} };
export const shell = { openExternal: async () => {} };
export const clipboard = { writeText: () => {} };
export const systemPreferences = {};
export const webContents = { getAllWebContents: () => views.map((v) => v.webContents) };

export default { app, ipcMain, BrowserWindow, WebContentsView, session, Menu, shell, clipboard, systemPreferences, webContents };

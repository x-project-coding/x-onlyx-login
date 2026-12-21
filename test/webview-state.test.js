/**
 * Unit tests for src/webview-state.js — the pure layout, failure-classification, copy and
 * safe-diagnostics logic that prevents the macOS solid-black WebView (XSO-83).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  computeLayout,
  DEFAULT_HEADER_HEIGHT,
  ERR_ABORTED,
  formatSupportDiagnostics,
  messageForWebViewError,
  shouldTreatLoadFailure,
} from '../src/webview-state.js';

test('during signin loading, header covers the full window on top while view keeps non-zero target bounds', () => {
  const plan = computeLayout({
    contentBounds: { width: 1180, height: 860 },
    phase: 'signin',
    viewState: 'loading',
    hasView: true,
    helpOpen: false,
  });
  assert.deepEqual(plan.header, { x: 0, y: 0, width: 1180, height: 860 });
  assert.deepEqual(plan.view, { x: 0, y: DEFAULT_HEADER_HEIGHT, width: 1180, height: 860 - DEFAULT_HEADER_HEIGHT });
  assert.equal(plan.headerOnTop, true);
  // Visible behind the header while loading so macOS Chromium allocates & composites its surface.
  assert.equal(plan.viewVisible, true);
});

test('when signin view is ready, header shrinks to top bar and view sits on top below it', () => {
  const plan = computeLayout({
    contentBounds: { width: 1180, height: 860 },
    phase: 'signin',
    viewState: 'ready',
    hasView: true,
    helpOpen: false,
  });
  assert.deepEqual(plan.header, { x: 0, y: 0, width: 1180, height: DEFAULT_HEADER_HEIGHT });
  assert.deepEqual(plan.view, { x: 0, y: DEFAULT_HEADER_HEIGHT, width: 1180, height: 860 - DEFAULT_HEADER_HEIGHT });
  assert.equal(plan.headerOnTop, false);
  assert.equal(plan.viewVisible, true);
});

test('when signin view hits an error or Help is open, header expands on top and hides the view', () => {
  for (const [label, opts] of [
    ['error', { viewState: 'error', helpOpen: false }],
    ['help during ready', { viewState: 'ready', helpOpen: true }],
    ['help during loading', { viewState: 'loading', helpOpen: true }],
  ]) {
    const plan = computeLayout({
      contentBounds: { width: 1180, height: 860 },
      phase: 'signin',
      hasView: true,
      ...opts,
    });
    assert.deepEqual(plan.header, { x: 0, y: 0, width: 1180, height: 860 }, `${label}: header full window`);
    assert.ok(plan.view.width > 0 && plan.view.height > 0, `${label}: view never collapses to 0x0`);
    assert.equal(plan.headerOnTop, true, `${label}: header on top`);
    assert.equal(plan.viewVisible, false, `${label}: view hidden behind overlay`);
  }
});

test('outside signin or with no view, header fills the window and view is absent or hidden', () => {
  const idle = computeLayout({ contentBounds: { width: 900, height: 700 }, phase: 'idle', hasView: false });
  assert.deepEqual(idle.header, { x: 0, y: 0, width: 900, height: 700 });
  assert.equal(idle.view, null);
  assert.equal(idle.headerOnTop, true);
  assert.equal(idle.viewVisible, false);

  const captured = computeLayout({ contentBounds: { width: 900, height: 700 }, phase: 'captured', hasView: true });
  assert.deepEqual(captured.header, { x: 0, y: 0, width: 900, height: 700 });
  assert.equal(captured.headerOnTop, true);
  assert.equal(captured.viewVisible, false);
});

test('computeLayout guards against tiny or zero window bounds', () => {
  const plan = computeLayout({ contentBounds: { width: 0, height: 0 }, phase: 'signin', viewState: 'loading', hasView: true });
  assert.ok(plan.header.width >= 1 && plan.header.height >= 1);
  assert.ok(plan.view.width >= 1 && plan.view.height >= 1);
});

test('shouldTreatLoadFailure ignores subframes, ERR_ABORTED (-3), and about:blank', () => {
  assert.equal(shouldTreatLoadFailure({ errorCode: -102, isMainFrame: false, validatedURL: 'https://onlyfans.com/' }), false);
  assert.equal(shouldTreatLoadFailure({ errorCode: ERR_ABORTED, isMainFrame: true, validatedURL: 'https://onlyfans.com/' }), false);
  assert.equal(shouldTreatLoadFailure({ errorCode: -102, isMainFrame: true, validatedURL: 'about:blank' }), false);
  assert.equal(shouldTreatLoadFailure({ errorCode: -102, isMainFrame: true, validatedURL: 'https://onlyfans.com/' }), true);
  assert.equal(shouldTreatLoadFailure({ errorCode: -105, isMainFrame: true, validatedURL: 'https://onlyfans.com/' }), true);
});

test('messageForWebViewError returns plain-language copy for every failure mode', () => {
  const timeout = messageForWebViewError({ kind: 'timeout' });
  assert.equal(timeout.code, 'webview_timeout');
  assert.match(timeout.title, /too long/i);

  const cert = messageForWebViewError({ kind: 'certificate_error' });
  assert.equal(cert.code, 'webview_cert_error');
  assert.match(cert.title, /certificate/i);

  const crash = messageForWebViewError({ kind: 'render_process_gone', reason: 'crashed' });
  assert.equal(crash.code, 'webview_crashed:crashed');
  assert.match(crash.detail, /do not need a new link/i);

  const unresp = messageForWebViewError({ kind: 'unresponsive' });
  assert.equal(unresp.code, 'webview_unresponsive');

  const net = messageForWebViewError({ kind: 'load_failed', errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED' });
  assert.equal(net.code, 'webview_load_failed:-102');
  assert.match(net.detail, /ERR_CONNECTION_REFUSED/);
});

test('formatSupportDiagnostics redacts URL query values and token-shaped runs and never leaks secrets', () => {
  const secretToken = 'sess_0123456789abcdef0123456789abcdef';
  const text = formatSupportDiagnostics({
    appVersion: '1.3.4',
    platform: 'darwin-arm64',
    electronVersion: '44.1.1',
    chromeVersion: '152.0.0.0',
    kind: 'load_failed',
    errorCode: -102,
    errorDescription: `ERR_CONNECTION_REFUSED token=${secretToken}`,
    url: `https://onlyfans.com/auth?claim=${secretToken}#frag_secret_123456`,
    tunnel: false,
    at: '2026-12-21T16:00:00.000Z',
  });
  assert.match(text, /Onlyx Login Diagnostics/);
  assert.match(text, /App: 1\.3\.4 \(darwin-arm64\)/);
  assert.match(text, /Network: direct/);
  assert.match(text, /ErrorCode: -102/);
  assert.ok(!text.includes(secretToken), 'token-shaped secret must never appear in diagnostics');
  assert.ok(!text.includes('frag_secret_123456'), 'URL fragment must never appear in diagnostics');
  assert.match(text, /https:\/\/onlyfans\.com\/auth \?claim #<18 chars>/);
});

test('formatSupportDiagnostics redacts token-shaped path segments in URLs', () => {
  const pathToken = 'oauth_cb_9876543210abcdef9876543210abcdef';
  const text = formatSupportDiagnostics({
    kind: 'load_failed',
    url: `https://onlyfans.com/callback/${pathToken}/done`,
    at: '2026-12-21T16:00:00.000Z',
  });
  assert.ok(!text.includes(pathToken), 'token-shaped path segment must be redacted');
  assert.match(text, /https:\/\/onlyfans\.com\/callback\/<redacted:\d+>\/done/);
});

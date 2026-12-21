/**
 * Pure layout, error-classification and safe-diagnostics helpers for the sign-in WebContentsView.
 *
 * Kept free of Electron so every invariant is unit-testable directly (test/webview-state.test.js).
 *
 * WHY THIS EXISTS (XSO-83):
 *   1. On macOS (darwin-arm64, Electron 44), adding a WebContentsView at 0x0 bounds and warming it
 *      with about:blank before resizing can leave the view without a composited surface — exposing
 *      the solid-black BrowserWindow canvas underneath. Keeping non-zero target bounds from attach
 *      and layering the header view on top while OnlyFans loads eliminates the 0x0-to-visible race.
 *   2. Showing the bare WebContentsView before OnlyFans has loaded — with no did-fail-load,
 *      certificate-error, unresponsive, or timeout handling — left creators staring at an infinite
 *      solid black void whenever OnlyFans failed to load or stalled.
 */

import { redactText, redactUrl } from './diagnostics.js';

export const DEFAULT_HEADER_HEIGHT = 56;
/** How long an initial OnlyFans load may take before offering the actionable retry fallback. */
export const DEFAULT_LOAD_TIMEOUT_MS = 25_000;
/** Grace period after `unresponsive` before surfacing the fallback (cleared on `responsive`). */
export const DEFAULT_UNRESPONSIVE_MS = 10_000;

/** Chromium's ERR_ABORTED: emitted on normal redirects and superseded navigations, not a failure. */
export const ERR_ABORTED = -3;

/**
 * Compute bounds and stacking for the header and sign-in WebContentsViews.
 *
 * Invariants:
 *   - Whenever `hasView` is true, `view` ALWAYS gets non-zero target dimensions (`width >= 1`,
 *     `height >= 1`) so macOS Chromium always has a real surface size during warm-up and initial
 *     navigation.
 *   - While OnlyFans is loading (`viewState === 'loading'`), failing (`viewState === 'error'`), or
 *     Help is open (`helpOpen === true`), `header` covers the full window ON TOP of `view` so the
 *     creator sees the loading indicator, error/retry screen, or Help panel — never a blank void.
 *   - Only when `phase === 'signin' && viewState === 'ready' && !helpOpen` does `header` shrink to
 *     the top bar and reveal `view` underneath it.
 */
export const computeLayout = ({
  contentBounds,
  phase,
  viewState = 'ready',
  hasView = false,
  helpOpen = false,
  headerHeight = DEFAULT_HEADER_HEIGHT,
}) => {
  const width = Math.max(1, Math.floor(Number(contentBounds?.width) || 0));
  const height = Math.max(1, Math.floor(Number(contentBounds?.height) || 0));
  const barHeight = Math.min(height, Math.max(1, Math.floor(headerHeight)));
  const viewHeight = Math.max(1, height - barHeight);
  const viewBounds = { x: 0, y: barHeight, width, height: viewHeight };

  const showSignInView = Boolean(hasView && phase === 'signin' && viewState === 'ready' && !helpOpen);
  if (showSignInView) {
    return {
      header: { x: 0, y: 0, width, height: barHeight },
      view: viewBounds,
      headerOnTop: false,
      viewVisible: true,
    };
  }

  return {
    header: { x: 0, y: 0, width, height },
    view: hasView ? viewBounds : null,
    headerOnTop: true,
    // Keep the view visible behind the full-window header while it is actively loading so macOS
    // does not suppress its compositor frames (Electron HideDelegatedFrameHostMac). Hide it when
    // outside signin or in an error/help state.
    viewVisible: Boolean(hasView && phase === 'signin' && viewState === 'loading' && !helpOpen),
  };
};

/**
 * Should a `did-fail-load` / `did-fail-provisional-load` event surface the error/retry screen?
 *
 * Subframe failures (ads, analytics, third-party iframes), ERR_ABORTED (-3, fired on redirects and
 * superseded loads), and the internal `about:blank` warm-up must never interrupt the sign-in.
 */
export const shouldTreatLoadFailure = ({ errorCode, isMainFrame, validatedURL }) => {
  if (!isMainFrame) return false;
  if (errorCode === ERR_ABORTED) return false;
  if (validatedURL === 'about:blank') return false;
  return true;
};

/** Plain-language copy for every sign-in WebView failure mode. Never leaks internal details. */
export const messageForWebViewError = ({ kind, errorCode = null, errorDescription = '', reason = '' } = {}) => {
  switch (kind) {
    case 'timeout':
      return {
        code: 'webview_timeout',
        title: 'OnlyFans is taking too long to load',
        detail: 'Check your internet connection, VPN, or firewall, then click Retry. If it keeps happening, copy the details below and share them with your manager.',
      };
    case 'certificate_error':
      return {
        code: 'webview_cert_error',
        title: 'Could not verify OnlyFans security certificate',
        detail: 'Your network, VPN, or system clock may be interfering with the secure connection to OnlyFans. Check your date & time or network, then click Retry.',
      };
    case 'render_process_gone':
      return {
        code: `webview_crashed:${reason || 'unknown'}`,
        title: 'The sign-in page stopped unexpectedly',
        detail: 'Click Retry to reload OnlyFans in this window — you do not need a new link.',
      };
    case 'unresponsive':
      return {
        code: 'webview_unresponsive',
        title: 'The sign-in page stopped responding',
        detail: 'Click Retry to reload OnlyFans in this window.',
      };
    case 'load_failed':
    default: {
      const desc = typeof errorDescription === 'string' && errorDescription.trim() ? errorDescription.trim() : null;
      const code = errorCode !== null && errorCode !== undefined ? `webview_load_failed:${errorCode}` : 'webview_load_failed';
      return {
        code,
        title: 'Could not load OnlyFans',
        detail: desc
          ? `OnlyFans could not be reached (${redactText(desc, { max: 80 })}). Check your internet connection or VPN and click Retry.`
          : 'Check your internet connection or VPN and click Retry. If it keeps happening, copy the details below for your manager.',
      };
    }
  }
};

/**
 * Safe, redacted support diagnostics for the "Copy details" button on the fallback screen.
 * NEVER accepts or emits tokens, claims, cookies, credentials, or query-string values.
 */
export const formatSupportDiagnostics = ({
  appVersion = 'unknown',
  platform = 'unknown',
  electronVersion = 'unknown',
  chromeVersion = 'unknown',
  kind = 'unknown',
  errorCode = null,
  errorDescription = '',
  reason = '',
  url = '',
  tunnel = false,
  at = new Date().toISOString(),
} = {}) => {
  const lines = [
    `Onlyx Login Diagnostics`,
    `Time: ${at}`,
    `App: ${appVersion} (${platform})`,
    `Runtime: Electron ${electronVersion} / Chrome ${chromeVersion}`,
    `Network: ${tunnel ? 'tunnel' : 'direct'}`,
    `Failure: ${kind}`,
  ];
  if (errorCode !== null && errorCode !== undefined) lines.push(`ErrorCode: ${errorCode}`);
  if (errorDescription) lines.push(`Error: ${redactText(String(errorDescription), { max: 160 })}`);
  if (reason) lines.push(`Reason: ${redactText(String(reason), { max: 80 })}`);
  if (url) lines.push(`URL: ${redactUrl(String(url))}`);
  return lines.join('\n');
};

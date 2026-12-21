// Drives the real app (src/main.js) to verify:
//   1. Retry recovery inside the same pass after an unreachable load (including rapid double-Retry).
//   2. Opening Help and receiving a new deep link resets helpOpen so the new run is visible.
// A test fixture, never shipped.
const { app, webContents } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const reportFile = process.env.ONLYX_RETRY_REPORT;
const stateFile = process.env.ONLYX_TEST_STATE_FILE;
const signalFile = process.env.ONLYX_RETRY_SIGNAL;
const claim2 = process.env.ONLYX_RETRY_CLAIM2 || '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readStates = () => {
  if (!stateFile || !fs.existsSync(stateFile)) return [];
  return fs.readFileSync(stateFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

const result = {
  sawInitialError: false,
  retryClicked: false,
  recoveredToSuccess: false,
  helpOpenedBeforeLink2: false,
  helpResetAfterLink2: false,
  note: '',
};

const write = () => {
  try {
    fs.writeFileSync(reportFile, JSON.stringify(result, null, 2));
  } catch {}
};

const mainLoaded = import(pathToFileURL(path.join(__dirname, '..', '..', 'src', 'main.js')).href);

app.whenReady().then(async () => {
  await mainLoaded;

  let header = null;
  const findDeadline = Date.now() + 15_000;
  while (Date.now() < findDeadline && !header) {
    header = webContents
      .getAllWebContents()
      .find((wc) => !wc.isDestroyed() && /ui[\\/]index\.html$/.test(new URL(wc.getURL() || 'about:blank').pathname));
    if (!header) await sleep(100);
  }
  if (!header) {
    result.note = 'header view never loaded';
    write();
    return app.exit(1);
  }

  // 1. Wait for the initial unreachable OnlyFans load to hit signin error fallback.
  const errDeadline = Date.now() + 30_000;
  while (Date.now() < errDeadline) {
    if (readStates().some((s) => s.phase === 'signin' && s.viewState === 'error')) {
      result.sawInitialError = true;
      break;
    }
    await sleep(100);
  }
  if (!result.sawInitialError) {
    result.note = 'initial load never reached signin error state';
    write();
    return app.exit(1);
  }

  // Signal the outer test to bring up the fake OnlyFans on the previously-closed port.
  if (signalFile) fs.writeFileSync(`${signalFile}.ready`, '1');
  const upDeadline = Date.now() + 20_000;
  while (Date.now() < upDeadline && signalFile && !fs.existsSync(`${signalFile}.up`)) {
    await sleep(100);
  }

  // Wait for the Retry button to be rendered, then click it TWICE rapidly (tests B1 double-Retry).
  const clicked = await header.executeJavaScript(`(() => {
    const btn = Array.from(document.querySelectorAll('#full-actions button')).find((b) => /^retry$/i.test(b.textContent.trim()));
    if (!btn) return false;
    btn.click();
    btn.click();
    return true;
  })()`);
  result.retryClicked = Boolean(clicked);

  // Wait for the retried load inside the SAME pass to complete sign-in and reach success.
  const okDeadline = Date.now() + 60_000;
  while (Date.now() < okDeadline) {
    if (readStates().some((s) => s.phase === 'success')) {
      result.recoveredToSuccess = true;
      break;
    }
    await sleep(150);
  }

  // 2. Open Help, then deliver a second deep link via open-url and verify Help resets cleanly.
  if (claim2) {
    header.send('help');
    await sleep(250);
    const helpTitle = await header.executeJavaScript(`document.getElementById('full-title')?.textContent ?? ''`);
    result.helpOpenedBeforeLink2 = /^help$/i.test(helpTitle.trim());

    app.emit('open-url', { preventDefault() {} }, `onlyx-connect://open?c=${claim2}`);
    const resetDeadline = Date.now() + 15_000;
    while (Date.now() < resetDeadline) {
      const title = await header.executeJavaScript(`document.getElementById('full-title')?.textContent ?? ''`);
      const mode = await header.executeJavaScript(`document.body.dataset.mode ?? ''`);
      if (!/^help$/i.test(title.trim()) || mode === 'bar') {
        result.helpResetAfterLink2 = true;
        break;
      }
      await sleep(100);
    }
  }

  write();
  app.exit(0);
});

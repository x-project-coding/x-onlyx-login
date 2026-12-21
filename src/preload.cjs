// The header page's only bridge to the app. It sees state and can ask for a handful of actions; it
// has no access to Node, the sign-in view, or anything the creator types.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('onlyx', {
  onState: (listener) => {
    const handler = (_event, state) => listener(state);
    ipcRenderer.on('state', handler);
    return () => ipcRenderer.removeListener('state', handler);
  },
  close: () => ipcRenderer.send('action', 'close'),
  help: () => ipcRenderer.send('action', 'help'),
  /** Retry loading OnlyFans in the current sign-in run without needing a new link. */
  retryWebView: () => ipcRenderer.send('action', 'retry-webview'),
  /** Copy safe, redacted support diagnostics to the clipboard (never tokens or secrets). */
  copyDiagnostics: () => ipcRenderer.invoke('copy-diagnostics'),
  /** Notify main when the Help overlay opens or closes so it can expand/shrink the header view. */
  setHelpOpen: (open) => ipcRenderer.send('action', open ? 'help-open' : 'help-close'),
  /** The update-ready screen's Restart button. Main refuses it while a run is in progress. */
  installUpdate: () => ipcRenderer.send('action', 'install-update'),
  /** The app menu's Help item, which the page cannot see. */
  onHelp: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('help', handler);
    return () => ipcRenderer.removeListener('help', handler);
  },
});

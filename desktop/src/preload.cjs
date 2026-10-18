/**
 * The bridge between the page of the window (the Rumi desktop in solo mode)
 * and Moss Desktop. It runs in the sandbox, in its own world.
 *
 * - The desktop page (the top frame) gets `window.rumiHost`. Moss runs in a
 *   frame on its own origin: it never gets this bridge.
 * - In each frame, a folder that you drop opens in Moss. Only a real drop of
 *   the system counts: a page cannot make one, and a page cannot give the
 *   path of a file. The app checks each message again.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const PHASES = new Set(['start', 'move', 'end']);

/** A listener for one channel of the app. It gives back a function that removes it. */
function listen(channel, fn) {
  if (typeof fn !== 'function') return () => {};
  const listener = (_event, value) => fn(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

if (window.top === window) {
  contextBridge.exposeInMainWorld('rumiHost', {
    name: 'Moss',
    /** Move the window: a phase of a drag of the top bar of Moss. */
    drag(phase, screenX, screenY) {
      if (!PHASES.has(phase) || !Number.isFinite(screenX) || !Number.isFinite(screenY)) return;
      ipcRenderer.send('moss:drag', phase, screenX, screenY);
    },
    /** Zoom the window, as a double-click on a title bar does. */
    zoom() {
      ipcRenderer.send('moss:zoom');
    },
    /** Start again with a new session (and start the kernel again when it stopped). */
    reopen() {
      ipcRenderer.send('moss:reopen');
    },
    /** The page is ready to show: the start screen of the app goes away. */
    ready() {
      ipcRenderer.send('moss:ready');
    },
    /** What the app opens in Moss: the repo of a folder that you opened. */
    onOpen(fn) {
      return listen('moss:open', fn);
    },
    /** Your input in the window, from the system, for the idle lock. */
    onActivity(fn) {
      return listen('moss:activity', fn);
    },
  });
}

/** True for a drag of files from the system. */
const hasFiles = (e) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

window.addEventListener(
  'dragover',
  (e) => {
    if (!e.isTrusted || !hasFiles(e)) return;
    // The drop of files is for the app: the page shows the copy cursor and gets the drop.
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  },
  true,
);

window.addEventListener(
  'drop',
  (e) => {
    if (!e.isTrusted || !hasFiles(e)) return;
    const paths = Array.from(e.dataTransfer?.files ?? [])
      .map((file) => webUtils.getPathForFile(file))
      .filter((p) => typeof p === 'string' && p.startsWith('/'));
    if (paths.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.send('moss:drop', paths.slice(0, 4));
  },
  true,
);

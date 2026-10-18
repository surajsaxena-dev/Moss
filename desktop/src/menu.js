/**
 * The menus of Moss: Moss, File, Edit, View, Window and Help.
 *
 * The page gets each key first. A key that Moss uses (for example ⌘O in Gusto)
 * stays with Moss. A key that Moss does not use goes to the menu.
 */
import { basename } from 'node:path';

/**
 * The text of a folder in Open Recent: its name, and its place in your home as "~/…".
 * @param {string} folder
 * @param {string} home
 */
export function recentLabel(folder, home) {
  const place = home && folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
  return `${basename(folder) || folder} — ${place}`;
}

/**
 * The menu template. It has no Electron parts: the app builds the menu from it.
 * @param {{
 *   name: string,
 *   home: string,
 *   recent: readonly string[],
 *   dev: boolean,
 *   mac: boolean,
 *   actions: {
 *     openFolder: () => void,
 *     openRecent: (folder: string) => void,
 *     clearRecent: () => void,
 *     showLogs: () => void,
 *     showHome: () => void,
 *   },
 * }} options
 */
export function menuTemplate(options) {
  const { name, actions } = options;
  const recent = options.recent.map((folder) => ({
    label: recentLabel(folder, options.home),
    click: () => actions.openRecent(folder),
  }));
  /** @type {any[]} */
  const template = [];
  if (options.mac)
    template.push({
      label: name,
      submenu: [
        { role: 'about', label: `About ${name}` },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: `Hide ${name}` },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: `Quit ${name}` },
      ],
    });
  template.push(
    {
      label: 'File',
      submenu: [
        { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: actions.openFolder },
        {
          label: 'Open Recent',
          submenu: [
            ...recent,
            ...(recent.length ? [{ type: 'separator' }] : []),
            { label: 'Clear Menu', enabled: recent.length > 0, click: actions.clearRecent },
          ],
        },
        { type: 'separator' },
        options.mac ? { role: 'close', label: 'Close Window' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Actual Size' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(options.dev ? [{ type: 'separator' }, { role: 'toggleDevTools' }] : []),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Show the Logs in Finder', click: actions.showLogs },
        { label: `Show the Data Folder of ${name}`, click: actions.showHome },
      ],
    },
  );
  return template;
}

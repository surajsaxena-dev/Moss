/**
 * The page of Moss: an app of Rumi on its own origin.
 *
 * 1. Read the messages of the desktop: the params of the window ("context",
 *    "params") and its theme ("theme").
 * 2. Let the top bar of Moss move the window (data-window-drag).
 * 3. Ask the desktop for a ticket, and connect to the kernel with the event
 *    topics of Moss.
 */
import { enableWindowDrag, kernel, onFrameMessage } from '@rumi/app-sdk';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'virtual:rumi-design.css';
import './styles/base.css';
import '@xterm/xterm/css/xterm.css';
import './styles/shell.css';
import './styles/moss.css';
import './styles/moss-looks.css';
import './styles/moss-parts.css';
import './styles/moss-zeal.css';
import './styles/moss-debug.css';
import './styles/moss-tests.css';
import './styles/moss-gusto.css';
import './styles/moss-gauge.css';
import './styles/moss-threadwork.css';
import './styles/moss-threadwork-home.css';
import './styles/moss-threadwork-code.css';
import './styles/moss-threadwork-science.css';
import './styles/moss-threadwork-notebook.css';
import './styles/moss-threadwork-rooms.css';
import './styles/moss-start.css';
import './styles/moss-light.css';
import './styles/moss-switcher.css';
import './styles/moss-layout.css';
import './styles/moss-dock.css';
import './styles/moss-blueprint.css';
import './styles/moss-files.css';
import './styles/moss-git.css';
import './styles/moss-pulse-room.css';
import './styles/moss-languages.css';
import './styles/moss-lsp.css';
import './styles/moss-ai.css';
import './styles/moss-glint.css';
import './styles/moss-mark.css';
import { App } from './App.tsx';
// The stores that load when the link goes online. They listen before the start:
// the IDEs load later (App.tsx), after the first "online".
import './kernel/access.ts';
import './kernel/world.ts';
import './terminal/store.ts';
import { setParams } from './nav.ts';
import { isTheme, useThemeStore } from './theme.ts';

/**
 * The event topics of Moss: repos, files and git (read), jobs (the scan of a
 * repo), terminals, kernels and VS Code (run), and language servers (code).
 * Each one is in a capability group of rumi.app.json.
 */
const TOPICS = ['repo.*', 'fs.*', 'git.*', 'job.*', 'term.*', 'jupyter.*', 'vscode.*', 'lsp.*'];

onFrameMessage((m) => {
  if (m.type === 'context') {
    if (isTheme(m.theme)) useThemeStore.getState().setTheme(m.theme);
    setParams(m.params);
  } else if (m.type === 'params') setParams(m.params);
  else if (m.type === 'theme' && isTheme(m.theme)) useThemeStore.getState().setTheme(m.theme);
});

enableWindowDrag();
kernel.start({ topics: TOPICS, version: import.meta.env.MOSS_VERSION });

const root = document.getElementById('root');
if (!root) throw new Error('The page has no #root element.');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

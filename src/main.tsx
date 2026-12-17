/**
 * The page of Moss. It runs in Moss.app (Tauri), or in a browser with the dev
 * server (a fragment "#enigma=<token>" in the address).
 *
 * 1. Follow the theme of the system: dark gives "midnight", light gives
 *    "pastel", and a change shows at once.
 * 2. Let the top bar of Moss move the window (data-window-drag).
 * 3. Connect to Enigma with the event topics of Moss. At the first "online",
 *    ask where Moss was (app.ready) and open it (launch.ts).
 * 4. Tell Enigma when the project or the room in front changes, so Moss
 *    opens there next time (remember.ts).
 */
import { enableWindowDrag, kernel } from '@engine';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'virtual:moss-design.css';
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
import './styles/moss-launch.css';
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
import './styles/moss-pins.css';
import './styles/moss-blueprint.css';
import './styles/moss-files.css';
import './styles/moss-git.css';
import './styles/moss-pulse-room.css';
import './styles/moss-languages.css';
import './styles/moss-store.css';
import './styles/moss-ext.css';
import './styles/moss-lsp.css';
import './styles/moss-ai.css';
import './styles/moss-ai-v4.css';
import './styles/moss-glint.css';
import './styles/moss-mark.css';
import './styles/moss-fx.css';
import './styles/moss-bar.css';
import { App } from './App.tsx';
// The stores that load when the link goes online. They listen before the start:
// the IDEs load later (App.tsx), after the first "online".
import './kernel/access.ts';
import './kernel/world.ts';
import './terminal/store.ts';
import { watchLaunch } from './launch.ts';
import { registerMossApps } from './moss/appmap.ts';
import { useThemeStore } from './theme.ts';

/**
 * The event topics of Moss: projects (repo.*), files, git, jobs (the scan of a
 * project), terminals, kernels, VS Code, language servers and extensions, and what Enigma
 * asks of the page itself (app.*, for example app.open).
 */
const TOPICS = [
  'repo.*',
  'fs.*',
  'git.*',
  'job.*',
  'term.*',
  'jupyter.*',
  'vscode.*',
  'lsp.*',
  'ext.*',
  'app.*',
  // Test runs and debug runs: Enigma sends these only to the page that started
  // or attached the run, and only if the page subscribed to the topic.
  'dev.*',
  'debug.*',
];

// The theme follows the system, and a change of the system shows at once.
const dark = window.matchMedia('(prefers-color-scheme: dark)');
const followSystem = () => useThemeStore.getState().setTheme(dark.matches ? 'midnight' : 'pastel');
followSystem();
dark.addEventListener('change', followSystem);

registerMossApps();
watchLaunch();
enableWindowDrag();
kernel.start({ topics: TOPICS });
// Where Moss is goes to Enigma. The stores of the IDEs load after the first screen.
void import('./remember.ts').then((m) => m.startRemember());

const root = document.getElementById('root');
if (!root) throw new Error('The page has no #root element.');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

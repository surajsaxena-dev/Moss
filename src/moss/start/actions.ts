/**
 * What the start screen does, with the calls of Rumi (the group "projects"):
 *
 * - Open a folder: `repo.open` shows the folder chooser of the system, and
 *   Rumi mounts the folder. Then Moss opens the Home of the project.
 * - Get a project from an address: `gitx.clone` with a progressId. Rumi asks
 *   in its own dialog; the steps of git come on the bus (`clone.progress`).
 *   `clone.stop` stops it. Then Moss opens the Home of the project.
 * - New project: `repo.create` with the starter files. Rumi asks in its own
 *   dialog. Then Moss opens the project in the IDE of its start.
 * - Choose a folder for a clone or a new project: `dialog.folder`.
 * - Remove from the list: `repo.unmount`. Rumi asks first; the folder stays.
 *
 * Each answer of Rumi becomes plain words on the start screen (model.ts):
 * waiting for the dialog, you said no, an older Rumi, an error.
 */
import { kernel } from '@engine';
import { openRoom, type Room } from '../moss.ts';
import { useCode } from '../store.ts';
import {
  type Answer,
  addLine,
  answerOf,
  CHOSE_NONE,
  countsOf,
  type EngineRepo,
  folderFromUrl,
  isCloneName,
  isFolderName,
  isRemoteUrl,
  looksLikeAddress,
  looksLikePath,
  newProgressId,
  outputLines,
  type StartAction,
  stepOf,
} from './model.ts';
import { startDef, starterFiles } from './starts.ts';
import { busy, REST, type StartMode, useStart } from './store.ts';
import { forgetUsed, markUsed, useUsed } from './used.ts';

/** The time for a call that waits for a dialog of Rumi or of the system. */
const DIALOG_MS = 11 * 60_000;
/** A clone: the dialog and git (the kernel stops git after 15 minutes). */
const CLONE_MS = 27 * 60_000;
/** A short pause after the end of a clone, so its last step shows. */
const DONE_PAUSE_MS = 360;

const WAITING = 'Waiting for your answer in the dialog';

function answer(action: StartAction, a: Answer): void {
  useStart.setState({ say: { kind: 'answer', action, answer: a } });
}

/**
 * Show the start screen. `behind`: a project is open behind it, and Esc goes
 * back to it (from the chooser, the Moss menu or the palette).
 */
export function openStart(mode: StartMode = 'first', behind = true): void {
  useStart.setState((s) => ({
    open: true,
    behind,
    mode,
    lit: 0,
    say: busy(s) ? s.say : REST,
  }));
}

/** Moss starts: the start screen shows when the launch context names no project. */
export function startAtLaunch(show: boolean): void {
  if (useStart.getState().open !== null) return;
  useStart.setState({ open: show, behind: false, mode: 'first', lit: 0 });
}

/**
 * At start, "Open the last project": the project that Moss opened last (or,
 * before any, the first project of Rumi), in its Home.
 */
export async function openLastProject(): Promise<void> {
  openRoom('home');
  let repos: EngineRepo[] = [];
  try {
    repos = (await kernel.call<{ repos: EngineRepo[] }>('repo.list', {}, 20_000)).repos;
  } catch {
    // Moss shows the first project of its world, as before.
    return;
  }
  const known = new Set(repos.map((r) => r.id));
  const last = Object.entries(useUsed.getState().used)
    .filter(([id]) => known.has(id))
    .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))[0]?.[0];
  if (last && !useCode.getState().repoId) useCode.setState({ repoId: last, selected: null });
}

/** Go back to the project behind the start screen (Esc). */
export function closeStart(): void {
  const s = useStart.getState();
  if (!s.behind || busy(s)) return;
  useStart.setState({ open: false, mode: 'first', say: REST });
}

/** The start screen gives its place to a project that Moss opens for another reason (a file, a draft). */
export function leaveStart(): void {
  if (busy()) return;
  useStart.setState({ open: false, behind: false, mode: 'first', say: REST });
}

/** Show the first view, or the form of a way in. A running clone stays. */
export function setMode(mode: StartMode): void {
  const s = useStart.getState();
  if (s.mode === mode || busy(s)) return;
  useStart.setState({ mode, say: REST, clone: null, line: '' });
}

/** The start of an address while you type it: "h", "http", "https:/", "git@"… */
const ADDRESS_START =
  /^(h|ht|htt|https?|https?:\/{0,2}|s|ss|ssh|ssh:\/{0,2}|g|gi|git|git:\/{0,2}|fi?|fil|file|file:\/{0,3})$/i;

/**
 * The next line of the ledger: it takes the shape of what you write. An
 * address gets a project from it; a name makes a new project. Moss cannot
 * open a folder that you type: the folder chooser of the system does that.
 * A form that you chose with its key (⌘L, ⌘N) keeps its shape.
 */
export function typeLine(text: string): void {
  const s = useStart.getState();
  if (busy(s)) return;
  const t = text.trim();
  const rest = s.say.kind === 'answer' ? { say: REST } : {};
  if (s.mode === 'clone' || looksLikeAddress(t)) {
    useStart.setState({
      mode: 'clone',
      url: text,
      line: text,
      clone: null,
      ...(s.named ? {} : { name: folderFromUrl(text) }),
      ...rest,
    });
  } else if (s.mode === 'new') {
    useStart.setState({ newName: text, line: text, ...rest });
  } else if (t === '' || looksLikePath(t) || ADDRESS_START.test(t)) {
    useStart.setState({ line: text, ...rest });
  } else {
    useStart.setState({ mode: 'new', newName: text, line: text, clone: null, ...rest });
  }
}

/** Open a project: its Home (or the IDE of a new start). The start screen fades out. */
export function openProject(repoId: string, room: Room = 'home'): void {
  markUsed(repoId);
  useCode.setState({ repoId, selected: null });
  // The start screen goes first: a change of the room while it shows means "open the lit project there".
  useStart.setState((s) => ({
    open: false,
    behind: false,
    mode: 'first',
    lit: 0,
    say: REST,
    clone: null,
    arrive: s.arrive + 1,
  }));
  openRoom(room);
}

/** Open a folder of this computer: the folder chooser of the system, then the mount. */
export async function openFolder(): Promise<void> {
  if (busy()) return;
  useStart.setState({ say: { kind: 'waiting', action: 'open' } });
  try {
    const r = await kernel.call<{ repo?: EngineRepo | null; cancelled?: boolean }>(
      'repo.open',
      {},
      DIALOG_MS,
    );
    if (!r?.repo) {
      answer('open', { kind: 'no', words: CHOSE_NONE, output: null });
      return;
    }
    openProject(r.repo.id, 'home');
  } catch (e) {
    answer('open', answerOf('open', e));
  }
}

/** Choose the folder of a clone or of a new project. */
export async function chooseFolder(): Promise<void> {
  if (busy()) return;
  useStart.setState({ say: { kind: 'waiting', action: 'choose' } });
  try {
    const r = await kernel.call<{ path: string | null }>(
      'dialog.folder',
      { prompt: 'Choose the folder for the project.' },
      DIALOG_MS,
    );
    if (r?.path) useStart.setState({ parent: r.path, say: REST });
    else answer('choose', { kind: 'no', words: CHOSE_NONE, output: null });
  } catch (e) {
    answer('choose', answerOf('choose', e));
  }
}

/** The address of the clone form changed: the name follows it until you change the name. */
export function setAddress(url: string): void {
  useStart.setState((s) => ({
    url,
    ...(s.named ? {} : { name: folderFromUrl(url) }),
    ...(s.say.kind === 'answer' ? { say: REST } : {}),
  }));
}

export function setCloneName(name: string): void {
  useStart.setState((s) => ({
    name,
    named: true,
    ...(s.say.kind === 'answer' ? { say: REST } : {}),
  }));
}

/**
 * Get a project from an address. The progress comes on the bus; the call
 * ends when git ends. A stop (Esc) makes the call fail with E_CANCELLED.
 */
export async function getProject(parent: string | null): Promise<void> {
  const s = useStart.getState();
  const url = s.url.trim();
  const name = s.name.trim();
  if (busy(s) || !parent || !isRemoteUrl(url) || !isCloneName(name)) return;
  const progressId = newProgressId();
  useStart.setState({
    say: { kind: 'waiting', action: 'clone' },
    clone: {
      progressId,
      url,
      parent,
      name,
      said: false,
      phase: 'start',
      percent: null,
      counts: null,
      lines: [],
      stopping: false,
      done: false,
    },
  });
  // The steps of git: a Rumi with no topic for them has no clone for apps either.
  let subscription: string | null = null;
  try {
    const r = await kernel.call<{ subscriptionId: string }>('bus.subscribe', {
      topics: ['clone.progress'],
    });
    subscription = r.subscriptionId;
  } catch (e) {
    useStart.setState({ clone: null });
    answer('clone', answerOf('clone', e));
    return;
  }
  const off = kernel.onEvent((ev) => {
    if (ev.event !== 'clone.progress') return;
    const step = stepOf(ev.data, progressId);
    if (!step) return;
    useStart.setState((st) => {
      const c = st.clone;
      if (!c || c.progressId !== progressId) return st;
      const message = step.phase === 'message';
      const phase = message ? c.phase : step.phase;
      const counts = countsOf(step.line) ?? (phase === c.phase ? c.counts : null);
      return {
        clone: {
          ...c,
          said: true,
          phase,
          percent: message ? c.percent : step.phase === 'done' ? 100 : step.percent,
          counts,
          lines: addLine(c.lines, step),
        },
        say: c.done ? st.say : { kind: 'working', action: 'clone' },
      };
    });
  });
  try {
    const r = await kernel.call<{ repo: EngineRepo }>(
      'gitx.clone',
      { url, parent, name, progressId },
      CLONE_MS,
    );
    useStart.setState((st) => ({
      clone: st.clone ? { ...st.clone, said: true, done: true, phase: 'done', percent: 100 } : null,
    }));
    await new Promise((resolve) => window.setTimeout(resolve, DONE_PAUSE_MS));
    openProject(r.repo.id, 'home');
  } catch (e) {
    const a = answerOf('clone', e);
    useStart.setState((st) => ({
      clone:
        st.clone && (a.kind === 'stopped' || a.kind === 'failed')
          ? {
              ...st.clone,
              done: true,
              stopping: false,
              phase: a.kind === 'stopped' ? 'stopped' : 'failed',
              lines: a.output ? outputLines(a.output) : st.clone.lines,
            }
          : null,
      say: { kind: 'answer', action: 'clone', answer: a },
    }));
  } finally {
    off();
    if (subscription)
      void kernel.call('bus.unsubscribe', { subscriptionId: subscription }).catch(() => {});
  }
}

/** Stop the clone (Esc). Git removes its unfinished folder. */
export async function stopClone(): Promise<void> {
  const c = useStart.getState().clone;
  // Before Rumi said yes, its dialog is open: the answer there decides.
  if (!c?.said || c.done || c.stopping) return;
  useStart.setState({ clone: { ...c, stopping: true } });
  try {
    await kernel.call<{ stopped: boolean }>('clone.stop', { progressId: c.progressId }, 30_000);
  } catch (e) {
    useStart.setState((st) => ({ clone: st.clone ? { ...st.clone, stopping: false } : null }));
    answer('clone', answerOf('clone', e));
  }
}

/** Make a new project from a start, then open it in the IDE of that start. */
export async function makeProject(parent: string | null): Promise<void> {
  const s = useStart.getState();
  const name = s.newName.trim();
  if (busy(s) || !parent || !isFolderName(name)) return;
  const start = startDef(s.startId);
  useStart.setState({ say: { kind: 'waiting', action: 'new' } });
  try {
    const r = await kernel.call<{ repo: EngineRepo }>(
      'repo.create',
      { parent, name, files: starterFiles(start.id, name) },
      DIALOG_MS,
    );
    openProject(r.repo.id, start.ide);
  } catch (e) {
    answer('new', answerOf('new', e));
  }
}

/** Remove a project from the list of Rumi. Rumi asks first; the folder stays on the disk. */
export async function removeProject(repoId: string): Promise<void> {
  if (useStart.getState().removing?.words === WAITING) return;
  useStart.setState({ removing: { repoId, words: WAITING } });
  try {
    const r = await kernel.call<{ removed: boolean }>('repo.unmount', { repoId }, DIALOG_MS);
    if (!r.removed) {
      useStart.setState({ removing: { repoId, words: 'Moss did not have it any more.' } });
      return;
    }
    forgetUsed(repoId);
    if (useCode.getState().repoId === repoId) useCode.setState({ repoId: null, selected: null });
    useStart.setState((st) => ({
      removing: null,
      gone: [...st.gone, repoId],
      // The project behind the start screen is gone: there is no project to go back to.
      behind: st.behind && useCode.getState().repoId !== null,
    }));
  } catch (e) {
    useStart.setState({ removing: { repoId, words: answerOf('remove', e).words } });
  }
}

/** The pointer or the keys left a row: its note about a removal goes. */
export function clearRemoval(repoId: string): void {
  const r = useStart.getState().removing;
  if (r && r.repoId === repoId && r.words !== WAITING) useStart.setState({ removing: null });
}

export { WAITING };

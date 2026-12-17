/**
 * The commands of Pulse in the palette of Moss: send, run the set (its plan
 * shows first), the sheet, a new request, the room and its place on the
 * bottom bar, and "Forget the answers of this repo".
 */
import { KernelCallError, kernel } from '@engine';
import { neededConsent } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import { openFile } from '../docs.ts';
import { isIde } from '../ides.ts';
import { openRoom, pulseOnRailOf, setPulseOnRail, useMoss } from '../moss.ts';
import { filesOf } from '../Palette.tsx';
import { useCode } from '../store.ts';
import { forgetAnswers } from './answers.ts';
import { fromRoot, toCurl } from './curl.ts';
import { dirOf, freeName, isRequestPath, newRequestText } from './format.ts';
import { frontRequest, openSheet, usePulseUi } from './front.ts';
import { runSetFrom, sendFrom } from './Page.tsx';
import { dropShots, prepare } from './run.ts';
import { loadRequests } from './sets.ts';

export interface PulseCommand {
  id: string;
  title: string;
  keys?: string;
  run(): void;
}

/** Make a new request file next to the request in front (or in requests/), and open it. */
export async function newRequest(repoId: string): Promise<void> {
  const front = frontRequest();
  const paths = await filesOf(repoId).catch(() => [] as string[]);
  const firstSet = paths.filter(isRequestPath).map(dirOf)[0];
  const dir = front ? dirOf(front.path) : (firstSet ?? 'requests');
  const path = freeName(dir, new Set(paths));
  try {
    await kernel.call('fs.write', {
      repoId,
      path,
      content: newRequestText('A new request'),
      create: true,
    });
  } catch (error) {
    const e = error as KernelCallError;
    toast(
      error instanceof KernelCallError && neededConsent(e)
        ? 'Allow changes for this repo first: a new request is a new file.'
        : e.message,
      { tone: 'error' },
    );
    return;
  }
  void loadRequests(repoId).catch(() => {});
  const room = useMoss.getState().room;
  if (!isIde(room)) openRoom(useCode.getState().ide);
  await openFile(repoId, path, 1, 3);
}

/** Remove the answers of a repo that Pulse keeps on this computer, and say so. */
export async function forgetRepoAnswers(repoId: string): Promise<void> {
  try {
    const n = await forgetAnswers(repoId);
    dropShots(repoId);
    toast(
      n === 0
        ? 'Pulse keeps no answers of this repo.'
        : `Pulse forgot the answers of ${n === 1 ? 'one request' : `${n} requests`} of this repo.`,
    );
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

/** Copy a request as a curl command, with the values of the place. A secret stays its name. */
export async function copyAsCurl(repoId: string, path: string): Promise<void> {
  const p = await prepare(repoId, path).catch(() => null);
  if (!p?.ok) {
    toast(p?.problem ?? 'Pulse cannot read this request.', { tone: 'error' });
    return;
  }
  const r = p.request;
  const text = toCurl(
    fromRoot(path, {
      method: r.method,
      url: r.url,
      headers: r.headers,
      body: r.body,
      ...(r.parts ? { parts: r.parts } : {}),
    }),
  );
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied as cURL. Each secret stays a name: Pulse never copies its value.');
  } catch {
    toast('Moss cannot use the clipboard now.', { tone: 'error' });
  }
}

/** The commands of Pulse for the palette. */
export function pulseCommands(repoId: string | null, onRail = pulseOnRailOf()): PulseCommand[] {
  const front = () => frontRequest();
  const list: PulseCommand[] = [
    {
      id: 'pulse-send',
      title: 'Pulse: Send',
      keys: '⌘↩',
      run: () => {
        const f = front();
        if (f) sendFrom(f.repoId, f.path);
        else openSheet();
      },
    },
    {
      id: 'pulse-run-set',
      title: 'Pulse: Run the set',
      keys: '⇧⌘↩',
      run: () => {
        const f = front();
        if (f) runSetFrom(f.repoId, f.path);
        else openRoom('pulse');
      },
    },
    { id: 'pulse-sheet', title: 'Pulse: Open the sheet', keys: '⌃⌘R', run: () => openSheet() },
    {
      id: 'pulse-copy-curl',
      title: 'Pulse: Copy as cURL',
      run: () => {
        const f = front();
        if (f) void copyAsCurl(f.repoId, f.path);
        else toast('Open a request first: a .http file, or a request of the room.');
      },
    },
    {
      id: 'pulse-paste-curl',
      title: 'Pulse: Paste a cURL',
      run: () => {
        openRoom('pulse');
        usePulseUi.setState({ curl: true, roomPage: 'sets' });
      },
    },
    { id: 'pulse-room', title: 'Pulse: Open the room', keys: '⌃⌘5', run: () => openRoom('pulse') },
    {
      id: 'pulse-rail',
      title: onRail ? 'Pulse: Hide from the bottom bar' : 'Pulse: Show in the bottom bar',
      run: () => setPulseOnRail(!onRail),
    },
  ];
  if (repoId) {
    list.splice(3, 0, {
      id: 'pulse-new',
      title: 'Pulse: New request',
      run: () => void newRequest(repoId),
    });
    list.push({
      id: 'pulse-forget',
      title: 'Pulse: Forget the answers of this repo',
      run: () => void forgetRepoAnswers(repoId),
    });
  }
  return list;
}

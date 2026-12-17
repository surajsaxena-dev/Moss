/**
 * What the page of a request and its cards do with a change: send it as a
 * try (the file stays as it is), save it to the file (you pressed Save), or
 * put it in "Changes to write" (a change that comes from an answer, a script
 * or Assist waits there until you write it).
 */
import { toast } from '../../../ui/toast.ts';
import { setKeys } from '../collections.ts';
import { dirOf, parseRequest } from '../format.ts';
import { noteRun } from '../front.ts';
import { propose } from '../pending.ts';
import { textOf } from '../repo.ts';
import { prepare, sendRequest } from '../run.ts';
import { applyOps, changeLines, lineOps, type Op, type SentRequest } from './edits.ts';
import { canWrite, readFile, reload, say, writeFile } from './io.ts';
import { isLive, sendChecked } from './send.ts';
import { pageOf } from './state.ts';

/** The text of a request as its page shows it: the file, with the method and the address that you typed. */
export async function shownText(repoId: string, path: string): Promise<string> {
  const text = await textOf(repoId, path);
  return applyOps(text, lineOps(parseRequest(text), pageOf(repoId, path).line));
}

/** Send a request as its page shows it: a method or an address that you typed goes as a try. */
export async function sendShown(repoId: string, path: string): Promise<void> {
  const text = await shownText(repoId, path).catch(() => null);
  if (text !== null && text !== (await textOf(repoId, path))) await sendTry(repoId, path, text);
  else await sendChecked(repoId, path, 'room');
}

/**
 * Send a changed request as a try: the text as it is, or the request that the
 * page shows with some changes. A try that is not a GET never goes to a live place.
 */
export async function sendTry(
  repoId: string,
  path: string,
  ops: readonly Op[] | string,
): Promise<void> {
  const text = typeof ops === 'string' ? ops : applyOps(await shownText(repoId, path), ops);
  const method = parseRequest(text).method?.toUpperCase();
  if (method && method !== 'GET' && (await isLive(repoId, path))) {
    toast(
      'A try that is not a GET does not go to a live place. Save it, then send it from its plan.',
      {
        tone: 'error',
      },
    );
    return;
  }
  noteRun(repoId, path, 'send');
  await sendRequest(repoId, path, { text });
}

/**
 * Save a change to the file of a request: you pressed Save. The write checks
 * the sha of the file, so a file that changed since Pulse read it stops it.
 * The toast can put the text back.
 */
export async function saveEdit(
  repoId: string,
  path: string,
  make: (text: string) => string,
): Promise<boolean> {
  if (!(await canWrite(repoId))) return false;
  const now = await readFile(repoId, path);
  if (!now) {
    toast(`Pulse cannot read ${path}.`, { tone: 'error' });
    return false;
  }
  const next = make(now.text);
  if (next === now.text) return true;
  try {
    const sha = await writeFile(repoId, path, next, now.sha || null);
    await reload(repoId);
    toast(`Saved ${path.split('/').pop()}.`, {
      action: {
        label: 'Undo',
        run: () =>
          void writeFile(repoId, path, now.text, sha)
            .then(() => reload(repoId))
            .catch((error) => toast(say(error), { tone: 'error' })),
      },
    });
    return true;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return false;
  }
}

/** Put a change of a file in "Changes to write", with its lines. Nothing is written yet. */
export async function proposeEdit(
  repoId: string,
  path: string,
  from: string,
  make: (text: string) => string,
): Promise<boolean> {
  const now = (await readFile(repoId, path))?.text ?? '';
  const lines = changeLines(now, make(now));
  if (lines.every(([k]) => k === '=')) {
    toast('The file has this already.');
    return false;
  }
  propose({ repoId, path, from, lines, make });
  return true;
}

/**
 * Keep a value in the file of a place: `name = value`. It goes to the
 * nearest file of the place, or to a new `<place>.values` next to the request.
 */
export function proposeValue(
  repoId: string,
  requestPath: string,
  place: string | null,
  placeFile: string | null,
  name: string,
  value: string,
  from: string,
): Promise<boolean> {
  const file =
    placeFile ?? `${dirOf(requestPath) ? `${dirOf(requestPath)}/` : ''}${place ?? 'local'}.values`;
  return proposeEdit(repoId, file, from, (text) =>
    setKeys(text, { [name]: value.replace(/\r?\n/g, ' ') }),
  );
}

/**
 * The request of now as it goes, with the values of the place (the secrets
 * stay names): the one of the file, or the one of another text.
 */
export async function sentNow(
  repoId: string,
  path: string,
  text?: string,
): Promise<SentRequest | null> {
  const p = await prepare(repoId, path, undefined, text).catch(() => null);
  if (!p?.ok) return null;
  return {
    method: p.request.method,
    url: p.request.url,
    headers: p.request.headers,
    body: p.request.body,
  };
}

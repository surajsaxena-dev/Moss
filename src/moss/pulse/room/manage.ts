/**
 * Make, keep and delete requests in the room of Pulse.
 *
 * - A delete goes to the trash of the repo, and its toast has "Undo".
 * - A request to try goes into a folder of its own ("untracked", next to
 *   the places), so it never runs with a set of the repo.
 * - "Keep in git" moves such a request to the folder above and stages it.
 */
import { toast } from '../../../ui/toast.ts';
import { movePath, removePaths } from '../../files/actions.ts';
import { isInside } from '../../files/model.ts';
import { stagePaths } from '../../git/actions.ts';
import { filesOf } from '../../Palette.tsx';
import { forgetAnswers } from '../answers.ts';
import { baseOf, dirOf, freeName } from '../format.ts';
import { usePulseUi } from '../front.ts';
import { runKey, usePulse } from '../run.ts';
import { type RepoRequests, useRequests } from '../sets.ts';
import { forgetTries } from '../tries.ts';
import { canWrite, reload, say, writeFile } from './io.ts';

const TRIES = 'untracked';

/** True for a request in the folder of the requests to try. */
export const inTryFolder = (path: string) => baseOf(dirOf(path)) === TRIES;

/** The folder of the requests to try: next to the places, so their values work there too. */
export function tryFolder(repo: RepoRequests | undefined): string {
  const top = (dirs: string[]) =>
    dirs.filter((d) => baseOf(d) !== TRIES).sort((a, b) => a.length - b.length)[0];
  const near =
    top(repo?.placeFiles.map(dirOf) ?? []) ?? top(repo?.sets.map((s) => s.dir) ?? []) ?? 'requests';
  return near ? `${near}/${TRIES}` : TRIES;
}

/** A new request to try, open on its page with its address ready for your text. */
export async function newTry(repoId: string): Promise<void> {
  if (!(await canWrite(repoId))) return;
  const repo = useRequests.getState().repos[repoId];
  const dir = tryFolder(repo);
  const path = freeName(dir, new Set(repo?.paths ?? []));
  try {
    await writeFile(
      repoId,
      path,
      '# New request\nGET https://\nAccept: application/json\n',
      'create',
    );
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return;
  }
  // A request of this name that you deleted before left its answers here: they are not of this one.
  await Promise.all([forgetAnswers(repoId, path), forgetTries(repoId, path)]).catch(() => {});
  usePulse.setState((s) => {
    const { [runKey(repoId, path)]: _, ...runs } = s.runs;
    return { runs };
  });
  await reload(repoId);
  usePulseUi.setState({ roomSet: dir, roomOpen: path, roomPage: 'request' });
  requestAnimationFrame(() =>
    document.querySelector<HTMLElement>('.pr-room [data-testid="pulse-address"]')?.click(),
  );
}

/** Keep a request: one to try moves to the folder above; then git tracks it (staged, not committed). */
export async function keepRequest(repoId: string, path: string): Promise<void> {
  let at = path;
  if (inTryFolder(path)) {
    const up = dirOf(dirOf(path));
    if (!(await movePath(repoId, path, up))) return;
    at = `${up ? `${up}/` : ''}${baseOf(path)}`;
    await reload(repoId);
    if (usePulseUi.getState().roomOpen === path) usePulseUi.setState({ roomOpen: at, roomSet: up });
  }
  const r = await stagePaths(repoId, [at]);
  if (r.ok && at === path) toast(`Git tracks ${baseOf(at)} now. It goes with your next commit.`);
}

/** Delete files of Pulse, and leave the page of a request that went. */
export async function deletePaths(repoId: string, paths: readonly string[]): Promise<void> {
  const gone = await removePaths(repoId, paths);
  if (gone.length === 0) return;
  const { roomOpen } = usePulseUi.getState();
  if (roomOpen && gone.some((p) => isInside(roomOpen, p)))
    usePulseUi.setState({ roomOpen: null, roomPage: 'sets' });
  await reload(repoId);
}

/**
 * Delete a set, a version or a collection: `mine` are its files. The folder
 * goes with them when nothing else is in it.
 */
export async function deleteFolder(
  repoId: string,
  dir: string,
  mine: readonly string[],
): Promise<void> {
  const own = new Set(mine);
  const all = (await filesOf(repoId).catch(() => null))?.filter((p) => isInside(p, dir));
  await deletePaths(repoId, dir !== '' && all?.every((p) => own.has(p)) ? [dir] : mine);
}

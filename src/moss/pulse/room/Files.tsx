/**
 * The files of your Mac that a request sends: the row of one file, with its
 * size (or that it is missing), and the button that chooses another one.
 *
 * Paths here are as Enigma names them: from the root of the repo, or "~/…"
 * for a file outside of it. A file that you choose is allowed for the repo;
 * one that only a text names asks you when the request goes.
 */
import { type ReactNode, useEffect, useState } from 'react';
import { toast } from '../../../ui/toast.ts';
import type { CurlRequest } from '../curl.ts';
import { baseOf, bodyFileOf } from '../format.ts';
import { type FileState, filePick, fileStat } from '../net.ts';
import { sizeLabel } from '../timing.ts';
import { Ico } from './icons.tsx';
import { say } from './io.ts';

/** Choose a file of the Mac. Null when you cancel. */
export async function chooseFile(repoId: string): Promise<string | null> {
  try {
    return (await filePick(repoId))?.path ?? null;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return null;
  }
}

/** The state of a file, read again when you come back to Moss (the file can change meanwhile). */
function useFileState(repoId: string, file: string | null): FileState | null {
  const [state, setState] = useState<FileState | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      if (!file) return setState({ state: 'missing' });
      void fileStat(repoId, file)
        .catch((): FileState => ({ state: 'missing' }))
        .then((s) => {
          if (live) setState(s);
        });
    };
    read();
    window.addEventListener('focus', read);
    return () => {
      live = false;
      window.removeEventListener('focus', read);
    };
  }, [repoId, file]);
  return state;
}

/** One file of a request. `file`: null when its path leaves the repo. */
export function FileRow({
  repoId,
  file,
  written,
  label,
  onChoose,
  onRemove,
}: {
  repoId: string;
  file: string | null;
  /** The path as the request names it. */
  written: string;
  /** The part of a form that sends it. */
  label?: ReactNode;
  onChoose: (file: string) => void;
  onRemove?: () => void;
}) {
  const s = useFileState(repoId, file);
  const note =
    s?.state === 'ready'
      ? sizeLabel(s.file.bytes)
      : s?.state === 'ask'
        ? 'Moss asks you when it goes'
        : s?.state === 'missing'
          ? 'not found'
          : '';
  return (
    <div className="pr-file" data-state={s?.state ?? 'reading'} data-testid="pulse-file">
      {label ? <span className="pr-k">{label}</span> : null}
      <Ico name="doc" size={13} />
      <span className="pr-file-n" title={written}>
        <b>{baseOf(written) || 'No file yet'}</b>
        <small>{note}</small>
      </span>
      <button
        type="button"
        className="pr-btn is-sm"
        onClick={() =>
          void chooseFile(repoId).then((f) => {
            if (f) onChoose(f);
          })
        }
        data-testid="pulse-file-choose"
      >
        Choose…
      </button>
      {onRemove ? (
        <button
          type="button"
          className="pr-btn is-ghost is-sm is-icon"
          aria-label={`Remove ${baseOf(written) || 'the file'}`}
          title="Remove"
          onClick={onRemove}
        >
          <Ico name="x" size={10} />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The files of a paste with their short paths: a full path in your home
 * folder would put the name of your user in a file that goes into git.
 */
export async function shortFiles(repoId: string, r: CurlRequest): Promise<CurlRequest> {
  const short = async (file: string) => {
    if (!file.startsWith('/')) return file;
    const s = await fileStat(repoId, file).catch((): FileState => ({ state: 'missing' }));
    return s.state === 'ready' ? s.file.path : s.state === 'ask' ? s.path : file;
  };
  const named = bodyFileOf(r.body);
  const parts = r.parts
    ? await Promise.all(
        r.parts.map(async (p) => (p.file ? { ...p, file: await short(p.file) } : p)),
      )
    : undefined;
  return {
    ...r,
    ...(named ? { body: `< ${await short(named)}` } : {}),
    ...(parts ? { parts } : {}),
  };
}

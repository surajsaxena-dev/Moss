/**
 * "New collection": a small card from the rail. It writes collection.pulse
 * and the version.pulse of a first version (v1). A loose set can become a
 * collection: its requests and scripts move into v1 (a copy, then the old
 * file goes to the trash of the repo), and its places stay where they are.
 * Nothing is sent. A toast offers Undo.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../../../ui/toast.ts';
import { useDialogFocus } from '../../focus.ts';
import { newCollectionPlan } from '../collections.ts';
import { baseOf, dirOf, isRequestPath } from '../format.ts';
import type { RepoRequests } from '../sets.ts';
import { Ico } from './icons.tsx';
import { canWrite, copyPath, reload, removePath, restorePath, say, writeFile } from './io.ts';
import { openSet } from './Rail.tsx';

/** "requests/payments" → "Payments". */
function nameOfDir(dir: string): string {
  const last = baseOf(dir).replace(/[-_]+/g, ' ').trim();
  return last ? last.charAt(0).toUpperCase() + last.slice(1) : 'Requests';
}

export function NewCollection({
  repoId,
  repo,
  from,
  at,
  onClose,
}: {
  repoId: string;
  repo: RepoRequests;
  /** The loose set in front, or null. */
  from: string | null;
  at: DOMRect;
  onClose(): void;
}) {
  const [dir, setDir] = useState(from ?? 'requests/api');
  const [name, setName] = useState(nameOfDir(from ?? 'api'));
  const [version, setVersion] = useState('v1');
  const [base, setBase] = useState('/v1');
  const [move, setMove] = useState(true);
  const [busy, setBusy] = useState(false);
  const card = useRef<HTMLDivElement | null>(null);
  const first = useRef<HTMLInputElement | null>(null);
  // Tab stays in the card; Esc gives the focus back to the button that opened it.
  useDialogFocus(card, first);
  useLayoutEffect(() => {
    const el = card.current;
    const host = el?.offsetParent as HTMLElement | null;
    if (!el || !host) return;
    const box = host.getBoundingClientRect();
    // Beside its button, and always inside the room: a narrow room has the button in a sheet.
    el.style.maxWidth = `${box.width - 24}px`;
    el.style.left = `${Math.max(12, Math.min(at.right - box.left + 12, box.width - el.offsetWidth - 12))}px`;
    el.style.top = `${Math.max(12, at.top - box.top - 20)}px`;
    first.current?.focus();
    first.current?.select();
  }, [at]);

  const inFolder = useMemo(
    () =>
      repo.paths.filter(
        (p) =>
          dirOf(p) === dir.trim().replace(/\/+$/, '') && (isRequestPath(p) || /\.js$/i.test(p)),
      ),
    [repo.paths, dir],
  );
  const requests = inFolder.filter(isRequestPath).length;
  const plan = (() => {
    try {
      return {
        ok: true as const,
        plan: newCollectionPlan({ dir, name, version, basePath: base, move }, repo.paths),
      };
    } catch (error) {
      return { ok: false as const, problem: (error as Error).message };
    }
  })();

  const create = async () => {
    if (!plan.ok || busy) return;
    setBusy(true);
    const made: string[] = [];
    const trashed: string[] = [];
    try {
      if (!(await canWrite(repoId))) return;
      for (const w of plan.plan.writes) {
        await writeFile(repoId, w.path, w.text, 'create');
        made.push(w.path);
      }
      for (const m of plan.plan.moves) {
        await copyPath(repoId, m.from, m.to);
        made.push(m.to);
      }
      for (const m of plan.plan.moves) trashed.push(await removePath(repoId, m.from));
      await reload(repoId);
      const vdir = `${dir.trim().replace(/\/+$/, '')}/${version.trim()}`;
      openSet(vdir);
      onClose();
      toast(
        `Made the collection ${name.trim()} with ${version.trim()}${plan.plan.moves.length ? `: ${plan.plan.moves.length} files moved in` : ''}.`,
        {
          action: {
            label: 'Undo',
            run: () =>
              void (async () => {
                try {
                  for (const t of trashed) await restorePath(repoId, t);
                  for (const p of [...made].reverse()) await removePath(repoId, p).catch(() => {});
                  await reload(repoId);
                  openSet(from ?? dir);
                  toast(`Put ${dir} back as it was.`);
                } catch (error) {
                  toast(say(error), { tone: 'error' });
                }
              })(),
          },
        },
      );
    } catch (error) {
      // A half step: put back what moved, so no request goes missing.
      for (const t of trashed) await restorePath(repoId, t).catch(() => {});
      await reload(repoId);
      toast(say(error), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="pr-dim is-clear" aria-label="Close" onClick={onClose} />
      <div
        ref={card}
        className="pr-float pr-glass is-part"
        role="dialog"
        aria-label="New collection"
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
          // ↩ in a field creates; on a button (Cancel) ↩ presses that button.
          if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) void create();
        }}
        data-testid="pulse-newcoll-card"
      >
        <div className="pr-fh">New collection</div>
        <p className="pr-note" style={{ marginTop: 0 }}>
          A collection keeps the versions of an API side by side: v1, v2, each a folder. Nothing is
          sent.
        </p>
        <div className="pr-row">
          <label className="pr-k" htmlFor="pr-nc-name">
            Name
          </label>
          <input
            id="pr-nc-name"
            ref={first}
            className="pr-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            data-testid="pulse-newcoll-name"
          />
        </div>
        <div className="pr-row">
          <label className="pr-k" htmlFor="pr-nc-dir">
            Folder
          </label>
          <input
            id="pr-nc-dir"
            className="pr-input"
            value={dir}
            onChange={(e) => setDir(e.target.value)}
            data-testid="pulse-newcoll-dir"
          />
        </div>
        <div className="pr-row">
          <label className="pr-k" htmlFor="pr-nc-ver">
            First version
          </label>
          <input
            id="pr-nc-ver"
            className="pr-input"
            value={version}
            onChange={(e) => setVersion(e.target.value)}
          />
        </div>
        <div className="pr-row">
          <label className="pr-k" htmlFor="pr-nc-base">
            Base path
          </label>
          <input
            id="pr-nc-base"
            className="pr-input"
            value={base}
            onChange={(e) => setBase(e.target.value)}
          />
        </div>
        {inFolder.length > 0 ? (
          <label className="pr-row" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={move} onChange={(e) => setMove(e.target.checked)} />
            <span>
              Move its {requests} {requests === 1 ? 'request' : 'requests'}
              {inFolder.length > requests ? ' and scripts' : ''} into{' '}
              {version.trim() || 'the first version'}
            </span>
          </label>
        ) : null}
        <div className="pr-chips" style={{ paddingLeft: 0 }}>
          <span className="pr-src">
            <Ico name="doc" size={11} /> collection.pulse
          </span>
          <span className="pr-src">
            <Ico name="doc" size={11} /> {version.trim() || 'v1'}/version.pulse
          </span>
        </div>
        {!plan.ok ? (
          <p className="pr-note" style={{ color: 'var(--pr-warn)' }}>
            {plan.problem}
          </p>
        ) : null}
        <div className="pr-btns">
          <button type="button" className="pr-btn is-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="pr-btn is-pri"
            disabled={!plan.ok || busy}
            onClick={() => void create()}
            data-testid="pulse-newcoll-create"
          >
            Make the collection
          </button>
        </div>
      </div>
    </>
  );
}

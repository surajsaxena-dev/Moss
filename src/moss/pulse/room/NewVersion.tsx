/**
 * "New version" of a collection: a small card next to the + pill. It copies
 * the newest version into a new folder (fs.copy), drops the snapshots of the
 * copy, writes its version.pulse with the new base path, and can mark the
 * old version as previous. Nothing is sent. A toast offers Undo.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../../../ui/toast.ts';
import { useDialogFocus } from '../../focus.ts';
import {
  type Collection,
  newVersionPlan,
  nextVersion,
  versionNameProblem,
} from '../collections.ts';
import { useRequests } from '../sets.ts';
import { Ico } from './icons.tsx';
import {
  canWrite,
  copyPath,
  readFile,
  reload,
  removePath,
  restorePath,
  say,
  writeFile,
} from './io.ts';
import { openSet } from './Rail.tsx';

export function NewVersion({
  repoId,
  collection,
  at,
  onClose,
}: {
  repoId: string;
  collection: Collection | null;
  at: DOMRect;
  onClose(): void;
}) {
  const next = useMemo(() => (collection ? nextVersion(collection) : null), [collection]);
  const [name, setName] = useState(next?.name ?? 'v2');
  const [base, setBase] = useState(next?.basePath ?? '/v2');
  const [prev, setPrev] = useState(true);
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
  if (!collection || !next) return null;
  const from = next.from;
  const problem = versionNameProblem(collection, name);
  const scripts = (from.scripts.pre ? 1 : 0) + (from.scripts.post ? 1 : 0);

  const create = async () => {
    if (problem || busy) return;
    setBusy(true);
    try {
      if (!(await canWrite(repoId))) return;
      const texts = useRequests.getState().repos[repoId]?.metaTexts ?? new Map<string, string>();
      const plan = newVersionPlan(collection, { name, basePath: base, markPrevious: prev }, texts);
      const oldText = await readFile(repoId, `${from.dir}/version.pulse`);
      await copyPath(repoId, plan.copy.from, plan.copy.to);
      for (const r of plan.remove) await removePath(repoId, r).catch(() => {});
      for (const w of plan.writes) {
        const now = await readFile(repoId, w.path);
        await writeFile(repoId, w.path, w.text, now?.sha || null);
      }
      await reload(repoId);
      openSet(plan.copy.to);
      onClose();
      toast(`Made ${collection.name} ${name}: ${from.requests.length} requests copied.`, {
        action: {
          label: 'Undo',
          run: () =>
            void (async () => {
              try {
                const trash = await removePath(repoId, plan.copy.to);
                if (prev && oldText) {
                  const now = await readFile(repoId, `${from.dir}/version.pulse`);
                  await writeFile(
                    repoId,
                    `${from.dir}/version.pulse`,
                    oldText.text,
                    now?.sha || null,
                  );
                }
                await reload(repoId);
                openSet(from.dir);
                toast(`Removed ${name}.`, {
                  action: {
                    label: 'Undo',
                    run: () => void restorePath(repoId, trash).then(() => reload(repoId)),
                  },
                });
              } catch (error) {
                toast(say(error), { tone: 'error' });
              }
            })(),
        },
      });
    } catch (error) {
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
        aria-label={`New version of ${collection.name}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
          // ↩ in a field creates; on a button (Cancel) ↩ presses that button.
          if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) void create();
        }}
        data-testid="pulse-newver-card"
      >
        <div className="pr-fh">New version of {collection.name}</div>
        <p className="pr-note" style={{ marginTop: 0 }}>
          Copies {from.name} into a new folder. Nothing is sent.
        </p>
        <div className="pr-row">
          <label className="pr-k" htmlFor="pr-nv-name">
            Name
          </label>
          <input
            id="pr-nv-name"
            ref={first}
            className="pr-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            data-testid="pulse-newver-name"
          />
        </div>
        <div className="pr-row">
          <label className="pr-k" htmlFor="pr-nv-base">
            Base path
          </label>
          <input
            id="pr-nv-base"
            className="pr-input"
            value={base}
            onChange={(e) => setBase(e.target.value)}
          />
        </div>
        <label className="pr-row" style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={prev} onChange={(e) => setPrev(e.target.checked)} />
          <span>Mark {from.name} as previous</span>
        </label>
        <div className="pr-chips" style={{ paddingLeft: 0 }}>
          <span className="pr-src">
            <Ico name="doc" size={11} /> {from.requests.length} requests
          </span>
          <span className="pr-src">
            <Ico name="code" size={11} /> {scripts} {scripts === 1 ? 'script' : 'scripts'}
          </span>
          <span className="pr-src">version.pulse</span>
        </div>
        {problem ? (
          <p className="pr-note" style={{ color: 'var(--pr-warn)' }}>
            {problem}
          </p>
        ) : null}
        <div className="pr-btns">
          <button type="button" className="pr-btn is-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="pr-btn is-pri"
            disabled={!!problem || busy}
            onClick={() => void create()}
            data-testid="pulse-newver-create"
          >
            Create {name || 'the version'}
          </button>
        </div>
      </div>
    </>
  );
}

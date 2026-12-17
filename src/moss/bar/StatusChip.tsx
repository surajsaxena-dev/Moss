/**
 * The status of the bottom bar: one compact chip with the language and the caret. A click opens a
 * popover with the other items of the status: the save, the language server, spaces, encoding,
 * format on save and the rest. Atman and Zeal add their kernel next to the chip.
 *
 * Blame, History and Save are not here: they are in the menu of the editor and in the palette
 * (EditorMenu.tsx), with the same keys.
 */

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { format, indentOf, stateOf } from '../docs.ts';
import { LspChip, useCaret } from '../Editor.tsx';
import { type HostKernel, useHomes } from '../extensions/host.ts';
import { kernelOf, kernelsFor } from '../extensions/notebooks.ts';
import { ExtStatus } from '../extensions/Status.tsx';
import type { IdeDef } from '../ides.ts';
import { interrupt, restart, useJupyter } from '../jupyter.ts';
import { chooseKernel, interruptKernel, type NbDoc, restartKernel } from '../notebook/docs.ts';
import { JUPYTER } from '../notebook/kinds.ts';
import { isRequestPath } from '../pulse/format.ts';
import { RequestStatus } from '../pulse/Status.tsx';
import { languageName, useFrontTab } from '../soul.tsx';
import { useCode } from '../store.ts';
import { cellSummary } from '../thread/nb.ts';
import { kernelLabel } from '../thread/sci.ts';
import { useFrontDoc } from '../Zeal.tsx';
import { Pop } from './Pop.tsx';

/** What the chip says and what its popover lists, for the IDE in front. */
function useStatus(def: IdeDef, repoId: string) {
  const tab = useFrontTab(repoId);
  const focus = useCode((s) => s.focus);
  const c = useCaret((s) => s.pos[focus]);
  const doc = useFrontDoc(repoId);
  const writable = useAccess((s) => s.repos[repoId]?.write === true);
  // Atman: the cell of the caret ("# %%" marks), as the status of Atman said it.
  const head = c.head;
  const cell = useMemo(() => {
    if (def.engine !== 'science' || !tab) return null;
    const st = stateOf(tab.id);
    if (!st) return null;
    const text = st.doc.toString();
    const marks = text.split('\n').filter((l) => /^\s*#\s*%%/.test(l)).length;
    if (marks === 0) return null;
    const before = text
      .slice(0, head)
      .split('\n')
      .filter((l) => /^\s*#\s*%%/.test(l)).length;
    return { n: Math.max(1, before), of: marks };
  }, [def.engine, tab, head]);
  if (def.engine === 'notebook') {
    const cells = doc?.nb?.cells.length ?? 0;
    return {
      kind: 'notebook' as const,
      doc,
      tab: null,
      writable,
      full: doc ? `${cells} ${cells === 1 ? 'cell' : 'cells'}` : 'No notebook',
      caret: doc ? `${cells} ${cells === 1 ? 'cell' : 'cells'}` : 'No notebook',
      line: 0,
      col: 0,
      cell: null,
    };
  }
  const caret = tab ? `Ln ${c.line}, Col ${c.col}` : 'No file';
  return {
    kind: 'code' as const,
    doc: null,
    tab,
    writable,
    full: tab ? `${languageName(tab.path)} · ${caret}` : 'No file open',
    caret: tab ? `Ln ${c.line}:${c.col}` : 'No file',
    line: c.line,
    col: c.col,
    cell,
  };
}

function indentWords(id: string): string {
  const { size, spaces } = indentOf(id);
  return `${spaces ? 'Spaces' : 'Tabs'} ${size}`;
}

/** A fact in the popover: a name and its value. */
function Row({
  name,
  children,
  testId,
}: {
  name: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className="moss-status-row" data-testid={testId}>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function StatusChip({
  def,
  repoId,
  compact,
}: {
  def: IdeDef;
  repoId: string;
  /** A narrow window: the caret only. */
  compact: boolean;
}) {
  const st = useStatus(def, repoId);
  const formatOnSave = useCode((s) => s.formatOnSave);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const id = useId();
  const tab = st.tab;
  const doc: NbDoc | null = st.doc;
  const saved = tab
    ? tab.saving
      ? 'Saving…'
      : tab.dirty
        ? 'Not saved'
        : 'Saved'
    : doc
      ? doc.saving
        ? 'Saving…'
        : doc.conflict
          ? 'Changed on disk'
          : doc.dirty
            ? 'Not saved'
            : 'Saved'
      : null;
  return (
    <span className="moss-status" data-testid="code-status">
      <button
        ref={button}
        type="button"
        className="moss-status-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Status: ${st.full}${tab?.vim ? `, Vim ${tab.vim}` : ''}. More`}
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-status-more"
      >
        {tab?.vim ? (
          <span className="moss-status-vim" data-testid="moss-vim-mode">
            {tab.vim}
          </span>
        ) : null}
        <span className="moss-status-text">{compact ? st.caret : st.full}</span>
        {tab && saved === 'Not saved' ? (
          <span className="moss-status-dot" role="img" aria-label="Not saved" />
        ) : null}
        <Glyph name="chevron-up" size={10} />
      </button>
      <Pop
        anchor={button}
        open={open}
        onClose={close}
        above
        align="end"
        label="Status"
        className="moss-status-pop"
        testId="moss-status-pop"
      >
        <dl id={id} className="moss-status-list">
          {saved ? (
            <Row name="File">
              {saved === 'Saving…' ? <Wait activity="writing">{saved}</Wait> : saved}
            </Row>
          ) : null}
          {tab?.truncated ? <Row name="Mode">Read only: larger than 8 MB</Row> : null}
          {tab ? (
            <Row name="Language server">
              <LspChip repoId={repoId} tab={tab} />
            </Row>
          ) : null}
          {tab && isRequestPath(tab.path) ? (
            <Row name="Request">
              <RequestStatus repoId={repoId} path={tab.path} />
            </Row>
          ) : null}
          {st.kind === 'code' && tab ? (
            <>
              <Row name="Caret" testId="code-cursor">
                Ln {st.line}, Col {st.col}
              </Row>
              {st.cell ? (
                <Row name="Cell">
                  {st.cell.n} of {st.cell.of}
                </Row>
              ) : null}
              <Row name="Language">{languageName(tab.path)}</Row>
              <Row name="Indent">{indentWords(tab.id)}</Row>
              <Row name="Encoding">UTF-8</Row>
              <Row name="Line ends">LF</Row>
              {def.engine === 'science' ? (
                <Row name="Access">
                  {st.writable && !tab.truncated ? 'Read and write' : 'Read only'}
                </Row>
              ) : null}
              <Row name="Format on save">
                <button
                  type="button"
                  role="switch"
                  aria-checked={formatOnSave}
                  className="moss-status-switch"
                  onClick={() => useCode.setState({ formatOnSave: !formatOnSave })}
                  title="Format the file with its language server before each save"
                  data-testid="status-format-on-save"
                >
                  <span className="moss-status-knob" aria-hidden />
                  {formatOnSave ? 'On' : 'Off'}
                </button>
              </Row>
              <Row name="Format now">
                <button
                  type="button"
                  className="moss-status-action"
                  disabled={!st.writable}
                  onClick={() => {
                    setOpen(false);
                    void format(tab.id);
                  }}
                  title={
                    def.keymap === 'intellij'
                      ? 'Format the file now (⌥⌘L)'
                      : 'Format the file now (⇧⌥F)'
                  }
                  data-testid="status-format"
                >
                  <Glyph name="format" size={12} />
                  Format
                </button>
              </Row>
            </>
          ) : null}
          <ExtStatus repoId={repoId} onGo={close} />
          {st.kind === 'notebook' && doc?.nb ? (
            <Row name="Cells">
              {cellSummary(doc.nb.cells.filter((cell) => cell.type === 'code').length, 0)}
            </Row>
          ) : null}
        </dl>
      </Pop>
    </span>
  );
}

const NONE: readonly HostKernel[] = [];

/** The kernel of Atman or of Zeal, as a status item of the bottom bar: its name, its state, Interrupt and Restart. */
export function KernelItem({ def, repoId }: { def: IdeDef; repoId: string }) {
  const doc = useFrontDoc(repoId);
  const session = useJupyter((s) => {
    if (def.engine === 'notebook') return doc?.session ? s.sessions[doc.session] : undefined;
    const id = s.active[repoId];
    return id ? s.sessions[id] : undefined;
  });
  // Zeal: a kernel of an extension can run the notebook.
  const kernels = useHomes((s) => s.homes[repoId]?.kernels ?? NONE);
  const ext = doc && def.engine === 'notebook' ? kernelOf(doc, kernels) : null;
  const others = doc && def.engine === 'notebook' ? kernelsFor(doc.type, kernels) : NONE;
  const jupyter = !doc || doc.type === JUPYTER;
  const runs = Object.values(doc?.runs ?? {});
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const tone = ext
    ? runs.some((r) => r.status === 'queued' || r.status === 'running')
      ? 'busy'
      : 'idle'
    : !session || session.state === 'dead'
      ? 'off'
      : session.state === 'idle'
        ? 'idle'
        : 'busy';
  const name =
    ext?.label ?? (session ? kernelLabel(session.displayName, session.banner) : 'No kernel');
  const word = ext
    ? tone
    : !jupyter || doc?.kernel
      ? 'its extension has none now'
      : !session
        ? 'starts at the first run'
        : session.state === 'dead'
          ? 'stopped'
          : session.state;
  const testId = def.engine === 'notebook' ? 'zeal-kernel' : 'atman-kernel';
  if (def.engine === 'workbench') return null;
  const interruptNow = () => {
    setOpen(false);
    if (def.engine === 'notebook') {
      if (doc) void interruptKernel(doc.key);
    } else if (session) void interrupt(session);
  };
  const restartNow = () => {
    setOpen(false);
    if (def.engine === 'notebook') {
      if (doc) void restartKernel(doc.key);
    } else if (session) void restart(session);
  };
  return (
    <span className="moss-kernel">
      <button
        ref={button}
        type="button"
        className={`moss-kernel-chip is-${tone}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Kernel: ${name}, ${word}`}
        onClick={() => setOpen((o) => !o)}
        data-testid={testId}
      >
        {tone === 'busy' ? (
          <Orb activity={ext || session?.state === 'busy' ? 'running' : 'opening'} size={20} />
        ) : (
          <i aria-hidden />
        )}
        <span className="moss-kernel-name">{name}</span>
        {session || ext ? <small>{word}</small> : null}
      </button>
      {/* A cell that runs long: Stop is one click away, not in the menu. */}
      {tone === 'busy' ? (
        <button
          type="button"
          className="moss-kernel-stop"
          aria-label="Interrupt the kernel"
          title="Interrupt the kernel"
          onClick={interruptNow}
          data-testid={def.engine === 'notebook' ? 'zeal-interrupt' : 'atman-interrupt'}
        >
          <Glyph name="stop" size={11} />
        </button>
      ) : null}
      <Pop
        anchor={button}
        open={open}
        onClose={close}
        above
        align="end"
        role="menu"
        menu
        label="Kernel"
      >
        <button
          type="button"
          role="menuitem"
          className="moss-menu-item"
          disabled={tone !== 'busy'}
          onClick={interruptNow}
          data-testid={def.engine === 'notebook' ? 'zeal-interrupt-menu' : 'atman-interrupt-menu'}
        >
          <Glyph name="stop" size={12} />
          <span>Interrupt the kernel</span>
        </button>
        {ext ? null : (
          <button
            type="button"
            role="menuitem"
            className="moss-menu-item"
            disabled={tone === 'off'}
            onClick={restartNow}
          >
            <Glyph name="refresh" size={12} />
            <span>Restart the kernel</span>
            <small>its values go away</small>
          </button>
        )}
        {doc && others.length > (jupyter ? 0 : 1) ? (
          <>
            <hr className="moss-pop-sep" />
            {[...(jupyter ? [null] : []), ...others].map((k) => (
              <button
                key={k?.id ?? 'moss'}
                type="button"
                role="menuitemradio"
                aria-checked={(k?.id ?? null) === (ext?.id ?? null)}
                className="moss-menu-item"
                onClick={() => {
                  setOpen(false);
                  chooseKernel(doc.key, k);
                }}
                data-testid={`zeal-kernel-${k?.id ?? 'moss'}`}
              >
                <i className="moss-menu-check" aria-hidden>
                  {(k?.id ?? null) === (ext?.id ?? null) ? <Glyph name="check" size={11} /> : null}
                </i>
                <span>{k?.label ?? 'Jupyter'}</span>
                <small>{k?.ext ?? 'Moss'}</small>
              </button>
            ))}
          </>
        ) : null}
      </Pop>
    </span>
  );
}

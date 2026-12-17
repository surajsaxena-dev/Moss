/**
 * The start screen in the style Sentence (the first style): the three ways
 * in are one typeset sentence. Choose one, and the sentence becomes its
 * form: the same words with blanks to fill. The recent projects are a calm
 * list under a hairline; a thread in the margin ties the lit project to the
 * chooser of the top bar, or the chosen start to its blank.
 */

import { type ReactNode, useEffect, useRef } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { ideDef } from '../ides.ts';
import {
  chooseFolder,
  clearRemoval,
  getProject,
  makeProject,
  openFolder,
  openProject,
  removeProject,
  setAddress,
  setCloneName,
  setMode,
  stopClone,
  WAITING,
} from './actions.ts';
import {
  agoText,
  cloneHint,
  gitLineOf,
  isCloneName,
  isFolderName,
  isPlainAddress,
  isRemoteUrl,
  type Project,
  parentOf,
  phaseName,
  shortFolder,
  shortPlace,
  shownParent,
} from './model.ts';
import {
  type Box,
  boxOf,
  Fact,
  Fits,
  factsText,
  Kbd,
  Pick,
  PlainTag,
  type Point,
  SayLine,
  StartIcon,
  sayWords,
  Thread,
  Unknown,
  useHue,
  useMeasure,
} from './parts.tsx';
import type { StyleProps } from './Start.tsx';
import { STARTS, startDef, startWords } from './starts.ts';
import { type CloneRun, useStart } from './store.ts';

// ---- Shared by the three styles --------------------------------------------------------------------------

/** A blank of a form: a field that looks like the words of the sentence, with a hairline under it. */
export function Blank({
  field,
  value,
  onChange,
  label,
  placeholder,
  disabled = false,
  bad = false,
  className = '',
  onEnter,
}: {
  field: string;
  value: string;
  onChange(v: string): void;
  label: string;
  placeholder: string;
  disabled?: boolean;
  bad?: boolean;
  className?: string;
  onEnter?: () => void;
}) {
  return (
    <input
      className={`mst-blank mst-field ${bad ? 'is-bad' : ''} ${className}`}
      value={value}
      size={Math.max(4, Math.min(60, (value || placeholder).length))}
      placeholder={placeholder}
      aria-label={label}
      aria-invalid={bad || undefined}
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="off"
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && onEnter) {
          e.preventDefault();
          onEnter();
        }
      }}
      data-mst-field={field}
      data-testid={`moss-start-${field}`}
    />
  );
}

/** The folder of a form, and "Choose…" (the folder chooser of the system). */
export function FolderBlank({
  parent,
  home,
  disabled = false,
}: {
  parent: string | null;
  home: string | null;
  disabled?: boolean;
}) {
  return (
    <>
      <span
        className={`mst-blank is-folder ${parent ? '' : 'is-empty'}`}
        title={parent ?? undefined}
      >
        {parent ? shortFolder(parent, home) : 'a folder'}
      </span>
      <button
        type="button"
        className="mst-choose"
        onClick={() => void chooseFolder()}
        disabled={disabled}
        data-testid="moss-start-choose"
      >
        Choose…
      </button>
    </>
  );
}

/** The thread of a clone: from a ring to its head, the rest still to come. It draws as git receives. */
export function ProgressThread({ clone }: { clone: CloneRun }) {
  const p = clone.done && clone.phase === 'done' ? 1 : (clone.percent ?? 0) / 100;
  return (
    <div
      className={`mst-pt is-hue ${clone.percent === null && !clone.done ? 'is-waiting' : ''} is-${clone.phase}`}
      style={{ '--p': p } as React.CSSProperties}
      role="progressbar"
      aria-label={phaseName(clone.phase) ?? 'Git'}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clone.percent ?? undefined}
    >
      <i className="mst-pt-todo" />
      <i className="mst-pt-done" />
      <i className="mst-pt-ring" />
      <i className="mst-pt-end" />
      <i className="mst-pt-head" />
    </div>
  );
}

/**
 * The last lines of git. A new line slides in; a line that git writes again changes in place.
 * The words of the git server ("remote: …") are its own: a hairline and the caption "server"
 * mark them.
 */
export function GitLines({ lines, max }: { lines: readonly string[]; max: number }) {
  const shown = lines.slice(-max);
  const first = lines.length - shown.length;
  return (
    <pre className="mst-git" role="log" aria-label="The lines of git">
      {shown.map((l, i) => {
        const line = gitLineOf(l);
        return (
          <span
            // A line keeps its place in the whole output: a new line comes in, the others stay.
            // biome-ignore lint/suspicious/noArrayIndexKey: the place of a line in the output is its key
            key={first + i}
            className={`${i === shown.length - 1 ? 'is-now' : ''} ${line.server ? 'is-server' : ''}`}
          >
            {line.server ? (
              <span className="mst-git-from" title="The git server wrote these words.">
                server
              </span>
            ) : null}
            {line.text}
          </span>
        );
      })}
    </pre>
  );
}

/** "822 of 1,284". */
export function countsText(counts: [number, number] | null): string {
  return counts
    ? `${counts[0].toLocaleString('en-US')} of ${counts[1].toLocaleString('en-US')}`
    : '';
}

/** The note beside the lit project: remove it from the list. The folder stays on the disk. */
export function RemoveNote({ p, compact = false }: { p: Project; compact?: boolean }) {
  const removing = useStart((s) => (s.removing?.repoId === p.id ? s.removing : null));
  const words = removing?.words;
  return (
    <button
      type="button"
      className={`mst-note ${compact ? 'is-compact' : ''} ${words ? 'is-said' : ''}`}
      onClick={() => void removeProject(p.id)}
      disabled={words === WAITING}
      aria-label={`Remove ${p.name} from the list. The folder stays on the disk.`}
      title="Remove from the list. The folder stays on disk."
      data-testid="moss-start-remove"
    >
      <StartIcon name={words === WAITING ? 'wait' : 'x'} size={13} />
      <span className="mst-note-what">{words ?? 'Remove from the list'}</span>
      {words ? null : <small>The folder stays on disk.</small>}
    </button>
  );
}

/** The words of the recent list while Rumi gives it, when it failed, or when it is empty. */
export function ListState({
  projects,
  failed,
}: {
  projects: Project[] | null;
  failed: string | null;
}): ReactNode {
  if (failed && !projects) return <p className="mst-empty is-bad">{failed}</p>;
  if (!projects)
    return (
      <p className="mst-empty">
        <Wait activity="reading">Moss reads its projects…</Wait>
      </p>
    );
  if (projects.length === 0)
    return (
      <p className="mst-empty">
        Moss knows no project yet. Open a folder, get a project from an address, or start a new one.
      </p>
    );
  return null;
}

/** Light a row with the pointer or the focus. */
export function lightRow(i: number, repoId: string): void {
  const s = useStart.getState();
  if (s.removing && s.removing.repoId !== repoId) clearRemoval(s.removing.repoId);
  if (s.lit !== i) useStart.setState({ lit: i });
}

// ---- The sentence -------------------------------------------------------------------------------------------

function Phrase({
  children,
  onClick,
  testId,
}: {
  children: ReactNode;
  onClick(): void;
  testId: string;
}) {
  return (
    <button type="button" className="mst-ph" onClick={onClick} data-testid={testId}>
      {children}
    </button>
  );
}

function FirstSentence({ behind }: { behind: boolean }) {
  return (
    <section className="mst-s-way" aria-label="Ways in">
      <p className="mst-capline">
        <span className="mst-cap">{behind ? 'Open another project' : 'No project open'}</span>
      </p>
      <h1 className="mst-sentence">
        <Phrase onClick={() => void openFolder()} testId="moss-start-open">
          Open a folder
        </Phrase>
        <Kbd big>⌘O</Kbd>,{' '}
        <Phrase onClick={() => setMode('clone')} testId="moss-start-get">
          get a project from an address
        </Phrase>
        <Kbd big>⌘L</Kbd>,
        <br />
        or{' '}
        <Phrase onClick={() => setMode('new')} testId="moss-start-new">
          start a new one
        </Phrase>
        <Kbd big>⌘N</Kbd>.
      </h1>
      <SayLine only={['open']} />
    </section>
  );
}

function CloneSentence({ parent, home }: { parent: string | null; home: string | null }) {
  const url = useStart((s) => s.url);
  const name = useStart((s) => s.name);
  const clone = useStart((s) => s.clone);
  const say = useStart((s) => s.say);
  const field = useRef(false);
  const running = clone !== null && !clone.done;
  // The new folder, in a short form with its parent: "~/Projects/weather-api".
  const where = clone
    ? shortPlace(clone.parent, clone.name, home)
    : parent
      ? shortPlace(parent, name.trim() || '…', home)
      : null;
  const urlOk = isRemoteUrl(url.trim());
  const nameOk = isCloneName(name);
  const ready = urlOk && nameOk && parent !== null;
  const plain = urlOk && isPlainAddress(url);
  const go = () => void getProject(parent);
  useEffect(() => {
    if (field.current) return;
    field.current = true;
    document.querySelector<HTMLInputElement>('[data-mst-field="url"]')?.focus();
  }, []);
  const hint = cloneHint(url, name, parent);
  return (
    <section className="mst-s-way is-form" aria-label="Get a project from an address">
      <p className="mst-capline">
        <span className="mst-cap">
          <b>Get a project from an address</b>
        </span>
        <Kbd>⌘L</Kbd>
      </p>
      <h1 className="mst-sentence is-form">
        Get{' '}
        <Blank
          field="url"
          value={url}
          onChange={setAddress}
          label="The address of the project"
          placeholder="an address"
          className={`is-addr ${plain ? 'is-tagged' : ''}`}
          disabled={running || say.kind === 'waiting'}
          bad={url.trim() !== '' && !urlOk}
          onEnter={go}
        />
        {plain ? <PlainTag /> : null}
        <br />
        {/* After a clone, the folder that "Try again" uses. */}
        into <FolderBlank parent={shownParent(clone, parent)} home={home} disabled={running} /> as{' '}
        <Blank
          field="cname"
          value={name}
          onChange={setCloneName}
          label="The name of the new folder"
          placeholder="a name"
          disabled={running || say.kind === 'waiting'}
          bad={name.trim() !== '' && !nameOk}
          onEnter={go}
        />
        .
      </h1>
      {clone?.said && !clone.done ? (
        <p className="mst-say is-yes" role="status">
          <StartIcon name="check" size={14} weight={1.7} />
          <span>
            You said yes. Git copies the project into <b>{where}</b>
          </span>
        </p>
      ) : (
        <SayLine
          rest={hint ?? 'Moss asks you first.'}
          only={['clone', 'choose']}
          className={hint && url.trim() ? 'is-hint' : ''}
        />
      )}
      {clone ? (
        <div className="mst-prog" data-testid="moss-start-progress">
          <div className="mst-prog-head">
            <span>
              {running ? (
                <Wait activity="running">{phaseName(clone.phase) ?? 'Git'}</Wait>
              ) : (
                (phaseName(clone.phase) ?? 'Git')
              )}
            </span>
            <span className="mst-pct">
              {clone.percent !== null ? `${Math.round(clone.percent)}%` : ''}
              <small>{countsText(clone.counts)}</small>
            </span>
          </div>
          <ProgressThread clone={clone} />
          <GitLines lines={clone.lines} max={5} />
          <div className="mst-acts">
            {running ? (
              <>
                <button
                  type="button"
                  className="mst-btnq"
                  onClick={() => void stopClone()}
                  disabled={!clone.said || clone.stopping}
                  data-testid="moss-start-stop"
                >
                  {clone.stopping ? 'Stopping' : 'Stop'} <Kbd>Esc</Kbd>
                </button>
                <span className="mst-q">Then Moss opens its Home.</span>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="mst-btnp"
                  onClick={go}
                  disabled={!ready}
                  data-testid="moss-start-go"
                >
                  Try again <Kbd>↩</Kbd>
                </button>
                <button
                  type="button"
                  className="mst-btnq"
                  onClick={() => setMode('first')}
                  data-testid="moss-start-cancel"
                >
                  Back <Kbd>Esc</Kbd>
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="mst-acts is-form">
          <button
            type="button"
            className="mst-btnp"
            onClick={go}
            disabled={!ready || say.kind === 'waiting'}
            data-testid="moss-start-go"
          >
            Get {name.trim() || 'it'} <Kbd>↩</Kbd>
          </button>
          <button
            type="button"
            className="mst-btnq"
            onClick={() => setMode('first')}
            disabled={say.kind === 'waiting'}
            data-testid="moss-start-cancel"
          >
            Cancel <Kbd>Esc</Kbd>
          </button>
          <span className="mst-q">
            {ready ? (
              <>
                Git copies it into <b>{where}</b>. Moss mounts it read-only.
                <br />
                Then Moss opens its Home.
              </>
            ) : (
              'Moss mounts the new folder read-only. Then Moss opens its Home.'
            )}
          </span>
        </div>
      )}
    </section>
  );
}

function NewSentence({ parent, home }: { parent: string | null; home: string | null }) {
  const name = useStart((s) => s.newName);
  const startId = useStart((s) => s.startId);
  const say = useStart((s) => s.say);
  const start = startDef(startId);
  const hue = useHue(start.ide);
  const field = useRef(false);
  const nameOk = isFolderName(name.trim());
  const ready = nameOk && parent !== null;
  const make = () => void makeProject(parent);
  useEffect(() => {
    if (field.current) return;
    field.current = true;
    document.querySelector<HTMLInputElement>('[data-mst-field="name"]')?.focus();
  }, []);
  const words = sayWords(
    say.kind === 'answer' && say.action === 'remove' ? { kind: 'rest' } : say,
    '',
  );
  return (
    <section className="mst-s-way is-form" aria-label="New project">
      <p className="mst-capline">
        <span className="mst-cap">
          <b>New project</b>
        </span>
        <Kbd>⌘N</Kbd>
      </p>
      <h1 className="mst-sentence is-form">
        Make{' '}
        <Blank
          field="name"
          value={name}
          onChange={(v) => useStart.setState({ newName: v, say: { kind: 'rest' } })}
          label="The name of the new project"
          placeholder="a name"
          disabled={say.kind === 'waiting'}
          bad={name.trim() !== '' && !nameOk}
          onEnter={make}
        />{' '}
        in <FolderBlank parent={parent} home={home} disabled={say.kind === 'waiting'} />
        <br />
        <span data-mst-anchor="from">from</span>{' '}
        <span key={start.id} className="mst-blank is-start is-hue" style={hue}>
          {startWords(start)}
        </span>
        .
      </h1>
      <p className="mst-capline mst-starts-cap">
        <span className="mst-cap">
          <b>Start from</b>
        </span>
        <span className="tw-key">{STARTS.length}</span>
        <span className="mst-cap mst-end">↑ ↓ to choose</span>
      </p>
      <StartRows />
      <div className="mst-acts is-made is-hue" style={hue}>
        <button
          type="button"
          className="mst-btnp"
          onClick={make}
          disabled={!ready || say.kind === 'waiting'}
          data-testid="moss-start-go"
        >
          Make {name.trim() || 'it'} <Kbd>↩</Kbd>
        </button>
        <button
          type="button"
          className="mst-btnq"
          onClick={() => setMode('first')}
          disabled={say.kind === 'waiting'}
          data-testid="moss-start-cancel"
        >
          Cancel <Kbd>Esc</Kbd>
        </button>
        {say.kind === 'rest' ? (
          <span className="mst-q">
            {name.trim() && !nameOk
              ? 'Give the project a name with letters, digits, ".", "-" or "_".'
              : parent
                ? 'Git starts in the new folder. Moss asks you first.'
                : 'Choose the folder for the project.'}
            <br />
            Then it opens in <b>{ideDef(start.ide).name}</b>.
          </span>
        ) : (
          <span
            className={`mst-q mst-say-q ${words.tone}`}
            role="status"
            data-testid="moss-start-say"
          >
            <StartIcon name={words.icon} size={13} />
            {words.words}
          </span>
        )}
      </div>
    </section>
  );
}

/** The starts of a new project: a short list, the chosen one lit. */
function StartRows() {
  const startId = useStart((s) => s.startId);
  return (
    <fieldset className="mst-starts">
      <legend className="sr-only">Start from</legend>
      {STARTS.map((x, i) => (
        <StartRow key={x.id} n={i + 1} id={x.id} on={x.id === startId} />
      ))}
    </fieldset>
  );
}

function StartRow({ n, id, on }: { n: number; id: string; on: boolean }) {
  const x = startDef(id);
  const hue = useHue(x.ide);
  return (
    <label
      className={`mst-srow is-hue ${on ? 'is-lit' : ''}`}
      style={hue}
      data-mst-start={x.id}
      data-testid={`moss-start-start-${x.id}`}
    >
      <input
        type="radio"
        name="mst-start"
        className="sr-only"
        checked={on}
        onChange={() => useStart.setState({ startId: x.id })}
      />
      <Pick n={n} on={on} />
      <span className="mst-sn">
        {x.name}
        {x.lang ? <small> · {x.lang}</small> : null}
      </span>
      <span className="mst-sw">{x.what}</span>
      <Fits ide={x.ide} />
    </label>
  );
}

// ---- The recent projects -------------------------------------------------------------------------------------

function RecentRow({
  p,
  i,
  lit,
  home,
  gone,
  quiet,
}: {
  p: Project;
  i: number;
  lit: boolean;
  home: string | null;
  gone: boolean;
  quiet: boolean;
}) {
  const hue = useHue(p.facts.ide);
  const folder = parentOf(p.root);
  const ago = p.facts.lastChange ? agoText(p.facts.lastChange) : p.facts.lastChange;
  return (
    <li
      className={`mst-row is-hue ${lit ? 'is-lit' : ''} ${gone ? 'is-gone' : ''} ${p.state === 'missing' ? 'is-missing' : ''}`}
      style={hue}
      data-ide={p.facts.ide ?? 'home'}
      onPointerEnter={() => !quiet && lightRow(i, p.id)}
    >
      <button
        type="button"
        className="mst-row-open"
        onClick={() => openProject(p.id)}
        onFocus={() => lightRow(i, p.id)}
        disabled={quiet}
        aria-label={`Open ${p.name}, ${factsText(p.facts, shortFolder(folder, home))}`}
        data-mst-row={i}
        data-repo-id={p.id}
        data-testid={`moss-start-row-${i}`}
      >
        <Pick n={i + 1} on={lit} />
        <span className="mst-nm">{p.name}</span>
        <span className="mst-wh" title={folder}>
          {shortFolder(folder, home)}
        </span>
        <span className="mst-br">
          <Fact value={p.facts.branch}>
            {(b) => (
              <>
                <StartIcon name="branch" size={12} />
                <span className="mst-bn" title={String(b)}>
                  {String(b)}
                </span>
              </>
            )}
          </Fact>
        </span>
        <span className="mst-lg">
          {p.state === 'missing' ? (
            <span className="mst-gone-note">The folder is not there now</span>
          ) : (
            <Fact value={p.facts.lang}>{(l) => String(l)}</Fact>
          )}
        </span>
        <span className="mst-ide">
          <Fact value={p.facts.ide}>{(id) => <Fits ide={String(id)} />}</Fact>
        </span>
        <span className="mst-ago">{ago === undefined ? <Unknown /> : (ago ?? '')}</span>
      </button>
      {lit && !quiet && !gone ? <RemoveNote p={p} /> : null}
    </li>
  );
}

function RecentList({
  projects,
  failed,
  home,
  quiet,
}: {
  projects: Project[] | null;
  failed: string | null;
  home: string | null;
  quiet: boolean;
}) {
  const lit = useStart((s) => s.lit);
  const gone = useStart((s) => s.gone);
  return (
    <section className={`mst-recent ${quiet ? 'is-quiet' : ''}`} aria-label="Recent projects">
      <p className="mst-capline">
        <span className="mst-cap">
          <b>Recent projects</b>
        </span>
        {projects ? <span className="tw-key">{projects.length}</span> : null}
      </p>
      <ListState projects={projects} failed={failed} />
      {projects && projects.length > 0 ? (
        <ul className="mst-rows">
          {projects.map((p, i) => (
            <RecentRow
              key={p.id}
              p={p}
              i={i}
              lit={i === lit && !quiet}
              home={home}
              gone={gone.includes(p.id)}
              quiet={quiet}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ---- The threads of the margin ---------------------------------------------------------------------------

interface Drawn {
  key: string;
  ide: string;
  pts: Point[];
}

function measureSentence(root: HTMLElement): Drawn | null {
  const s = useStart.getState();
  const col = boxOf(root.querySelector('.mst-s-col'), root);
  const body = boxOf(root.querySelector('.mst-body'), root);
  if (!col || !body) return null;
  const inView = (b: Box) => b.y >= body.y - 2 && b.y + b.h <= body.y + body.h + 2;
  if (s.mode === 'first') {
    const button = root.querySelector<HTMLElement>(`[data-mst-row="${s.lit}"]`);
    const row = boxOf(button?.closest('.mst-row'), root);
    const chooser = boxOf(root.querySelector('[data-mst-anchor="chooser"]'), root);
    if (!row || !chooser || !button || !inView(row)) return null;
    const ry = Math.round(row.y + row.h / 2) + 0.5;
    const mx = Math.round(col.x - 46) + 0.5;
    const cx = Math.round(chooser.x + 34) + 0.5;
    const top = chooser.y + chooser.h;
    const ly = Math.round(top + 26) + 0.5;
    const ide = button.closest<HTMLElement>('.mst-row')?.dataset.ide ?? 'home';
    return {
      key: `row:${button.dataset.repoId}`,
      ide,
      pts: [
        [row.x - 9, ry],
        [mx, ry],
        [mx, ly],
        [cx, ly],
        [cx, top + 5],
      ],
    };
  }
  if (s.mode === 'new') {
    const row = boxOf(root.querySelector(`[data-mst-start="${s.startId}"]`), root);
    const from = boxOf(root.querySelector('[data-mst-anchor="from"]'), root);
    if (!row || !from || !inView(row)) return null;
    const ry = Math.round(row.y + row.h / 2) + 0.5;
    const ty = Math.round(from.y + from.h / 2 + 1) + 0.5;
    const mx = Math.round(col.x - 46) + 0.5;
    return {
      key: `start:${s.startId}`,
      ide: startDef(s.startId).ide,
      pts: [
        [row.x - 9, ry],
        [mx, ry],
        [mx, ty],
        [col.x - 12, ty],
      ],
    };
  }
  return null;
}

function SentenceThreads({ frame, layout }: { frame: StyleProps['frame']; layout: string }) {
  const drawn = useMeasure(frame, measureSentence, layout);
  return (
    <svg className="tw-threads mst-threads" aria-hidden>
      {drawn ? <Thread key={drawn.key} pts={drawn.pts} ide={drawn.ide} /> : null}
    </svg>
  );
}

export function Sentence({ projects, home, parent, frame, failed }: StyleProps) {
  const mode = useStart((s) => s.mode);
  const lit = useStart((s) => s.lit);
  const startId = useStart((s) => s.startId);
  const behind = useStart((s) => s.behind);
  const litIde = projects?.[lit]?.facts.ide ?? '';
  const layout = `${mode}|${lit}|${startId}|${projects?.map((p) => p.id).join(',') ?? ''}|${litIde}`;
  return (
    <div className="mst-s">
      <div className="mst-s-col" data-mst-measure>
        {mode === 'clone' ? (
          <CloneSentence parent={parent} home={home} />
        ) : mode === 'new' ? (
          <NewSentence parent={parent} home={home} />
        ) : (
          <FirstSentence behind={behind} />
        )}
        {mode !== 'new' ? (
          <>
            <hr className="mst-rule" />
            <RecentList projects={projects} failed={failed} home={home} quiet={mode === 'clone'} />
          </>
        ) : null}
      </div>
      <SentenceThreads frame={frame} layout={layout} />
    </div>
  );
}

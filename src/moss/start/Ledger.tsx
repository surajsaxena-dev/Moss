/**
 * The start screen in the style Ledger: the projects that Rumi knows, as a
 * quiet ruled ledger. Its last line is empty: write the next project there
 * (paste an address, or name a new project), or use a key. The line takes
 * the shape of what you write. While a project comes, its line fills in fact
 * by fact: a fact that Moss does not know yet is hatched, and the rule under
 * the line is the thread of the progress.
 */
import { useEffect, useRef } from 'react';
import { ideDef } from '../ides.ts';
import {
  getProject,
  makeProject,
  openFolder,
  openProject,
  setCloneName,
  setMode,
  stopClone,
  typeLine,
} from './actions.ts';
import {
  agoText,
  cloneHint,
  isCloneName,
  isFolderName,
  isPlainAddress,
  isRemoteUrl,
  looksLikePath,
  type Project,
  parentOf,
  shortFolder,
  shortPlace,
  shownParent,
} from './model.ts';
import {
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
import {
  Blank,
  FolderBlank,
  GitLines,
  ListState,
  lightRow,
  ProgressThread,
  RemoveNote,
} from './Sentence.tsx';
import type { StyleProps } from './Start.tsx';
import { STARTS, startDef } from './starts.ts';
import { useStart } from './store.ts';

const HEADS = ['No.', 'Project', 'Folder', 'Branch', 'Language', 'Last change', 'Opens in'];

function LRow({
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
      className={`mst-lr-item is-hue ${lit ? 'is-lit' : ''} ${gone ? 'is-gone' : ''}`}
      style={hue}
      onPointerEnter={() => !quiet && lightRow(i, p.id)}
    >
      <button
        type="button"
        className="mst-lr"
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
                {String(b)}
              </>
            )}
          </Fact>
        </span>
        <span className="mst-lg">
          {p.state === 'missing' ? (
            <span className="mst-gone-note">Not there now</span>
          ) : (
            <Fact value={p.facts.lang}>{(l) => String(l)}</Fact>
          )}
        </span>
        <span className="mst-ago">{ago === undefined ? <Unknown /> : (ago ?? '')}</span>
        <span className="mst-ide">
          <Fact value={p.facts.ide}>{(id) => <Fits ide={String(id)} />}</Fact>
        </span>
      </button>
      {lit && !quiet && !gone ? <RemoveNote p={p} /> : null}
    </li>
  );
}

/** The next line of the ledger: write the next project there. */
function NextLine({ n, parent, home }: { n: number; parent: string | null; home: string | null }) {
  const mode = useStart((s) => s.mode);
  const line = useStart((s) => s.line);
  const url = useStart((s) => s.url);
  const name = useStart((s) => s.name);
  const newName = useStart((s) => s.newName);
  const startId = useStart((s) => s.startId);
  const clone = useStart((s) => s.clone);
  const say = useStart((s) => s.say);
  const start = startDef(startId);
  const hue = useHue(mode === 'new' ? start.ide : 'home');
  const input = useRef<HTMLInputElement | null>(null);
  const value = mode === 'clone' ? url : mode === 'new' ? newName : line;
  const typedName = mode === 'new' && newName.trim() !== '';
  const urlOk = isRemoteUrl(url.trim());
  const nameOk = isCloneName(name);
  const hint = cloneHint(url, name, parent);
  const go = () => {
    if (mode === 'clone') void getProject(parent);
    else if (mode === 'new') void makeProject(parent);
    // A short name that could still become an address ("git"): ↩ makes it the name of a new project.
    else if (isFolderName(line.trim())) useStart.setState({ mode: 'new', newName: line });
  };

  // A form that the keys opened (⌘L, ⌘N) writes on this line.
  useEffect(() => {
    if (mode !== 'first') input.current?.focus();
  }, [mode]);

  if (clone) {
    // The project comes: its line fills in fact by fact; its rule is the thread of the progress.
    const words = sayWords(say, '');
    // After a clone, the folder that "Try again" uses.
    const into = shownParent(clone, parent);
    return (
      <>
        <li className="mst-lr-item is-coming is-hue" data-testid="moss-start-progress">
          <div className="mst-lr is-coming">
            <Pick n={n} dashed />
            <span className="mst-nm">{clone.name}</span>
            <span className="mst-wh" title={into ?? undefined}>
              {into ? shortFolder(into, home) : ''}
            </span>
            <span className="mst-br">
              <Unknown wide />
            </span>
            <span>
              <Unknown wide />
            </span>
            <span>
              <Unknown wide />
            </span>
            <span>
              <Unknown wide />
            </span>
            <ProgressThread clone={clone} />
          </div>
        </li>
        <li className="mst-lr-sub">
          <span />
          <span className="mst-lr-git">
            <span className="mst-lr-from">
              from <b className="mst-addr">{clone.url}</b>
              {isPlainAddress(clone.url) ? <PlainTag /> : null}
              {clone.said && !clone.done ? (
                <span className="mst-lr-said">
                  <StartIcon name="check" size={12} weight={1.8} />
                  Rumi said yes
                </span>
              ) : say.kind !== 'rest' ? (
                <span className={`mst-lr-said ${words.tone}`} data-testid="moss-start-say">
                  <StartIcon name={words.icon} size={12} />
                  {words.words}
                </span>
              ) : null}
            </span>
            <GitLines lines={clone.lines} max={2} />
          </span>
          <span className="mst-lr-side">
            {clone.done ? (
              <>
                <button
                  type="button"
                  className="mst-btnq is-small"
                  onClick={go}
                  disabled={!urlOk || !nameOk || !into}
                  data-testid="moss-start-go"
                >
                  Try again <Kbd>↩</Kbd>
                </button>
                <button
                  type="button"
                  className="mst-btnq is-small"
                  onClick={() => setMode('first')}
                  data-testid="moss-start-cancel"
                >
                  Back <Kbd>Esc</Kbd>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="mst-btnq is-small"
                onClick={() => void stopClone()}
                disabled={!clone.said || clone.stopping}
                data-testid="moss-start-stop"
              >
                {clone.stopping ? 'Stopping' : 'Stop'} <Kbd>Esc</Kbd>
              </button>
            )}
          </span>
        </li>
      </>
    );
  }

  const field = mode === 'clone' ? 'url' : mode === 'new' ? 'name' : 'line';
  const placeholder =
    mode === 'clone'
      ? 'Paste the address of a project'
      : mode === 'new'
        ? 'Name the new project'
        : 'Paste an address, or name a new project';
  const tail =
    mode === 'first' && looksLikePath(line)
      ? 'A folder: ⌘O opens the folder chooser'
      : mode === 'clone'
        ? '↩ gets it'
        : mode === 'new'
          ? '↩ makes it'
          : '↩ when it is right';
  return (
    <>
      <li
        className={`mst-lr-item is-next is-hue ${typedName ? 'is-typed' : ''} is-${mode}`}
        style={hue}
        data-mst-next
      >
        <div className="mst-lr is-next">
          <Pick n={n} dashed />
          <input
            ref={input}
            className={`mst-next-field ${mode === 'clone' ? 'is-addr' : ''}`}
            value={value}
            placeholder={placeholder}
            aria-label="The next project: paste an address, or name a new project"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            disabled={say.kind === 'waiting'}
            onChange={(e) => typeLine(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                go();
              }
            }}
            data-mst-field={field}
            data-testid="moss-start-next"
          />
          {typedName ? (
            <>
              <span className="mst-wh" title={parent ?? undefined}>
                {parent ? shortFolder(parent, home) : ''}
              </span>
              <span className="mst-br">
                <StartIcon name="branch" size={12} />
                main
              </span>
              <span key={start.id} className="mst-lgv">
                {start.lang || '–'}
              </span>
              <span className="mst-ago">new</span>
              <span key={`${start.id}:ide`} className="mst-ide">
                <Fits ide={start.ide} />
              </span>
            </>
          ) : (
            <span className="mst-tail">{tail}</span>
          )}
        </div>
      </li>
      {mode === 'clone' ? (
        <li className="mst-lr-sub is-form">
          <span />
          <span className="mst-lr-form">
            {urlOk && isPlainAddress(url) ? <PlainTag /> : null}
            <span>
              into <FolderBlank parent={parent} home={home} disabled={say.kind === 'waiting'} />
            </span>
            <span>
              as{' '}
              <Blank
                field="cname"
                value={name}
                onChange={setCloneName}
                label="The name of the new folder"
                placeholder="a name"
                disabled={say.kind === 'waiting'}
                bad={name.trim() !== '' && !nameOk}
                onEnter={go}
              />
            </span>
            <SayLine
              rest={hint ?? 'Rumi asks you first.'}
              only={['clone', 'choose']}
              className={hint && url.trim() ? 'is-hint' : ''}
            />
          </span>
          <span className="mst-lr-side">
            <button
              type="button"
              className="mst-btnp is-small"
              onClick={go}
              disabled={!urlOk || !nameOk || !parent || say.kind === 'waiting'}
              data-testid="moss-start-go"
            >
              Get {name.trim() || 'it'} <Kbd>↩</Kbd>
            </button>
            <button
              type="button"
              className="mst-btnq is-small"
              onClick={() => setMode('first')}
              disabled={say.kind === 'waiting'}
              data-testid="moss-start-cancel"
            >
              Cancel <Kbd>Esc</Kbd>
            </button>
          </span>
        </li>
      ) : null}
      {mode === 'new' ? <StartsBox /> : null}
    </>
  );
}

/** The starts of a new project, as lines under the new line. */
function StartsBox() {
  const startId = useStart((s) => s.startId);
  return (
    <li className="mst-lstarts">
      <p className="mst-capline mst-lstarts-head">
        <span className="mst-cap">
          <b>A new project · start from</b>
        </span>
        <span className="tw-key">{STARTS.length}</span>
        <span className="mst-cap mst-end">↑ ↓ to choose</span>
      </p>
      <fieldset className="mst-lstarts-list">
        <legend className="sr-only">Start from</legend>
        {STARTS.map((x, i) => (
          <LStart key={x.id} id={x.id} letter={String.fromCharCode(97 + i)} on={x.id === startId} />
        ))}
      </fieldset>
    </li>
  );
}

function LStart({ id, letter, on }: { id: string; letter: string; on: boolean }) {
  const x = startDef(id);
  const hue = useHue(x.ide);
  return (
    <label
      className={`mst-lstart is-hue ${on ? 'is-lit' : ''}`}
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
      <Pick n={letter} on={on} />
      <span className="mst-sn">
        {x.name}
        {x.lang ? <small> · {x.lang}</small> : null}
      </span>
      <span className="mst-sw">{x.what}</span>
      <Fits ide={x.ide} />
    </label>
  );
}

function MakeRow({ parent, home }: { parent: string | null; home: string | null }) {
  const name = useStart((s) => s.newName);
  const startId = useStart((s) => s.startId);
  const say = useStart((s) => s.say);
  const start = startDef(startId);
  const hue = useHue(start.ide);
  const ok = isFolderName(name.trim()) && parent !== null;
  const words = sayWords(say, '');
  return (
    <div className="mst-l-make is-hue" style={hue}>
      <button
        type="button"
        className="mst-btnp"
        onClick={() => void makeProject(parent)}
        disabled={!ok || say.kind === 'waiting'}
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
          {name.trim() && !isFolderName(name.trim()) ? (
            'Give the project a name with letters, digits, ".", "-" or "_".'
          ) : !parent ? (
            'Choose the folder for the project.'
          ) : (
            <>
              Git starts in <code>{shortPlace(parent, name.trim() || '…', home)}</code>. Rumi asks
              you first. It opens in <b>{ideDef(start.ide).name}</b>.
            </>
          )}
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
  );
}

function Foot() {
  return (
    <div className="mst-l-foot">
      <button
        type="button"
        className="mst-btnq"
        onClick={() => void openFolder()}
        data-testid="moss-start-open"
      >
        <StartIcon name="folder" size={13} />
        Open a folder <Kbd>⌘O</Kbd>
      </button>
      <button
        type="button"
        className="mst-btnq"
        onClick={() => setMode('clone')}
        data-testid="moss-start-get"
      >
        <StartIcon name="link" size={13} />
        Get from an address <Kbd>⌘L</Kbd>
      </button>
      <button
        type="button"
        className="mst-btnq"
        onClick={() => setMode('new')}
        data-testid="moss-start-new"
      >
        <StartIcon name="plus" size={13} />
        New project <Kbd>⌘N</Kbd>
      </button>
      <SayLine only={['open']} className="mst-l-say" />
    </div>
  );
}

// ---- The thread of a chosen start, at the right of the ledger -------------------------------------------------

function measureLedger(root: HTMLElement): { pts: Point[]; ide: string; key: string } | null {
  const s = useStart.getState();
  if (s.mode !== 'new') return null;
  const col = boxOf(root.querySelector('.mst-l-col'), root);
  const row = boxOf(root.querySelector(`[data-mst-start="${s.startId}"]`), root);
  const next = boxOf(root.querySelector('[data-mst-next] .mst-lr'), root);
  const body = boxOf(root.querySelector('.mst-body'), root);
  if (!col || !row || !next || !body) return null;
  if (row.y + row.h > body.y + body.h || next.y < body.y) return null;
  const rx = Math.round(col.x + col.w) + 0.5;
  const ys = Math.round(row.y + row.h / 2) + 0.5;
  const yl = Math.round(next.y + next.h / 2) + 0.5;
  return {
    key: `start:${s.startId}`,
    ide: startDef(s.startId).ide,
    pts: [
      [rx + 9, ys],
      [rx + 40, ys],
      [rx + 40, yl],
      [rx + 10, yl],
    ],
  };
}

function LedgerThreads({ frame, layout }: { frame: StyleProps['frame']; layout: string }) {
  const drawn = useMeasure(frame, measureLedger, layout);
  return (
    <svg className="tw-threads mst-threads" aria-hidden>
      {drawn ? <Thread key={drawn.key} pts={drawn.pts} ide={drawn.ide} /> : null}
    </svg>
  );
}

export function Ledger({ projects, home, parent, frame, failed }: StyleProps) {
  const mode = useStart((s) => s.mode);
  const lit = useStart((s) => s.lit);
  const gone = useStart((s) => s.gone);
  const startId = useStart((s) => s.startId);
  const newName = useStart((s) => s.newName);
  const quiet = mode !== 'first';
  const layout = `${mode}|${startId}|${newName.trim() !== ''}|${projects?.length ?? 0}`;
  return (
    <div className={`mst-l is-${mode}`}>
      <div className="mst-l-col" data-mst-measure>
        <p className="mst-capline mst-l-cap">
          <span className="mst-cap">
            <b>Projects</b>
          </span>
          {projects ? <span className="tw-key">{projects.length}</span> : null}
          <span className="mst-cap mst-end">Rumi knows these</span>
        </p>
        <div className="mst-ledger">
          <div className="mst-lr is-heads" aria-hidden>
            {HEADS.map((h) => (
              <span key={h}>{h}</span>
            ))}
          </div>
          <ListState projects={projects} failed={failed} />
          <ul className="mst-lrows">
            {projects?.map((p, i) => (
              <LRow
                key={p.id}
                p={p}
                i={i}
                lit={i === lit && !quiet}
                home={home}
                gone={gone.includes(p.id)}
                quiet={quiet}
              />
            ))}
            <NextLine n={(projects?.length ?? 0) + 1} parent={parent} home={home} />
          </ul>
        </div>
        {mode === 'new' ? <MakeRow parent={parent} home={home} /> : <Foot />}
      </div>
      <LedgerThreads frame={frame} layout={layout} />
    </div>
  );
}

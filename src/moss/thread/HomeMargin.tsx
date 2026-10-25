/**
 * Moss Home, the layout "Margin": restraint. One column with generous
 * margins, hairline rules, fine mono captions and a tight type scale
 * (21 / 17 / 15 / 13 px); no card and no large type.
 *
 * - The answer is one typeset line: "Best fit · Atman — the reason." with a
 *   quiet Open and its key, and the three keys of the IDE under it. The lit
 *   line is the only soft layer of the page: a little raised, a faint glow
 *   of its hue, a short stitch of the hue at its left side.
 * - The other IDEs as one quiet line ("Or open in"); in a repo that mixes
 *   languages, its parts as quiet entries in one row, then the IDE that is
 *   left ("Also").
 * - The facts as one line; the project as a calm list (name, kind, files,
 *   size, last change) in groups; the folders that Rumi does not read as a
 *   hatched row; one plain sentence for why one IDE, or why parts.
 * - The tools as one quiet line, each with its ⓘ; then Your VS Code and the
 *   env doctor.
 * - The hue only on the lit line (its mark, stitch and glow), on the outline
 *   and on its tag; everything else is ink. At rest the best fit is lit and
 *   its rows have only the outline and its tag. The pointer or the focus on
 *   an entry gives it the soft layer, numbers its rows 70 ms apart, then a
 *   thread draws itself in the left margin from the outline to the entry.
 */
import { type CSSProperties, Fragment, type ReactNode } from 'react';
import { Glyph } from '../../ui/icons.tsx';
import { IDES, type IdeId, ideDef } from '../ides.ts';
import { openRoom } from '../moss.ts';
import { useCode } from '../store.ts';
import type { ThreadMode } from '../themes.ts';
import { Icon, Mark, TOOLS } from './art.tsx';
import {
  EnvelopeTag,
  envWords,
  HomeThread,
  idesInWords,
  lightOn,
  OpenIde,
  TOOL_ACTIONS,
  useVsCodeWords,
} from './HomeParts.tsx';
import {
  count,
  groupFiles,
  lastChange,
  type Part,
  type Row,
  type RowGroup,
  sizeText,
} from './homeModel.ts';
import type { HomeData, HomeViewProps } from './homeView.ts';
import { InfoButton } from './Info.tsx';
import { hueVars, Keycaps, Pick } from './parts.tsx';

const order = (i: number) => ({ '--i': i }) as CSSProperties;
const lowerFirst = (s: string) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);

export function MarginHome({ data, mode, lit, picking, onPoint, onOpenRow }: HomeViewProps) {
  const best = data.best;
  const parts = data.shape?.parts ?? [];
  const split = parts.length > 0;
  const others = IDES.map((d) => d.id).filter(
    (id) => id !== best && !parts.some((p) => p.ide === id),
  );
  const litGroup = data.groups.find((g) => g.ide === lit) ?? null;
  const key = `${data.state}|${lit}|${picking}|${data.groups.map((g) => g.rows.length).join(',')}`;
  return (
    <>
      <section
        className="tw-margin-sec tw-margin-answer"
        style={order(0)}
        aria-label="The IDE for the project"
        data-tw-anchor="home-via"
      >
        {best ? (
          <AnswerLine
            id={best}
            data={data}
            lit={lit === best}
            split={split}
            mode={mode}
            onPoint={onPoint}
          />
        ) : (
          <p className="tw-margin-calm" role="status">
            {data.calm}
          </p>
        )}
        {split ? (
          <>
            <p className="tw-margin-cap is-parts">Parts in other languages</p>
            <div className="tw-margin-parts">
              {parts.map((p) => (
                <PartEntry key={p.ide} part={p} lit={lit === p.ide} mode={mode} onPoint={onPoint} />
              ))}
            </div>
          </>
        ) : null}
        {others.length > 0 ? (
          <OthersLine
            label={split ? 'Also' : best ? 'Or open in' : 'Open'}
            ids={others}
            notes={data.notes}
            mode={mode}
          />
        ) : null}
      </section>
      <section className="tw-margin-sec tw-margin-facts" style={order(1)} aria-label="Facts">
        <FactsLine data={data} />
      </section>
      <section
        className="tw-margin-sec tw-margin-project"
        style={order(2)}
        aria-label={`The project: ${data.repoName}`}
        data-testid="moss-home-project"
      >
        <ProjectList data={data} lit={lit} picking={picking} mode={mode} onOpenRow={onOpenRow} />
      </section>
      <section className="tw-margin-sec tw-margin-tools" style={order(3)} aria-label="Tools">
        <ToolsLine lit={lit} />
        <LinksLine repoName={data.repoName} />
      </section>
      <HomeThread
        lit={picking && litGroup ? lit : null}
        count={litGroup?.rows.length ?? 0}
        mode={mode}
        route="margin"
        layout={key}
      />
    </>
  );
}

/** The answer: the IDE for the whole project, in one typeset line. */
function AnswerLine({
  id,
  data,
  lit,
  split,
  mode,
  onPoint,
}: {
  id: IdeId;
  data: HomeData;
  lit: boolean;
  split: boolean;
  mode: ThreadMode;
  onPoint: (id: IdeId | null) => void;
}) {
  const def = ideDef(id);
  return (
    <article
      className={`tw-margin-line ${lit ? 'is-lit' : ''}`}
      style={hueVars(id, mode)}
      aria-label={`Best fit for ${split ? 'the project' : 'the whole project'}: ${def.name}. ${data.reason}`}
      data-testid="moss-home-hero"
      {...lightOn(id, onPoint)}
    >
      <span className="tw-margin-bf">Best fit</span>
      <span className="tw-margin-mk" aria-hidden>
        <Mark id={id} size={18} />
      </span>
      <h2 className="tw-margin-t">
        {def.name}
        <span>— {data.reason}</span>
      </h2>
      <OpenIde id={id} withKey />
      <span className="tw-margin-sub">
        <Keycaps keys={def.keys.slice(0, 3)} />
      </span>
      <span className="tw-home-end is-left" data-tw-anchor={`home-end-${id}`} />
    </article>
  );
}

/** A part in another language: its IDE, its folders, its language and share, and Open. */
function PartEntry({
  part,
  lit,
  mode,
  onPoint,
}: {
  part: Part;
  lit: boolean;
  mode: ThreadMode;
  onPoint: (id: IdeId | null) => void;
}) {
  const def = ideDef(part.ide);
  return (
    <article
      className={`tw-margin-part ${lit ? 'is-lit' : ''}`}
      style={hueVars(part.ide, mode)}
      aria-label={`${def.name} for ${part.lang}, ${Math.round(part.share * 100)}% of the code: ${part.folders.join(', ')}`}
      data-testid={`moss-home-part-${part.ide}`}
      {...lightOn(part.ide, onPoint)}
    >
      <span className="tw-margin-mk" aria-hidden>
        <Mark id={part.ide} size={15} />
      </span>
      <h3 className="tw-margin-pn">{def.name}</h3>
      <span className="tw-margin-pf">
        {part.folders.map((f) => `${f}/`).join(' ')}
        <small>
          {part.lang} · {Math.round(part.share * 100)}%
        </small>
      </span>
      <OpenIde id={part.ide} withKey />
      <span className="tw-home-end is-left" data-tw-anchor={`home-end-${part.ide}`} />
    </article>
  );
}

/** The IDEs that are left, as one quiet line: each one opens its IDE. */
function OthersLine({
  label,
  ids,
  notes,
  mode,
}: {
  label: string;
  ids: readonly IdeId[];
  notes: Readonly<Record<string, string>>;
  mode: ThreadMode;
}) {
  return (
    <p className="tw-margin-others">
      <span className="tw-margin-cap">{label}</span>
      {ids.map((id, i) => {
        const def = ideDef(id);
        const note = notes[id] ?? '';
        return (
          <Fragment key={id}>
            {i > 0 ? (
              <em className="tw-margin-dot" aria-hidden>
                ·
              </em>
            ) : null}
            <button
              type="button"
              className="tw-margin-other"
              style={hueVars(id, mode)}
              onClick={() => openRoom(id)}
              aria-label={`Open ${def.name}: ${def.way}${note ? `. ${note}` : ''}`}
              title={def.way}
              data-testid={`moss-open-${id}`}
            >
              <Mark id={id} size={13} />
              <b>{def.name}</b>
              {note ? <i>{lowerFirst(note)}</i> : null}
            </button>
          </Fragment>
        );
      })}
    </p>
  );
}

/** The facts that matter, set as one line. */
function FactsLine({ data }: { data: HomeData }) {
  const f = data.facts;
  const main = data.shape?.main?.lang ?? null;
  const langs = main ? [main, ...(data.shape?.parts.map((p) => p.lang) ?? [])] : [];
  const commits = f.commits;
  return (
    <p className="tw-margin-factsl">
      <span title={f.language?.sub || undefined}>
        <span className="tw-margin-fl">{langs.length > 1 ? 'Languages' : 'Language'}</span>
        <span className="tw-margin-fv">
          {langs.length > 0 ? langs.join(', ') : (f.language?.big ?? '–')}
        </span>
      </span>
      <span
        title={f.notRead > 0 ? `${count(f.notRead, 'folder')} that Moss does not read` : undefined}
      >
        <span className="tw-margin-fl">Files</span>
        <span className="tw-margin-fv">
          {f.files === null ? '–' : f.files.toLocaleString('en-US')}
        </span>
      </span>
      <span title={f.largest ?? undefined}>
        <span className="tw-margin-fl">Size</span>
        <span className="tw-margin-fv">{f.bytes === null ? '–' : sizeText(f.bytes)}</span>
      </span>
      <span title={commits?.last ?? undefined}>
        <span className="tw-margin-fl">Last {data.weekLabels.length || 12} weeks</span>
        <span className="tw-margin-fv">{commits ? `${commits.total} commits` : '–'}</span>
      </span>
      <span>
        <span className="tw-margin-fl">Branch</span>
        <span className="tw-margin-fv is-mono">{f.branch ?? '–'}</span>
      </span>
    </p>
  );
}

/** The project as a calm list, in groups, with the outline around the rows of the lit IDE. */
function ProjectList({
  data,
  lit,
  picking,
  mode,
  onOpenRow,
}: {
  data: HomeData;
  lit: IdeId | null;
  picking: boolean;
  mode: ThreadMode;
  onOpenRow: (row: Row, ide: IdeId) => void;
}) {
  const split = (data.shape?.parts.length ?? 0) > 0;
  const total = data.groups.reduce((n, g) => n + g.rows.length, 0);
  const items: ReactNode[] = [];
  let line = 1;
  let env: { from: number; to: number; group: RowGroup } | null = null;
  const who = (g: RowGroup) => (g.part ? g.part.lang : split ? 'The project' : 'The whole project');
  for (const g of data.groups) {
    const on = g.ide === lit;
    const from = line;
    items.push(
      <p
        key={`grp:${g.ide}`}
        className={`tw-margin-grow ${on ? 'is-on' : ''}`}
        style={{ gridRow: line++ }}
      >
        <Mark id={g.ide} size={11} />
        {who(g)} · {ideDef(g.ide).name}
      </p>,
    );
    g.rows.forEach((r, i) => {
      items.push(
        <MarginRow
          key={r.key}
          row={r}
          ide={g.ide}
          line={line++}
          pick={on && picking ? i : -1}
          mode={mode}
          onOpen={onOpenRow}
        />,
      );
    });
    if (on) env = { from, to: line, group: g };
  }
  if (data.skipped.length > 0) {
    items.push(
      <p key="grp:skip" className="tw-margin-grow" style={{ gridRow: line++ }}>
        Not read
      </p>,
      <div
        key="skip"
        className="tw-margin-row is-skipped"
        style={{ gridRow: line++ }}
        role="img"
        aria-label={`${data.skipped.join(', ')}: not read. Moss does not read folders of tools and downloads.`}
        title="Moss does not read folders of tools and downloads."
      >
        <span className="tw-margin-slot" />
        <span className="tw-margin-nm">
          <Icon name="folder" size={13} />
          <span className="tw-margin-nmtext">{data.skipped.join(' · ')}</span>
        </span>
        <span className="tw-margin-k">
          {data.skipped.length === 1 ? 'tool folder, skipped' : 'tool folders, skipped'}
        </span>
        <span className="tw-margin-n">–</span>
        <span className="tw-margin-n">–</span>
        <span className="tw-margin-n">–</span>
      </div>,
    );
  }
  const envelope = env as { from: number; to: number; group: RowGroup } | null;
  const files = envelope ? groupFiles(envelope.group) : 0;
  return (
    <>
      <div className="tw-margin-listhead">
        <span className="tw-margin-cap">
          <b>The project</b> · {data.repoName}
        </span>
        {total > 0 ? <span className="tw-key">{total}</span> : null}
      </div>
      {data.state === 'ready' ? (
        <div className="tw-margin-list">
          {items}
          {envelope && lit ? (
            <div
              key={`env:${lit}`}
              className="tw-home-env is-fine"
              style={
                {
                  gridRow: `${envelope.from} / ${envelope.to}`,
                  ...hueVars(lit, mode),
                  '--count': picking ? envelope.group.rows.length : 0,
                } as CSSProperties
              }
              aria-hidden
            >
              <EnvelopeTag
                ide={lit}
                text={`${who(envelope.group)} · ${ideDef(lit).name}${picking ? ` · ${envelope.group.rows.length}` : ''} · ${count(files, 'file')}`}
              />
              <span className="tw-home-knob is-left-low" data-tw-anchor="home-knob" />
            </div>
          ) : null}
        </div>
      ) : (
        <p className="tw-margin-calm" role="status">
          {data.calm}
        </p>
      )}
      {data.why && data.state === 'ready' ? (
        <p className="tw-margin-why">
          <b>{data.why.title}:</b> {data.why.text}
        </p>
      ) : null}
    </>
  );
}

/** A row of the list: a folder or a file, what is in it, its files, its size and its last change. */
function MarginRow({
  row,
  ide,
  line,
  pick,
  mode,
  onOpen,
}: {
  row: Row;
  ide: IdeId;
  line: number;
  pick: number;
  mode: ThreadMode;
  onOpen: (row: Row, ide: IdeId) => void;
}) {
  const def = ideDef(ide);
  const change = lastChange(row.weeks);
  return (
    <button
      type="button"
      className={`tw-margin-row ${pick >= 0 ? 'is-picked' : ''}`}
      style={{ gridRow: line, ...hueVars(ide, mode), '--n': Math.max(0, pick) } as CSSProperties}
      onClick={() => onOpen(row, ide)}
      aria-label={`${row.name}: ${[row.what, count(row.files, 'file'), sizeText(row.bytes), change ? `last change ${change}` : null].filter(Boolean).join(', ')}. Open it in ${def.name}.`}
      title={`Open ${row.name} in ${def.name}`}
      data-testid={`moss-home-row-${row.key}`}
    >
      <span className="tw-margin-slot">
        {pick >= 0 ? <Pick n={pick + 1} /> : <i className="tw-margin-dotmark" />}
      </span>
      <span className="tw-margin-nm">
        <Icon name={row.kind === 'file' ? 'files' : 'folder'} size={13} />
        <span className="tw-margin-nmtext">{row.name}</span>
      </span>
      <span className="tw-margin-k">{row.what}</span>
      <span className="tw-margin-n">{count(row.files, 'file')}</span>
      <span className="tw-margin-n">{sizeText(row.bytes)}</span>
      <span className="tw-margin-n">{change ?? '–'}</span>
    </button>
  );
}

/** The tools of Moss as one quiet line, each with its ⓘ; the tools of the lit IDE in full ink. */
function ToolsLine({ lit }: { lit: IdeId | null }) {
  return (
    <nav className="tw-margin-toolsl" aria-label="The tools of Moss">
      <span className="tw-margin-cap">Tools</span>
      {TOOLS.map((t) => {
        const act = TOOL_ACTIONS[t.id];
        const dim = lit !== null && !t.ides.includes(lit);
        return (
          <span key={t.id} className={`tw-margin-ti ${dim ? 'is-dim' : ''}`}>
            <button
              type="button"
              className="tw-margin-tool"
              onClick={act?.run}
              title={`${t.name}: in ${idesInWords(t.ides, true)}. ${act?.what ?? ''}`}
              aria-label={`${t.name}, in ${idesInWords(t.ides, true)}. ${act?.what ?? ''}`}
              data-testid={`moss-home-tool-${t.id}`}
            >
              {t.name}
            </button>
            <InfoButton tool={t.id} className="tw-margin-info" />
          </span>
        );
      })}
    </nav>
  );
}

/** What else is on this computer: Your VS Code and the env doctor. */
function LinksLine({ repoName }: { repoName: string }) {
  const vscode = useVsCodeWords();
  return (
    <p className="tw-margin-linksl">
      <span className="tw-margin-cap">On this computer</span>
      <button
        type="button"
        className="tw-margin-link"
        onClick={() => openRoom('vscode')}
        title={vscode.title}
        data-testid="moss-open-vscode"
      >
        <Glyph name="code" size={14} />
        Your VS Code
        <Icon name="chev" size={11} />
      </button>
      <button
        type="button"
        className="tw-margin-link"
        onClick={() => useCode.setState({ sheet: 'env' })}
        title={envWords(repoName)}
        data-testid="moss-home-env"
      >
        <Glyph name="pulse" size={14} />
        Env doctor
        <Icon name="chev" size={11} />
      </button>
    </p>
  );
}

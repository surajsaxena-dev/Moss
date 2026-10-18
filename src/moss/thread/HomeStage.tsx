/**
 * Moss Home, the layout "Stage": where you work on the left, what you work
 * on on the right.
 *
 * - The stage: the IDE for the whole project, large, with a picture of its
 *   layout, the reason in one line, its way of work, three keys and Open.
 * - Under it, the other IDEs as quiet rows; or, in a repo that mixes
 *   languages, its parts (folders, language, share of the code, IDE).
 * - The project: its facts in a strip, then its rows (each top folder and,
 *   in a small repo, each file at the root) with what is in them, their
 *   files, their size, their commits of the last 12 weeks and the last
 *   change. The weeks show as bars, or as a woven line ("Stage + woven
 *   activity"). At the end, the folders that Rumi does not read, and why
 *   one IDE (or why parts).
 * - At rest, an envelope with a tag goes around the rows of the lit IDE.
 *   The pointer or the focus on a card lights it and numbers its rows, 70 ms
 *   apart; then a thread draws itself from the rows to the card.
 */
import { type CSSProperties, type ReactNode, useEffect, useRef } from 'react';
import { IDES, type IdeId, ideDef } from '../ides.ts';
import type { ThreadMode } from '../themes.ts';
import { Icon, Mark, Plan } from './art.tsx';
import {
  AlsoTiles,
  CalmCard,
  EnvelopeTag,
  HomeThread,
  IdeSet,
  lightOn,
  OpenIde,
  QuietPanel,
  QuietRow,
  revealLit,
  ToolsRow,
  WeekBars,
  WeekSpark,
  WovenLine,
} from './HomeParts.tsx';
import {
  groupFiles,
  groupLabel,
  lastChange,
  type Part,
  partWords,
  type Row,
  type RowGroup,
  sizeText,
} from './homeModel.ts';
import type { HomeData, HomeViewProps } from './homeView.ts';
import { hueVars, Keycaps, Pick } from './parts.tsx';

const order = (i: number) => ({ '--i': i }) as CSSProperties;

export function StageHome({
  data,
  mode,
  lit,
  picking,
  onPoint,
  onOpenRow,
  woven,
}: HomeViewProps & { woven: boolean }) {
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
      <div className={`tw-stage-ides ${split ? 'is-split' : ''}`} style={order(0)}>
        {best ? (
          <StageCard
            id={best}
            data={data}
            lit={lit === best}
            split={split}
            mode={mode}
            onPoint={onPoint}
          />
        ) : (
          <CalmCard text={data.calm} />
        )}
        {split ? (
          <PartsPanel
            parts={parts}
            groups={data.groups}
            others={others}
            notes={data.notes}
            lit={lit}
            mode={mode}
            onPoint={onPoint}
          />
        ) : (
          <QuietPanel ids={others} notes={data.notes} mode={mode} />
        )}
      </div>
      <Ledger
        data={data}
        lit={lit}
        picking={picking}
        mode={mode}
        woven={woven}
        onOpenRow={onOpenRow}
        style={order(1)}
      />
      <div className="tw-home-toolcell" style={order(2)}>
        <ToolsRow lit={lit} />
        <AlsoTiles repoName={data.repoName} />
      </div>
      <HomeThread
        lit={picking && litGroup ? lit : null}
        count={litGroup?.rows.length ?? 0}
        mode={mode}
        route="side"
        layout={key}
      />
    </>
  );
}

/** The stage: the IDE for the whole project. */
function StageCard({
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
  const keys = <Keycaps keys={def.keys.slice(0, 3)} />;
  const open = <OpenIde id={id} primary label={`Open ${def.name}`} />;
  return (
    <article
      className={`tw-stage-card is-best ${lit ? 'is-lit' : ''} ${split ? 'is-split' : ''}`}
      style={hueVars(id, mode)}
      aria-label={`${def.name}: the best fit for ${split ? 'the project' : 'the whole project'}`}
      data-testid="moss-home-hero"
      data-tw-card
      {...lightOn(id, onPoint)}
    >
      <div className="tw-stage-set">
        <IdeSet id={id} />
      </div>
      <p className="tw-stage-cap">Best fit for {split ? 'the project' : 'the whole project'}</p>
      <h2 className="tw-stage-name">
        <Mark id={id} size={split ? 26 : 30} />
        {def.name}
        <span className="tw-home-end" data-tw-anchor={`home-end-${id}`} />
      </h2>
      <p className="tw-stage-reason">{data.reason}</p>
      {split ? (
        <>
          {keys}
          <div className="tw-stage-foot">
            <p className="tw-stage-way">{def.way}</p>
            {open}
          </div>
        </>
      ) : (
        <>
          <p className="tw-stage-way">{def.way}</p>
          {keys}
          <div className="tw-stage-go">{open}</div>
        </>
      )}
    </article>
  );
}

/** The parts of a repo that mixes languages, and the IDEs that are left, quiet. */
function PartsPanel({
  parts,
  groups,
  others,
  notes,
  lit,
  mode,
  onPoint,
}: {
  parts: readonly Part[];
  groups: readonly RowGroup[];
  others: readonly IdeId[];
  notes: Readonly<Record<string, string>>;
  lit: IdeId | null;
  mode: ThreadMode;
  onPoint: (id: IdeId | null) => void;
}) {
  return (
    <section className="tw-panel tw-stage-parts" aria-label="Parts in other languages">
      <header className="tw-panel-head">
        <span className="tw-cap">
          <b>Parts in other languages</b>
        </span>
        <span className="tw-panel-tools">
          <span className="tw-key">{parts.length}</span>
        </span>
      </header>
      <div className="tw-stage-partlist tw-home-scroll">
        {parts.map((p) => {
          const def = ideDef(p.ide);
          const group = groups.find((g) => g.ide === p.ide);
          const files = group ? groupFiles(group) : p.code;
          return (
            <article
              key={p.ide}
              className={`tw-stage-part ${lit === p.ide ? 'is-lit' : ''}`}
              style={hueVars(p.ide, mode)}
              aria-label={`${def.name} for ${p.lang}: ${p.folders.join(', ')}`}
              data-testid={`moss-home-part-${p.ide}`}
              data-tw-card
              {...lightOn(p.ide, onPoint)}
            >
              <span className="tw-stage-mini" aria-hidden>
                <Plan id={p.ide} />
              </span>
              <span className="tw-stage-partwho">
                <span className="tw-cap">
                  {p.lang} · {Math.round(p.share * 100)}% of the code
                </span>
                <span className="tw-stage-partrow">
                  <h3 className="tw-stage-partname">
                    <Mark id={p.ide} size={19} />
                    {def.name}
                    <span className="tw-home-end" data-tw-anchor={`home-end-${p.ide}`} />
                  </h3>
                  <OpenIde id={p.ide} />
                </span>
                <span className="tw-stage-folders">{p.folders.map((f) => `${f}/`).join('  ')}</span>
                <span className="tw-stage-partwords">
                  {partWords(p, files)} · {def.way}
                </span>
              </span>
            </article>
          );
        })}
        {others.map((id) => (
          <QuietRow key={id} id={id} note={notes[id] ?? ''} mode={mode} />
        ))}
      </div>
    </section>
  );
}

/** The project: its facts, its rows and why one IDE. */
function Ledger({
  data,
  lit,
  picking,
  mode,
  woven,
  onOpenRow,
  style,
}: {
  data: HomeData;
  lit: IdeId | null;
  picking: boolean;
  mode: ThreadMode;
  woven: boolean;
  onOpenRow: (row: Row, ide: IdeId) => void;
  style: CSSProperties;
}) {
  const rows = data.groups.reduce((n, g) => n + g.rows.length, 0);
  const split = (data.shape?.parts.length ?? 0) > 0;
  const items: ReactNode[] = [];
  let line = 2;
  let env: { from: number; to: number; group: RowGroup } | null = null;
  let index = 0;
  for (const g of data.groups) {
    const on = g.ide === lit;
    const from = line;
    items.push(
      <p
        key={`grp:${g.ide}`}
        className={`tw-stage-grp ${on ? 'is-on' : ''}`}
        style={{ gridRow: line++, ...hueVars(g.ide, mode) }}
      >
        <Mark id={g.ide} size={12} />
        {groupLabel(g, split)}
      </p>,
    );
    g.rows.forEach((r, i) => {
      items.push(
        <RowView
          key={r.key}
          row={r}
          ide={g.ide}
          line={line++}
          index={index++}
          pick={on && picking ? i : -1}
          woven={woven}
          mode={mode}
          onOpen={onOpenRow}
        />,
      );
    });
    if (on) env = { from, to: line, group: g };
  }
  if (data.skipped.length > 0) {
    items.push(
      <p key="grp:skip" className="tw-stage-grp" style={{ gridRow: line++ }}>
        Not read · {data.skipped.length === 1 ? 'a tool folder' : 'tool folders'}
      </p>,
      <div
        key="skip"
        className="tw-stage-row is-skipped"
        style={{ gridRow: line++ }}
        role="img"
        aria-label={`${data.skipped.join(', ')}: not read. Rumi does not read folders of tools and downloads.`}
        title="Rumi does not read folders of tools and downloads."
      >
        <span className="tw-stage-eye">
          <i className="tw-stage-ring is-dashed" />
        </span>
        <span className="tw-stage-nm">
          <Icon name="folder" size={14} />
          <span className="tw-stage-nmtext">{data.skipped.join(' · ')}</span>
        </span>
        <span className="tw-stage-what">Moss does not read them</span>
        <span className="tw-stage-n">–</span>
        <span className="tw-stage-n">–</span>
        <span />
        <span className="tw-stage-ago">–</span>
      </div>,
    );
  }
  const envelope = env as { from: number; to: number; group: RowGroup } | null;
  const box = useRef<HTMLDivElement | null>(null);
  // A card lights: its rows come into view (the header of the columns stays over them).
  useEffect(() => {
    if (picking && lit) revealLit(box.current, 'y', 52);
  }, [picking, lit]);
  return (
    <section
      className="tw-panel tw-stage-ledger"
      style={style}
      aria-label={`The project: ${data.repoName}`}
      data-testid="moss-home-project"
    >
      <header className="tw-panel-head">
        <span className="tw-cap">
          <b>The project</b>
          <span className="tw-cap-meta"> · {data.repoName}</span>
        </span>
        {rows > 0 ? <span className="tw-key">{rows}</span> : null}
        <span className="tw-panel-tools tw-cap">
          Moss reads the names of the files, not their text
        </span>
      </header>
      <FactsStrip data={data} />
      {data.state === 'ready' ? (
        <div ref={box} className="tw-stage-rows tw-home-scroll">
          <div className="tw-stage-grid">
            <div className="tw-stage-row is-head" style={{ gridRow: 1 }} aria-hidden>
              <span />
              <span>Name</span>
              <span>What is in it</span>
              <span className="tw-stage-n">Files</span>
              <span className="tw-stage-n">Size</span>
              <span>Last 12 weeks</span>
              <span>Last change</span>
            </div>
            {items}
            {envelope && lit ? (
              <div
                key={`env:${lit}`}
                className="tw-home-env is-rows"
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
                  text={`${groupLabel(envelope.group, split)} · ${groupFiles(envelope.group)} ${groupFiles(envelope.group) === 1 ? 'file' : 'files'}`}
                />
                <span className="tw-home-knob is-left" data-tw-anchor="home-knob" />
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="tw-home-calm" role="status">
          <p>{data.calm}</p>
        </div>
      )}
      {data.why && data.state === 'ready' ? (
        <p className="tw-home-why">
          <span className="tw-home-why-i" aria-hidden>
            i
          </span>
          <span>
            <b>{data.why.title}:</b> {data.why.text}
          </span>
        </p>
      ) : null}
    </section>
  );
}

/** A row of the project: a folder or a file, what is in it, and its weeks. */
function RowView({
  row,
  ide,
  line,
  index,
  pick,
  woven,
  mode,
  onOpen,
}: {
  row: Row;
  ide: IdeId;
  line: number;
  /** Its place among all the rows (for the over and under of the woven line). */
  index: number;
  /** Its number among the picked rows (from 0), or -1. */
  pick: number;
  woven: boolean;
  mode: ThreadMode;
  onOpen: (row: Row, ide: IdeId) => void;
}) {
  const def = ideDef(ide);
  const change = lastChange(row.weeks);
  const facts = [
    row.what,
    `${row.files} ${row.files === 1 ? 'file' : 'files'}`,
    sizeText(row.bytes),
    change ? `last change ${change}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <button
      type="button"
      className={`tw-stage-row ${pick >= 0 ? 'is-picked' : ''}`}
      style={{ gridRow: line, ...hueVars(ide, mode), '--n': Math.max(0, pick) } as CSSProperties}
      onClick={() => onOpen(row, ide)}
      aria-label={`${row.name}: ${facts}. Open it in ${def.name}.`}
      title={`Open ${row.name} in ${def.name}`}
      data-testid={`moss-home-row-${row.key}`}
    >
      <span className="tw-stage-eye">
        {pick >= 0 ? <Pick n={pick + 1} /> : <i className="tw-stage-ring" />}
      </span>
      <span className="tw-stage-nm">
        <Icon name={row.kind === 'file' ? 'files' : 'folder'} size={14} />
        <span className="tw-stage-nmtext">{row.name}</span>
      </span>
      <span className="tw-stage-what">{row.what}</span>
      <span className="tw-stage-n">{row.files}</span>
      <span className="tw-stage-n">{sizeText(row.bytes)}</span>
      {row.weeks ? (
        woven ? (
          <WovenLine weeks={row.weeks} row={index} />
        ) : (
          <WeekBars weeks={row.weeks} />
        )
      ) : (
        <span className="tw-stage-noweeks" aria-hidden />
      )}
      <span className="tw-stage-ago">{change ?? '–'}</span>
    </button>
  );
}

/** The facts of the project in one strip: languages, files, size, the last 12 weeks and the branch. */
function FactsStrip({ data }: { data: HomeData }) {
  const f = data.facts;
  return (
    <div className="tw-stage-facts">
      <div className="tw-stage-fact is-lang">
        <span className="tw-cap">Languages</span>
        <p className="tw-stage-v">
          {f.language?.big ?? '–'}
          {f.language?.pct ? <small>{f.language.pct}</small> : null}
        </p>
        <p className="tw-stage-d">{f.language?.sub ?? ''}</p>
      </div>
      <div className="tw-stage-fact">
        <span className="tw-cap">Files</span>
        <p className="tw-stage-v">{f.files === null ? '–' : f.files.toLocaleString('en-US')}</p>
        <p className="tw-stage-d">
          {f.notRead === 0
            ? 'Each folder is read'
            : `${f.notRead} ${f.notRead === 1 ? 'folder' : 'folders'} not read`}
        </p>
      </div>
      <div className="tw-stage-fact">
        <span className="tw-cap">Size</span>
        <p className="tw-stage-v">{f.bytes === null ? '–' : sizeText(f.bytes)}</p>
        <p className="tw-stage-d">{f.largest ?? ''}</p>
      </div>
      <div className="tw-stage-fact">
        <span className="tw-cap">Last {data.weekLabels.length || 12} weeks</span>
        <p className="tw-stage-v">
          {f.commits ? (
            <>
              {f.commits.total}
              <small>commits</small>
              <WeekSpark
                weeks={f.commits.weeks}
                label={`Commits of the branch in each of the last ${f.commits.weeks.length} weeks`}
              />
            </>
          ) : (
            '–'
          )}
        </p>
        <p className="tw-stage-d">{f.commits?.last ?? ''}</p>
      </div>
      <div className="tw-stage-fact">
        <span className="tw-cap">Branch</span>
        <p className="tw-stage-v is-branch">
          {f.branch ? (
            <>
              <Icon name="branch" size={15} />
              {f.branch}
            </>
          ) : (
            '–'
          )}
        </p>
        <p className="tw-stage-d" />
      </div>
    </div>
  );
}

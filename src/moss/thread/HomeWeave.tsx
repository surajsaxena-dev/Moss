/**
 * Moss Home, the layout "Weave": the IDE is the beam on top, and the
 * project hangs from it as a cloth.
 *
 * - The beam: the IDE for the whole project (a plan of its layout, the
 *   reason in one line, its way of work, its main parts, its keys and Open),
 *   and the other IDEs as quiet rows; or, in a repo that mixes languages,
 *   its parts.
 * - The cloth: a warp thread for each top folder (and, in a small repo, each
 *   file at the root), a weft row for each of the last 12 weeks. A stitch
 *   crosses a thread in a week with commits, longer for more commits; the
 *   thread goes over one stitch and under the next. The hem counts the
 *   commits of each thread, the last column the commits of each week.
 * - At a glance: the languages, the files, the size, the last 12 weeks and
 *   the branch.
 * - At rest, an envelope with a tag goes around the threads of the lit IDE.
 *   The pointer or the focus on a card lights it, numbers its threads 70 ms
 *   apart and colors them; then a thread draws itself to the card.
 */
import { type CSSProperties, type ReactNode, useEffect, useRef } from 'react';
import { IDES, type IdeId, ideDef } from '../ides.ts';
import { openRoom } from '../moss.ts';
import type { ThreadMode } from '../themes.ts';
import { FEATURES, Icon, Mark, Plan } from './art.tsx';
import {
  AlsoTiles,
  CalmCard,
  EnvelopeTag,
  HomeThread,
  lightOn,
  OpenIde,
  QuietPanel,
  revealLit,
  ToolsRow,
  WeekSpark,
} from './HomeParts.tsx';
import {
  groupFiles,
  groupLabel,
  type Part,
  partWords,
  type Row,
  type RowGroup,
  sizeText,
  sumWeeks,
} from './homeModel.ts';
import type { HomeData, HomeViewProps } from './homeView.ts';
import { hueVars, Keycaps, Pick } from './parts.tsx';

const order = (i: number) => ({ '--i': i }) as CSSProperties;

export function WeaveHome({ data, mode, lit, picking, onPoint, onOpenRow }: HomeViewProps) {
  const best = data.best;
  const parts = data.shape?.parts ?? [];
  const split = parts.length > 0;
  const others = IDES.map((d) => d.id).filter(
    (id) => id !== best && !parts.some((p) => p.ide === id),
  );
  // With two parts, the one IDE that is left is a line in the beam; else the others are a panel.
  const inHero = split && others.length === 1 ? others : [];
  const litGroup = data.groups.find((g) => g.ide === lit) ?? null;
  const key = `${data.state}|${lit}|${picking}|${data.groups.map((g) => g.rows.length).join(',')}`;
  return (
    <>
      <div
        className={`tw-weave-beam ${split ? `is-split is-parts-${parts.length}` : ''}`}
        style={order(0)}
      >
        {best ? (
          <WeaveHero
            id={best}
            data={data}
            lit={lit === best}
            split={split}
            inHero={inHero}
            mode={mode}
            onPoint={onPoint}
          />
        ) : (
          <CalmCard text={data.calm} />
        )}
        {parts.map((p) => (
          <PartPlate
            key={p.ide}
            part={p}
            group={data.groups.find((g) => g.ide === p.ide) ?? null}
            lit={lit === p.ide}
            mode={mode}
            onPoint={onPoint}
          />
        ))}
        {inHero.length === 0 ? <QuietPanel ids={others} notes={data.notes} mode={mode} /> : null}
      </div>
      <Cloth
        data={data}
        lit={lit}
        picking={picking}
        mode={mode}
        onOpenRow={onOpenRow}
        style={order(1)}
      />
      <Glance data={data} style={order(2)} />
      <div className="tw-home-toolcell" style={order(3)}>
        <ToolsRow lit={lit} />
        <AlsoTiles repoName={data.repoName} />
      </div>
      <HomeThread
        lit={picking && litGroup ? lit : null}
        count={litGroup?.rows.length ?? 0}
        mode={mode}
        route={lit === best ? 'down' : 'up'}
        layout={key}
      />
    </>
  );
}

/** The IDE for the whole project: the hero of the beam. */
function WeaveHero({
  id,
  data,
  lit,
  split,
  inHero,
  mode,
  onPoint,
}: {
  id: IdeId;
  data: HomeData;
  lit: boolean;
  split: boolean;
  /** The IDEs that are left, as lines in the hero. */
  inHero: readonly IdeId[];
  mode: ThreadMode;
  onPoint: (id: IdeId | null) => void;
}) {
  const def = ideDef(id);
  return (
    <article
      className={`tw-weave-hero is-best ${lit ? 'is-lit' : ''} ${split ? 'is-split' : ''}`}
      style={hueVars(id, mode)}
      aria-label={`${def.name}: the best fit for ${split ? 'the project' : 'the whole project'}`}
      data-testid="moss-home-hero"
      {...lightOn(id, onPoint)}
    >
      <span className="tw-weave-plan" aria-hidden>
        <Plan id={id} />
      </span>
      <div className="tw-weave-who">
        <p className="tw-weave-cap">Best fit for {split ? 'the project' : 'the whole project'}</p>
        <h2 className="tw-weave-name">
          <Mark id={id} size={26} />
          {def.name}
        </h2>
        <p className="tw-weave-reason">{data.reason}</p>
        <p className="tw-weave-way">{def.way}</p>
        {split ? null : (
          <ul className="tw-weave-feats" aria-label={`The main parts of ${def.name}`}>
            {(FEATURES[id] ?? []).map(([icon, label]) => (
              <li key={label}>
                <Icon name={icon} size={13} />
                {label}
              </li>
            ))}
          </ul>
        )}
        {inHero.map((o) => (
          <button
            key={o}
            type="button"
            className="tw-weave-other"
            style={hueVars(o, mode)}
            onClick={(e) => {
              e.stopPropagation();
              openRoom(o);
            }}
            aria-label={`Open ${ideDef(o).name}: ${data.notes[o] ?? ideDef(o).way}`}
            data-testid={`moss-open-${o}`}
          >
            <Mark id={o} size={13} />
            <b>{ideDef(o).name}</b>
            <span>{(data.notes[o] ?? '').toLowerCase()}</span>
            <Icon name="chev" size={11} />
          </button>
        ))}
        <Keycaps keys={def.keys.slice(0, split ? 2 : 3)} />
      </div>
      <div className="tw-weave-act">
        <OpenIde id={id} primary label={`Open ${def.name}`} />
      </div>
      <span className="tw-home-end is-bottom" data-tw-anchor={`home-end-${id}`} />
    </article>
  );
}

/** A part of a repo that mixes languages: its folders, its language and its IDE. */
function PartPlate({
  part,
  group,
  lit,
  mode,
  onPoint,
}: {
  part: Part;
  group: RowGroup | null;
  lit: boolean;
  mode: ThreadMode;
  onPoint: (id: IdeId | null) => void;
}) {
  const def = ideDef(part.ide);
  return (
    <article
      className={`tw-weave-part ${lit ? 'is-lit' : ''}`}
      style={hueVars(part.ide, mode)}
      aria-label={`${def.name} for ${part.lang}: ${part.folders.join(', ')}`}
      data-testid={`moss-home-part-${part.ide}`}
      {...lightOn(part.ide, onPoint)}
    >
      <span className="tw-cap">
        Part · {part.lang} · {Math.round(part.share * 100)}% of the code
      </span>
      <h3 className="tw-weave-partname">
        <Mark id={part.ide} size={22} />
        {def.name}
      </h3>
      <p className="tw-weave-folders">{part.folders.map((f) => `${f}/`).join('  ')}</p>
      <p className="tw-weave-partwords">
        {partWords(part, group ? groupFiles(group) : part.code)}. {def.way}.
      </p>
      <div className="tw-weave-partfoot">
        <Keycaps keys={def.keys.slice(0, 2)} />
        <OpenIde id={part.ide} />
      </div>
      <span className="tw-home-end is-bottom-left" data-tw-anchor={`home-end-${part.ide}`} />
    </article>
  );
}

/** A warp thread of the cloth: a row of the project, in its column. */
interface Warp {
  row: Row;
  group: RowGroup;
  col: number;
  /** Its number among the picked threads (from 0), or -1. */
  pick: number;
  index: number;
}

/** The cloth: the threads of the project by the weeks. */
function Cloth({
  data,
  lit,
  picking,
  mode,
  onOpenRow,
  style,
}: {
  data: HomeData;
  lit: IdeId | null;
  picking: boolean;
  mode: ThreadMode;
  onOpenRow: (row: Row, ide: IdeId) => void;
  style: CSSProperties;
}) {
  const n = data.weekLabels.length || 12;
  const split = (data.shape?.parts.length ?? 0) > 0;
  const cols: string[] = ['var(--tw-weave-label)'];
  const warps: Warp[] = [];
  const spans: Array<{ group: RowGroup; from: number; to: number }> = [];
  let col = 2;
  data.groups.forEach((g, gi) => {
    if (gi > 0) {
      cols.push('var(--tw-weave-gap)');
      col++;
    }
    const from = col;
    const on = g.ide === lit && picking;
    g.rows.forEach((r, i) => {
      warps.push({ row: r, group: g, col, pick: on ? i : -1, index: warps.length });
      cols.push('minmax(var(--tw-weave-min), 1fr)');
      col++;
    });
    spans.push({ group: g, from, to: col });
  });
  let skipCol = 0;
  if (data.skipped.length > 0) {
    cols.push('var(--tw-weave-gap)');
    col++;
    skipCol = col;
    cols.push('minmax(var(--tw-weave-min), 0.9fr)');
    col++;
  }
  const allCol = col;
  cols.push('var(--tw-weave-all)');
  const hem = n + 3;
  const commits = data.facts.commits;
  const items: ReactNode[] = [];

  items.push(
    <span key="cap" className="tw-weave-rowcap" style={{ gridRow: 1, gridColumn: 1 }}>
      {split ? 'Parts' : ''}
    </span>,
    <span key="weekof" className="tw-weave-rowcap is-low" style={{ gridRow: 2, gridColumn: 1 }}>
      Week of
    </span>,
    <span key="hemcap" className="tw-weave-rowcap is-hem" style={{ gridRow: hem, gridColumn: 1 }}>
      Commits
    </span>,
    <span key="allcap" className="tw-weave-allcap" style={{ gridRow: 2, gridColumn: allCol }}>
      All
    </span>,
  );
  for (const s of spans) {
    items.push(
      <p
        key={`grp:${s.group.ide}`}
        className={`tw-weave-grp ${s.group.ide === lit ? 'is-on' : ''}`}
        style={{ gridRow: 1, gridColumn: `${s.from} / ${s.to}` }}
      >
        <Mark id={s.group.ide} size={12} />
        <span>{groupLabel(s.group, split).replace(/ · \d+$/, '')}</span>
      </p>,
    );
  }
  data.weekLabels.forEach((label, w) => {
    const now = w === n - 1;
    items.push(
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: one row for each week, in order
        key={`wk${w}`}
        className={`tw-weave-wk ${now ? 'is-now' : ''}`}
        style={{ gridRow: w + 3, gridColumn: 1 }}
      >
        {label}
      </span>,
    );
    const c = commits?.weeks[w];
    items.push(
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: one row for each week, in order
        key={`all${w}`}
        className={`tw-weave-sum ${c === null || c === undefined ? 'is-unknown' : ''}`}
        style={{ gridRow: w + 3, gridColumn: allCol }}
      >
        {c === null || c === undefined ? '–' : c === 0 ? '·' : c}
      </span>,
    );
  });
  for (const t of warps) {
    const def = ideDef(t.group.ide);
    const picked = t.pick >= 0;
    // The threads of the lit IDE keep its hue at rest; the picks come only on pointing.
    const inLit = t.group.ide === lit;
    const vars = { ...hueVars(t.group.ide, mode), '--n': Math.max(0, t.pick) } as CSSProperties;
    items.push(
      <button
        key={`head:${t.row.key}`}
        type="button"
        className={`tw-weave-head ${inLit ? 'is-lit' : ''} ${picked ? 'is-picked' : ''}`}
        style={{ gridRow: 2, gridColumn: t.col, ...vars }}
        onClick={() => onOpenRow(t.row, t.group.ide)}
        aria-label={`${t.row.name}: ${t.row.what}, ${t.row.files} ${t.row.files === 1 ? 'file' : 'files'}, ${sizeText(t.row.bytes)}. Open it in ${def.name}.`}
        title={`Open ${t.row.name} in ${def.name}`}
        data-testid={`moss-home-row-${t.row.key}`}
      >
        <span className="tw-weave-nm">{t.row.kind === 'root' ? 'root files' : t.row.name}</span>
        <span className="tw-weave-kd">{t.row.what}</span>
        <span className="tw-weave-kd">{sizeText(t.row.bytes)}</span>
        <span className="tw-weave-eye">
          {picked ? <Pick n={t.pick + 1} /> : <i className="tw-weave-ring" />}
        </span>
      </button>,
    );
    for (let w = 0; w < n; w++) {
      const c = t.row.weeks ? t.row.weeks[w] : null;
      const cls = [
        'tw-weave-cell',
        inLit ? 'is-lit' : '',
        picked ? 'is-picked' : '',
        (w + t.index) % 2 ? 'is-under' : '',
        w === n - 1 ? 'is-now' : '',
        c === null || c === undefined ? 'is-unknown' : '',
      ]
        .filter(Boolean)
        .join(' ');
      items.push(
        <span
          key={`c:${t.row.key}:${w}`}
          className={cls}
          style={{ gridRow: w + 3, gridColumn: t.col, ...vars }}
          aria-hidden
        >
          <i className="tw-weave-warp" />
          {c ? (
            <b
              className="tw-weave-stitch"
              style={{ '--w': `${12 + Math.min(c, 4) * 11}px` } as CSSProperties}
            />
          ) : null}
        </span>,
      );
    }
    const sum = t.row.weeks ? sumWeeks(t.row.weeks) : null;
    items.push(
      <span
        key={`hem:${t.row.key}`}
        className={`tw-weave-hem ${picked ? 'is-picked' : ''}`}
        style={{ gridRow: hem, gridColumn: t.col, ...vars }}
      >
        {sum ? `${sum.total}${sum.partial ? '+' : ''}` : '–'}
      </span>,
    );
  }
  if (skipCol) {
    items.push(
      <p key="grp:skip" className="tw-weave-grp" style={{ gridRow: 1, gridColumn: skipCol }}>
        <span>Not read</span>
      </p>,
      <span
        key="head:skip"
        className="tw-weave-head is-skipped"
        style={{ gridRow: 2, gridColumn: skipCol }}
        role="img"
        aria-label={`${data.skipped.join(', ')}: not read. Rumi does not read folders of tools and downloads.`}
        title="Rumi does not read folders of tools and downloads."
      >
        {data.skipped.slice(0, 3).map((s) => (
          <span key={s} className="tw-weave-nm">
            {s}
          </span>
        ))}
        {data.skipped.length > 3 ? (
          <span className="tw-weave-kd">+{data.skipped.length - 3} more</span>
        ) : null}
        <span className="tw-weave-kd">not read</span>
      </span>,
      <span
        key="cloth:skip"
        className="tw-weave-skip"
        style={{ gridRow: `3 / ${hem}`, gridColumn: skipCol }}
        aria-hidden
      />,
      <span
        key="hem:skip"
        className="tw-weave-hem is-skipped"
        style={{ gridRow: hem, gridColumn: skipCol }}
      >
        –
      </span>,
    );
  }
  items.push(
    <span
      key="hem:all"
      className="tw-weave-hem is-all"
      style={{ gridRow: hem, gridColumn: allCol }}
    >
      {commits?.total ?? '–'}
    </span>,
  );
  const span = spans.find((s) => s.group.ide === lit) ?? null;
  if (span && lit) {
    const files = groupFiles(span.group);
    items.push(
      <div
        key={`env:${lit}`}
        className="tw-home-env is-cloth"
        style={
          {
            gridRow: `1 / ${hem + 1}`,
            gridColumn: `${span.from} / ${span.to}`,
            ...hueVars(lit, mode),
            '--count': picking ? span.group.rows.length : 0,
          } as CSSProperties
        }
        aria-hidden
      >
        <EnvelopeTag
          ide={lit}
          text={`${span.group.part ? `${ideDef(lit).name} · ${span.group.rows.length}` : groupLabel(span.group, split)} · ${files} ${files === 1 ? 'file' : 'files'}`}
        />
        <span
          className={`tw-home-knob ${lit === data.best ? 'is-top' : 'is-right'}`}
          data-tw-anchor="home-knob"
        />
      </div>,
    );
  }
  const rows = data.groups.reduce((m, g) => m + g.rows.length, 0);
  const box = useRef<HTMLDivElement | null>(null);
  // A card lights: its threads come into view, when the cloth is wider than its panel.
  useEffect(() => {
    if (picking && lit) revealLit(box.current, 'x', 12);
  }, [picking, lit]);
  return (
    <section
      className="tw-panel tw-weave-cloth"
      style={style}
      aria-label={`Weave of ${data.repoName}: the last ${n} weeks`}
      data-testid="moss-home-project"
    >
      <header className="tw-panel-head" data-tw-anchor="home-via">
        <span className="tw-cap">
          <b>Weave</b>
          <span className="tw-cap-meta">
            {' '}
            · {data.repoName} · the last {n} weeks
          </span>
        </span>
        {rows > 0 ? <span className="tw-key">{rows}</span> : null}
        <span
          className="tw-panel-tools tw-weave-legend"
          role="img"
          aria-label="A short stitch: one commit in the week. A long stitch: four commits or more. A hatch: not read."
        >
          <span>
            <i className="is-one" />1 commit
          </span>
          <span>
            <i className="is-four" />4 or more
          </span>
          <span>
            <i className="is-hatch" />
            Not read
          </span>
        </span>
      </header>
      {data.state === 'ready' && warps.length > 0 ? (
        <div ref={box} className="tw-weave-body tw-home-scroll">
          <div
            className="tw-weave-loom"
            style={{
              gridTemplateColumns: cols.join(' '),
              gridTemplateRows: `var(--tw-weave-cap) var(--tw-weave-heads) repeat(${n}, minmax(var(--tw-weave-week), 1fr)) var(--tw-weave-hem)`,
            }}
          >
            {items}
          </div>
        </div>
      ) : (
        <div className="tw-home-calm" role="status">
          <p>{data.calm}</p>
        </div>
      )}
    </section>
  );
}

/** The facts of the project at a glance. */
function Glance({ data, style }: { data: HomeData; style: CSSProperties }) {
  const f = data.facts;
  const top = f.langs.slice(0, 4);
  const most = Math.max(1, ...top.map((l) => l.files));
  return (
    <section className="tw-panel tw-weave-glance" style={style} aria-label="At a glance">
      <header className="tw-panel-head">
        <span className="tw-cap">
          <b>At a glance</b>
        </span>
        <span className="tw-panel-tools">
          <span className="tw-key">5</span>
        </span>
      </header>
      <div className="tw-weave-facts tw-home-scroll">
        <div className="tw-weave-fact">
          <span className="tw-cap">Languages · code files</span>
          {top.length > 0 ? (
            <ul className="tw-weave-langs">
              {top.map((l) => (
                <li key={l.lang}>
                  <b>{l.lang === 'Notebooks' && l.files === 1 ? 'Notebook' : l.lang}</b>
                  <span className="tw-weave-langbar" aria-hidden>
                    <i style={{ width: `${Math.max(4, Math.round((l.files / most) * 100))}%` }} />
                  </span>
                  <span className="tw-weave-langn">{l.files}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="tw-weave-d">{f.language?.sub ?? ''}</p>
          )}
          {data.why ? (
            <p className="tw-weave-why">
              <b>{data.why.title}:</b> {data.why.text}
            </p>
          ) : null}
        </div>
        <div className="tw-weave-fact">
          <span className="tw-cap">Files</span>
          <p className="tw-weave-v">
            {f.files === null ? '–' : f.files.toLocaleString('en-US')}
            <small>
              {f.notRead === 0
                ? 'each folder is read'
                : `${f.notRead} ${f.notRead === 1 ? 'folder' : 'folders'} not read`}
            </small>
          </p>
        </div>
        <div className="tw-weave-fact">
          <span className="tw-cap">Size</span>
          <p className="tw-weave-v">
            {f.bytes === null ? '–' : sizeText(f.bytes)}
            {f.largest ? <small>{f.largest.replace(/^No/, 'no')}</small> : null}
          </p>
        </div>
        <div className="tw-weave-fact">
          <span className="tw-cap">Last {data.weekLabels.length || 12} weeks</span>
          <p className="tw-weave-v">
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
          {f.commits?.last ? <p className="tw-weave-d">{f.commits.last}.</p> : null}
        </div>
        <div className="tw-weave-fact">
          <span className="tw-cap">Branch</span>
          <p className="tw-weave-v is-branch">
            {f.branch ? (
              <>
                <Icon name="branch" size={15} />
                {f.branch}
              </>
            ) : (
              '–'
            )}
          </p>
        </div>
      </div>
    </section>
  );
}

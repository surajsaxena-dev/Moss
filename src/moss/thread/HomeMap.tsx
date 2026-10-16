/**
 * The map of Moss Home: a tile for each top folder of the repo, in the hue
 * of the IDE that fits it. A tile shows the name of the folder, its number of
 * files, a dot for each file in the color of its language, the commits of
 * the last 12 weeks, and its size. A click opens the folder in its IDE.
 *
 * - The folders of one IDE stay together (homeModel.ts packTiles).
 * - The folders at the root that Rumi does not read (node_modules, .venv…)
 *   show as hatched tiles: "not read".
 * - The IDE that is lit (a plate under the pointer, or the best fit at rest)
 *   picks its folders: they take the fill of its hue and numbers, 70 ms apart,
 *   and an envelope goes around them with a tag. Its knob is the start of the
 *   thread to the plate (HomeParts.tsx PickThread).
 */
import { type CSSProperties, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IDES, type IdeId, ideDef } from '../ides.ts';
import type { ThreadMode } from '../themes.ts';
import { Mark } from './art.tsx';
import {
  columnsFor,
  type Envelope,
  envelopeOf,
  packTiles,
  sizeText,
  sizeWords,
  type Tile,
  type TileGroup,
} from './homeModel.ts';
import { Bars, FileDots, hueVars, Panel, Pick } from './parts.tsx';

/** The smallest width of a tile, the gap between tiles, and the space of the envelope around them. */
const MIN_TILE = 140;
const GAP = 12;
const PAD = 6;
/** The tallest row of tiles, and the space around the grid (its padding). */
const MAX_TILE = 240;
const EDGE = 18;

/** What the map shows: the tiles, or a calm state while the scan of the repo runs. */
export type MapState =
  | { kind: 'ready'; groups: TileGroup[]; skipped: Tile[] }
  | { kind: 'reading' }
  | { kind: 'missing' }
  | { kind: 'empty' };

export function MapPanel({
  repoName,
  state,
  lit,
  mode,
  onOpen,
}: {
  repoName: string;
  state: MapState;
  lit: IdeId | null;
  mode: ThreadMode;
  onOpen: (tile: Tile) => void;
}) {
  return (
    <Panel
      title="Map"
      meta={repoName}
      label={`Map of ${repoName}`}
      className="tw-home-map"
      actions={<Legend mode={mode} />}
      testId="moss-home-map"
    >
      {state.kind === 'ready' ? (
        <Grid groups={state.groups} skipped={state.skipped} lit={lit} mode={mode} onOpen={onOpen} />
      ) : (
        <Calm repoName={repoName} kind={state.kind} />
      )}
    </Panel>
  );
}

/** The colors of the map: the hue of each IDE, and the hatch of the folders that Rumi does not read. */
function Legend({ mode }: { mode: ThreadMode }) {
  return (
    <span
      className="tw-home-legend"
      role="img"
      aria-label="Colors: the hue of the IDE that fits each folder. A hatch: a folder that Rumi does not read."
    >
      {IDES.map((d) => (
        <span key={d.id} style={hueVars(d.id, mode)}>
          <i className="tw-home-swatch" />
          {d.name}
        </span>
      ))}
      <span>
        <i className="tw-home-swatch is-hatch" />
        skipped
      </span>
    </span>
  );
}

/** The calm state of the map while the scan runs, or when the repo has nothing to show. */
function Calm({ repoName, kind }: { repoName: string; kind: 'reading' | 'missing' | 'empty' }) {
  const text =
    kind === 'reading'
      ? `Moss reads the folders of ${repoName}. The map shows when the scan ends.`
      : kind === 'missing'
        ? `The folder of ${repoName} is not on this computer now.`
        : `${repoName} has no files that Moss can read.`;
  return (
    <div className="tw-home-calm" role="status">
      <div className="tw-home-calm-tiles" aria-hidden>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <i key={i} className="tw-home-ghost" />
        ))}
      </div>
      <p>{text}</p>
    </div>
  );
}

function Grid({
  groups,
  skipped,
  lit,
  mode,
  onOpen,
}: {
  groups: TileGroup[];
  skipped: Tile[];
  lit: IdeId | null;
  mode: ThreadMode;
  onOpen: (tile: Tile) => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [cols, setCols] = useState(0);
  const [env, setEnv] = useState<Envelope | null>(null);

  // As many columns as fit the width of the map.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const s = getComputedStyle(el);
      const w =
        el.clientWidth - Number.parseFloat(s.paddingLeft) - Number.parseFloat(s.paddingRight);
      setCols(columnsFor(w, MIN_TILE, GAP));
    };
    measure();
    const r = new ResizeObserver(measure);
    r.observe(el);
    return () => r.disconnect();
  }, []);

  const { places, rows } = useMemo(
    () =>
      packTiles(
        groups.map((g) => g.tiles.map((t) => t.folder)),
        skipped.map((t) => t.folder),
        Math.max(1, cols),
      ),
    [groups, skipped, cols],
  );

  const picked = groups.find((g) => g.ide !== null && g.ide === lit)?.tiles ?? [];
  const layoutKey = `${cols}|${lit}|${groups.map((g) => g.tiles.map((t) => t.folder).join(',')).join('/')}`;

  // The envelope around the picked tiles: measured, so it follows the grid at any size.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key holds the layout of the tiles
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || picked.length === 0) {
      setEnv(null);
      return;
    }
    const measure = () => {
      const tiles = [...el.querySelectorAll<HTMLElement>('[data-picked]')];
      const s = getComputedStyle(el);
      const right = el.clientWidth - Number.parseFloat(s.paddingRight);
      setEnv(
        envelopeOf(
          tiles.map((t) => ({
            x: t.offsetLeft,
            y: t.offsetTop,
            w: t.offsetWidth,
            h: t.offsetHeight,
          })),
          { pad: PAD, radius: 16, right },
        ),
      );
    };
    measure();
    const r = new ResizeObserver(measure);
    r.observe(el);
    return () => r.disconnect();
  }, [layoutKey]);

  const litDef = lit ? ideDef(lit) : null;
  const pickedFiles = picked.reduce((n, t) => n + t.files, 0);
  const all = [...groups.flatMap((g) => g.tiles), ...skipped];

  return (
    <div
      ref={box}
      className="tw-home-grid"
      style={
        {
          gridTemplateColumns: `repeat(${Math.max(1, cols)}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(var(--tw-tile-h), 1fr))`,
          // The rows fill the map, but a row grows to 240 px at most (a small repo).
          minHeight: `min(100%, ${rows * MAX_TILE + (rows - 1) * GAP + 2 * EDGE}px)`,
          visibility: cols === 0 ? 'hidden' : undefined,
        } as CSSProperties
      }
    >
      {all.map((t) => {
        const place = places.get(t.folder);
        const at = picked.indexOf(t);
        return (
          <TileView
            key={t.skipped ? `skip:${t.folder}` : `dir:${t.folder}`}
            tile={t}
            row={(place?.row ?? 0) + 1}
            col={(place?.col ?? 0) + 1}
            pick={at}
            dim={lit !== null && at < 0}
            mode={mode}
            onOpen={onOpen}
          />
        );
      })}
      {env && litDef ? (
        <div
          key={litDef.id}
          className={`tw-home-env is-${env.exit}`}
          style={{ ...hueVars(litDef.id, mode), '--count': picked.length } as CSSProperties}
          aria-hidden
        >
          <svg className="tw-home-env-line" aria-hidden>
            <path className="tw-home-env-glow" d={env.d} />
            <path d={env.d} />
          </svg>
          <span className="tw-home-env-tag" style={{ left: env.tag.x + 14, top: env.tag.y }}>
            <Mark id={litDef.id} size={12} />
            {litDef.name} · {picked.length} · {pickedFiles} {pickedFiles === 1 ? 'file' : 'files'}
          </span>
          <span
            className="tw-home-env-knob"
            data-tw-anchor="home-knob"
            data-exit={env.exit}
            style={{ left: env.knob.x, top: env.knob.y }}
          />
        </div>
      ) : null}
    </div>
  );
}

function TileView({
  tile,
  row,
  col,
  pick,
  dim,
  mode,
  onOpen,
}: {
  tile: Tile;
  row: number;
  col: number;
  /** Its number among the picked tiles (from 0), or -1. */
  pick: number;
  dim: boolean;
  mode: ThreadMode;
  onOpen: (tile: Tile) => void;
}) {
  const place = { gridRow: row, gridColumn: col };
  if (tile.skipped) {
    return (
      <div
        className="tw-tile is-skipped tw-hatch"
        style={place}
        role="img"
        aria-label={`${tile.name}: not read. Rumi does not read folders of tools and downloads.`}
        title="Rumi does not read folders of tools and downloads."
      >
        <span className="tw-tile-name">{tile.name}</span>
        <span className="tw-tile-sub">not read</span>
        <span className="tw-tile-big is-word">skipped</span>
      </div>
    );
  }
  const def = tile.ide ? ideDef(tile.ide) : null;
  const size = sizeWords(tile.bytes);
  const what = tile.folder === '' ? 'The files at the root' : `${tile.name}/`;
  const commits = tile.weeks?.reduce((n, c) => n + c, 0) ?? null;
  const facts = [
    `${tile.files} ${tile.files === 1 ? 'file' : 'files'}`,
    sizeText(tile.bytes),
    commits === null
      ? null
      : `${commits} ${commits === 1 ? 'commit' : 'commits'} in ${tile.weeks?.length ?? 0} weeks`,
  ]
    .filter(Boolean)
    .join(', ');
  const body = (
    <>
      <span className="tw-tile-head">
        <span className="tw-tile-name">
          {tile.name}
          {tile.folder !== '' ? <i className="tw-tile-slash"> /</i> : null}
        </span>
        {def ? (
          <span className="tw-tile-fit">
            <Mark id={def.id} size={12} />
          </span>
        ) : null}
      </span>
      <span className="tw-tile-sub">
        {tile.files} {tile.files === 1 ? 'file' : 'files'}
      </span>
      {tile.dots ? (
        <span className="tw-tile-dots">
          <FileDots colors={tile.dots.colors} label={tile.dots.label} />
          {tile.dots.more > 0 ? <span className="tw-tile-more">+{tile.dots.more}</span> : null}
        </span>
      ) : null}
      {tile.weeks ? (
        <Bars
          counts={tile.weeks}
          label={`Commits in each of the last ${tile.weeks.length} weeks`}
        />
      ) : (
        <span className="tw-tile-nobars" aria-hidden />
      )}
      <span className="tw-tile-big">
        {size.value}
        <small className="tw-tile-unit">{size.unit}</small>
      </span>
      {pick >= 0 ? <Pick n={pick + 1} /> : null}
    </>
  );
  // A folder whose IDE Moss does not know (the names of the files did not load) opens nothing.
  if (!def) {
    return (
      <div
        className={`tw-tile is-plain ${dim ? 'is-dim' : ''}`}
        style={{ ...place, ...hueVars('home', mode) }}
        role="img"
        aria-label={`${what}: ${facts}.`}
      >
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={`tw-tile ${pick >= 0 ? 'is-picked' : ''} ${dim ? 'is-dim' : ''}`}
      style={
        {
          ...place,
          ...hueVars(def.id, mode),
          '--n': Math.max(0, pick),
        } as CSSProperties
      }
      data-picked={pick >= 0 ? '' : undefined}
      onClick={() => onOpen(tile)}
      aria-label={`${what}: ${facts}. It fits ${def.name}. Open it in ${def.name}.`}
      title={`Open ${what} in ${def.name}`}
    >
      {body}
    </button>
  );
}

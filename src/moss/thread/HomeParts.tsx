/**
 * The parts of Moss Home around the map:
 *
 * - The plates of the IDEs: a plan of the layout, the mark and the name, the
 *   way of work, three keys, the main parts, the fit ring and Open. Each plate
 *   is in its own hue. The pointer or the focus on a plate lights it, and its
 *   folders on the map light up; at rest the IDE that fits best is lit.
 * - The thread from the envelope of the picked folders to the lit plate.
 * - The row of the tools of Moss: a click opens the IDE that has the tool,
 *   with the tool in view.
 * - Your VS Code and the env doctor: two quiet tiles under the plates.
 * - The repo in the place of the path, and the switch "Open each file in the
 *   IDE that fits it".
 */
import { type CSSProperties, useLayoutEffect, useRef, useState } from 'react';
import { Glyph } from '../../ui/icons.tsx';
import type { IdeFit } from '../fit.ts';
import { openGauge } from '../Gauge.tsx';
import { IDES, type IdeDef, type IdeId } from '../ides.ts';
import { openRoom, setFit, setPref, useMoss } from '../moss.ts';
import { useCode } from '../store.ts';
import type { ThreadMode } from '../themes.ts';
import { useVsCodePrograms } from '../VsCode.tsx';
import { FEATURES, Icon, Mark, Plan, TOOLS } from './art.tsx';
import { threadPath } from './homeModel.ts';
import { FitRing, hueVars, Keycaps } from './parts.tsx';

/** The plates of the IDEs, from the top: one for each IDE. */
export function Plates({
  fits,
  best,
  lit,
  mode,
  onLight,
}: {
  /** The fit of each IDE, or null while Moss reads the names of the files. */
  fits: readonly IdeFit[] | null;
  best: IdeId | null;
  lit: IdeId | null;
  mode: ThreadMode;
  /** The pointer or the focus is on a plate (its id), or left the plates (null). */
  onLight: (id: IdeId | null) => void;
}) {
  return (
    <section
      className="tw-home-plates"
      aria-label="The IDEs of Moss"
      onPointerLeave={() => onLight(null)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onLight(null);
      }}
    >
      {IDES.map((d) => (
        <Plate
          key={d.id}
          def={d}
          fit={fits?.find((f) => f.id === d.id) ?? null}
          best={best === d.id}
          lit={lit === d.id}
          mode={mode}
          onLight={onLight}
        />
      ))}
    </section>
  );
}

function Plate({
  def,
  fit,
  best,
  lit,
  mode,
  onLight,
}: {
  def: IdeDef;
  fit: IdeFit | null;
  best: boolean;
  lit: boolean;
  mode: ThreadMode;
  onLight: (id: IdeId | null) => void;
}) {
  const score = fit ? Math.round(fit.score * 100) : null;
  return (
    <article
      className={`tw-plate ${best ? 'is-best' : ''} ${lit ? 'is-lit' : ''}`}
      style={hueVars(def.id, mode)}
      aria-label={`${def.name}: ${def.way}`}
      data-tw-anchor={`plate-${def.id}`}
      data-testid={`moss-home-plate-${def.id}`}
      onPointerEnter={() => onLight(def.id)}
      onFocus={() => onLight(def.id)}
    >
      <span className="tw-plate-plan">
        <Plan id={def.id} />
      </span>
      <div className="tw-plate-who">
        <h2 className="tw-plate-name">
          <Mark id={def.id} size={20} />
          {def.name}
        </h2>
        <p className="tw-plate-way">{def.way}</p>
        <Keycaps keys={def.keys.slice(0, 3)} />
        <ul className="tw-plate-feats" aria-label={`The main parts of ${def.name}`}>
          {(FEATURES[def.id] ?? []).map(([icon, label]) => (
            <li key={label} title={label}>
              <Icon name={icon} size={15} />
              <span className="sr-only">{label}</span>
            </li>
          ))}
        </ul>
        <div className="tw-plate-foot">
          {score !== null ? (
            <span
              className="tw-plate-score"
              title={fit?.why}
              role="img"
              aria-label={`Fit ${score} of 100${best ? ', the best fit for this repo' : ''}: ${fit?.why ?? ''}`}
            >
              <FitRing value={score} />
              <span className="tw-plate-fit">{best ? 'Best fit' : 'Fit'}</span>
            </span>
          ) : null}
          <button
            type="button"
            className={`tw-plate-open ${best ? 'is-primary' : ''}`}
            onClick={() => openRoom(def.id)}
            aria-label={`Open ${def.name}`}
            data-testid={`moss-open-${def.id}`}
          >
            Open
            <Icon name="chev" size={13} />
          </button>
        </div>
      </div>
    </article>
  );
}

/** What a click on a tool does: it opens the IDE that has the tool, with the tool in view. */
const TOOL_ACTIONS: Record<string, { what: string; run: () => void }> = {
  orbit: {
    what: 'Opens Soul with the orbit of the file in front on.',
    run: () => {
      setPref('soul', 'orbit', true);
      openRoom('soul');
    },
  },
  reach: {
    what: 'Opens Soul. Reach shows over each function: its uses, its tests and what a change reaches.',
    run: () => openRoom('soul'),
  },
  river: {
    what: 'Opens Atman with the river of the runs on.',
    run: () => {
      setPref('atman', 'river', true);
      openRoom('atman');
    },
  },
  'made-from': {
    what: 'Opens Atman. Pick a value in the Variable Explorer to see what it was made from.',
    run: () => openRoom('atman'),
  },
  loom: {
    what: 'Opens Zeal. The Loom ties each value of a notebook to its cells.',
    run: () => openRoom('zeal'),
  },
  blueprint: {
    what: 'Opens Gusto with its Blueprint view: the members, the uses and the tests of a class.',
    run: () => {
      useCode.setState({ sidebar: true, side: 'blueprint' });
      openRoom('gusto');
    },
  },
  lanes: {
    what: 'Opens Soul with the panel on its Tests tab: each test over the last runs.',
    run: () => {
      useCode.setState({ panel: true, panelTab: 'tests' });
      openRoom('soul');
    },
  },
  gauge: {
    what: 'Opens Soul and Gauge: what the repo needs at scale.',
    run: () => {
      openRoom('soul');
      openGauge('load');
    },
  },
};

const names = (ids: readonly string[]) =>
  ids.map((id) => IDES.find((d) => d.id === id)?.name ?? id).join(', ');

/** The row of the tools of Moss, with the IDEs that have each one. */
export function ToolsRow({ mode }: { mode: ThreadMode }) {
  return (
    <nav className="tw-home-tools" aria-label="The tools of Moss">
      {TOOLS.map((t) => {
        const act = TOOL_ACTIONS[t.id];
        return (
          <button
            key={t.id}
            type="button"
            className="tw-tool"
            onClick={act?.run}
            title={act?.what}
            aria-label={`${t.name}, in ${names(t.ides)}. ${act?.what ?? ''}`}
            data-testid={`moss-home-tool-${t.id}`}
          >
            <svg
              className="tw-tool-art"
              width="64"
              height="40"
              viewBox="0 0 64 40"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden
            >
              {t.art}
            </svg>
            <span className="tw-tool-name">{t.name}</span>
            <span className="tw-tool-ides" aria-hidden>
              {t.ides.map((id) => (
                <i key={id} className="tw-tool-dot" style={hueVars(id, mode)} />
              ))}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

/** Your VS Code and the env doctor: what else Moss opens for the repo, in a quiet place. */
export function AlsoTiles({ repoName }: { repoName: string }) {
  const programs = useVsCodePrograms();
  const found = programs?.map((p) => `${p.label}${p.version ? ` ${p.version}` : ''}`) ?? [];
  const vscode =
    programs === null
      ? 'Moss looks for a VS Code server on this computer…'
      : found.length > 0
        ? `Found: ${found.join(', ')}. It runs in a frame of its own.`
        : 'No VS Code server on this computer. Rumi downloads nothing.';
  const env = `The tools that ${repoName} asks for, and the versions on this computer. Rumi installs nothing.`;
  return (
    <section className="tw-home-also" aria-label="Also on this computer">
      <button
        type="button"
        className="tw-also"
        onClick={() => openRoom('vscode')}
        title={vscode}
        data-testid="moss-open-vscode"
      >
        <span className="tw-also-mark" aria-hidden>
          <Glyph name="code" size={15} />
        </span>
        <span className="tw-also-text">
          <b className="tw-also-title">Your VS Code</b>
          <small className="tw-also-note">{vscode}</small>
        </span>
        <Icon name="chev" size={12} />
      </button>
      <button
        type="button"
        className="tw-also"
        onClick={() => useCode.setState({ sheet: 'env' })}
        title={env}
        data-testid="moss-home-env"
      >
        <span className="tw-also-mark" aria-hidden>
          <Glyph name="pulse" size={15} />
        </span>
        <span className="tw-also-text">
          <b className="tw-also-title">Env doctor</b>
          <small className="tw-also-note">{env}</small>
        </span>
        <Icon name="chev" size={12} />
      </button>
    </section>
  );
}

/** The setting "Open each file in the IDE that fits it", as a small switch. */
export function FitSwitch() {
  const on = useMoss((s) => s.fit);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className="tw-home-fitswitch"
      onClick={() => setFit(!on)}
      title="A notebook opens in Zeal, a Java file in Gusto."
      data-testid="moss-home-fit"
    >
      <span className={`tw-switch ${on ? 'is-on' : ''}`} aria-hidden />
      Open each file in the IDE that fits it
    </button>
  );
}

/**
 * The repo, in the place of the path of the IDEs (Moss Home has no Go to
 * File). With two repos or more, it chooses the repo.
 */
export function RepoCrumb({
  repoId,
  islands,
}: {
  repoId: string;
  islands: ReadonlyArray<{ repoId: string; name: string }>;
}) {
  const name = islands.find((i) => i.repoId === repoId)?.name ?? 'repo';
  if (islands.length < 2) {
    return (
      <span className="tw-crumb tw-home-repo" title={`The repo: ${name}`}>
        <Glyph name="island" size={13} />
        <b className="tw-home-repo-name">{name}</b>
      </span>
    );
  }
  return (
    <label className="tw-crumb tw-home-repo is-choice" title="Choose the repo">
      <Glyph name="island" size={13} />
      <select
        value={repoId}
        aria-label="Repo"
        onChange={(e) => useCode.setState({ repoId: e.target.value, selected: null })}
      >
        {islands.map((i) => (
          <option key={i.repoId} value={i.repoId}>
            {i.name}
          </option>
        ))}
      </select>
      <Glyph name="chevron-down" size={10} />
    </label>
  );
}

interface Drawn {
  d: string;
  a: { x: number; y: number };
  b: { x: number; y: number };
}

/** True when an element shows in its scroll box (vertically). */
function inView(el: Element, r: DOMRect): boolean {
  const box = el.closest('.tw-panel-body, .tw-home-plates')?.getBoundingClientRect();
  if (!box) return true;
  const mid = r.top + r.height / 2;
  return mid >= box.top - 1 && mid <= box.bottom + 1;
}

/**
 * The thread from the envelope of the picked folders (its knob) to the lit
 * plate: along a gap of the map, down the gutter, into the side of the plate.
 * It draws itself after the picks (520 ms), once for each new pick, and
 * follows the parts when the window or a pane changes its size or scrolls.
 */
export function PickThread({
  lit,
  count,
  mode,
  layout,
}: {
  lit: IdeId | null;
  /** The number of picked folders: the thread waits for their picks. */
  count: number;
  mode: ThreadMode;
  /** A key of the layout of the map: a new key measures again. */
  layout: string;
}) {
  const svg = useRef<SVGSVGElement | null>(null);
  const [drawn, setDrawn] = useState<Drawn | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the layout key holds the parts to follow
  useLayoutEffect(() => {
    const el = svg.current;
    const body = el?.parentElement;
    if (!el || !body || !lit) {
      setDrawn(null);
      return;
    }
    let frame = 0;
    const measure = () => {
      frame = 0;
      const knob = body.querySelector<HTMLElement>('[data-tw-anchor="home-knob"]');
      const plate = body.querySelector<HTMLElement>(`[data-tw-anchor="plate-${lit}"]`);
      const map = knob?.closest<HTMLElement>('.tw-panel');
      if (!knob || !plate || !map) {
        setDrawn((d) => (d === null ? d : null));
        return;
      }
      const box = el.getBoundingClientRect();
      const k = knob.getBoundingClientRect();
      const p = plate.getBoundingClientRect();
      const m = map.getBoundingClientRect();
      if (!inView(knob, k) || !inView(plate, p)) {
        setDrawn((d) => (d === null ? d : null));
        return;
      }
      const a = { x: k.left - box.left, y: k.top - box.top };
      const b = { x: p.left - box.left, y: p.top + p.height / 2 - box.top };
      const gutter = (m.right + p.left) / 2 - box.left;
      const d = threadPath(a, gutter, b, 10);
      setDrawn((before) => (before?.d === d ? before : { d, a, b }));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const resize = new ResizeObserver(schedule);
    resize.observe(body);
    const mutate = new MutationObserver(schedule);
    mutate.observe(body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'data-exit'],
    });
    body.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      mutate.disconnect();
      body.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [lit, layout]);

  const wait = { '--wait': `${count * 70 + 80}ms` } as CSSProperties;
  return (
    <svg
      ref={svg}
      className="tw-threads tw-home-thread"
      style={lit ? { ...hueVars(lit, mode), ...wait } : undefined}
      aria-hidden
    >
      {drawn && lit ? (
        <g key={lit}>
          <path className="tw-thread-path" d={drawn.d} pathLength={1} />
          <circle className="tw-thread-node" cx={drawn.a.x} cy={drawn.a.y} r={4} />
          <circle className="tw-thread-dot" cx={drawn.b.x} cy={drawn.b.y} r={3.5} />
        </g>
      ) : null}
    </svg>
  );
}

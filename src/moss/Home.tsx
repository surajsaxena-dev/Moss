/**
 * Moss Home: the first page of Moss. It shows what the repo is made of and
 * the IDE that fits it best, a card for each IDE (ides.ts), and a row for
 * the VS Code of this computer. A click opens the IDE, with its own open
 * files, its own look and its own theme.
 */
import { AppLogo } from '../ui/AppLogo.tsx';
import { AppIcon, Glyph } from '../ui/icons.tsx';
import { EnvSheet } from './EnvDoctor.tsx';
import type { RepoFit } from './fit.ts';
import { IDES, type IdeDef } from './ides.ts';
import { lookDef } from './looks.ts';
import { openRoom, savedLook, savedTheme, setFit, useMoss } from './moss.ts';
import { useCode } from './store.ts';
import { chromeVars, themeDef } from './themes.ts';
import { useVsCodePrograms } from './VsCode.tsx';

type Token = 'kw' | 'fn' | 'str' | 'num' | 'var' | 'com' | 'plain';

/** The lines of code in a preview: the kind and the width (in px) of each word. */
const LINES: Array<Array<[Token, number]>> = [
  [
    ['com', 64],
    ['com', 30],
  ],
  [
    ['kw', 26],
    ['var', 30],
  ],
  [],
  [
    ['kw', 18],
    ['fn', 38],
    ['plain', 8],
    ['var', 22],
    ['plain', 8],
  ],
  [
    ['plain', 14],
    ['var', 26],
    ['plain', 10],
    ['fn', 30],
    ['str', 40],
  ],
  [
    ['plain', 14],
    ['kw', 22],
    ['var', 20],
    ['plain', 8],
    ['num', 14],
  ],
  [
    ['plain', 14],
    ['kw', 30],
    ['var', 34],
  ],
  [],
  [
    ['var', 30],
    ['plain', 10],
    ['fn', 26],
    ['str', 52],
  ],
];

function Code() {
  return (
    <span className="rumi-pv-code">
      {LINES.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines of the preview keep their order
        <span key={i} className="rumi-pv-line">
          {line.map(([tok, w], j) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the words of a line keep their order
            <i key={j} className={`is-${tok}`} style={{ width: w }} />
          ))}
        </span>
      ))}
    </span>
  );
}

/** A small picture of an IDE in its saved theme. It is only a picture. */
function Preview({ def }: { def: IdeDef }) {
  const theme = themeDef(savedTheme(def.id));
  const sx = theme.editor.syntax;
  const vars = {
    ...chromeVars(theme.chrome),
    '--pv-editor': theme.editor.bg,
    '--pv-kw': sx.keyword,
    '--pv-fn': sx.definition,
    '--pv-str': sx.string,
    '--pv-num': sx.number,
    '--pv-var': sx.variable,
    '--pv-com': sx.comment,
    '--pv-plain': theme.editor.ink,
  } as React.CSSProperties;
  if (def.engine === 'notebook') {
    return (
      <span className="rumi-pv is-notebook" style={vars} aria-hidden>
        <span className="rumi-pv-title">
          <i />
        </span>
        <span className="rumi-pv-page">
          <span className="rumi-pv-text">
            <i />
            <i />
          </span>
          <span className="rumi-pv-cell">
            <Code />
          </span>
          <span className="rumi-pv-out">
            <i className="is-plot" />
          </span>
          <span className="rumi-pv-text">
            <i />
          </span>
        </span>
      </span>
    );
  }
  if (def.engine === 'science') {
    return (
      <span className="rumi-pv is-science" style={vars} aria-hidden>
        <span className="rumi-pv-menubar">
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
        <span className="rumi-pv-toolbar">
          <i className="is-run" />
          <i className="is-run" />
          <i className="is-run" />
          <i className="is-stop" />
        </span>
        <span className="rumi-pv-sci">
          <span className="rumi-pv-editor">
            <Code />
          </span>
          <span className="rumi-pv-panes">
            <span className="rumi-pv-vars">
              <i />
              <i />
              <i />
              <i />
            </span>
            <span className="rumi-pv-console">
              <i className="is-in" />
              <i />
              <i className="is-in" />
              <i className="is-plot" />
            </span>
          </span>
        </span>
        <span className="rumi-pv-status" />
      </span>
    );
  }
  return (
    <span className="rumi-pv is-workbench" style={vars} aria-hidden>
      <span className="rumi-pv-title">
        <i />
      </span>
      <span className="rumi-pv-wb">
        <span className="rumi-pv-activity">
          <i />
          <i />
          <i />
          <i />
        </span>
        <span className="rumi-pv-side">
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
        <span className="rumi-pv-main">
          <span className="rumi-pv-tabs">
            <i />
            <i />
          </span>
          <span className="rumi-pv-editor">
            <Code />
          </span>
          <span className="rumi-pv-panel">
            <i />
            <i />
          </span>
        </span>
      </span>
      <span className="rumi-pv-status" />
    </span>
  );
}

function IdeCard({ def, last, fits }: { def: IdeDef; last: boolean; fits: boolean }) {
  const look = lookDef(savedLook(def.id));
  return (
    <article
      className={`rumi-moss-card ${fits ? 'is-fit' : ''}`}
      style={{ ['--card-accent' as string]: def.accent }}
      aria-label={`${def.name}, the ${def.inspired} way of work`}
    >
      <Preview def={def} />
      <div className="rumi-moss-card-body">
        <p className="rumi-moss-card-kicker">
          <span className="rumi-moss-dot" style={{ background: def.accent }} aria-hidden />
          The {def.inspired} way
          {fits ? <span className="rumi-moss-card-fit">Fits this repo</span> : null}
          {last && !fits ? <span className="rumi-moss-card-last">Last used</span> : null}
        </p>
        <h2 className="rumi-moss-card-name">{def.name}</h2>
        <p className="rumi-moss-card-tagline">{def.tagline}</p>
        <ul className="rumi-moss-card-list">
          {def.features.slice(0, 4).map((f) => (
            <li key={f}>
              <Glyph name="check" size={12} />
              {f}
            </li>
          ))}
        </ul>
        <div className="rumi-moss-card-keys">
          {def.keys.slice(0, 3).map(([keys, what]) => (
            <span key={keys}>
              <kbd className="rumi-moss-kbd">{keys}</kbd> {what}
            </span>
          ))}
        </div>
        <div className="rumi-moss-card-foot">
          <span className="rumi-moss-card-look">
            {look.name} · {themeDef(savedTheme(def.id)).label}
          </span>
          <button
            type="button"
            className="rumi-moss-open"
            onClick={() => openRoom(def.id)}
            data-testid={`moss-open-${def.id}`}
          >
            Open {def.name}
            <Glyph name="chevron-right" size={13} />
          </button>
        </div>
      </div>
    </article>
  );
}

/** What the repo is made of, and how well each IDE fits it. */
function RepoFitCard({ name, fit }: { name: string; fit: RepoFit }) {
  const auto = useMoss((s) => s.fit);
  return (
    <section className="rumi-moss-fit" aria-label={`The repo ${name}`}>
      <p className="rumi-moss-fit-kicker">The repo</p>
      <h2 className="rumi-moss-fit-name">{name}</h2>
      <div className="rumi-moss-fit-bar" aria-hidden>
        {fit.langs.slice(0, 6).map((l) => (
          <i key={l.lang} style={{ flexGrow: l.share, background: l.color }} />
        ))}
      </div>
      <ul className="rumi-moss-fit-langs">
        {fit.langs.slice(0, 5).map((l) => (
          <li key={l.lang}>
            <span className="rumi-moss-dot" style={{ background: l.color }} aria-hidden />
            {l.lang} {Math.round(l.share * 100)}%
          </li>
        ))}
      </ul>
      <ul className="rumi-moss-fit-ides">
        {IDES.map((d) => {
          const f = fit.ides.find((x) => x.id === d.id);
          return (
            <li key={d.id} className={fit.best === d.id ? 'is-best' : ''}>
              <span className="rumi-moss-fit-mark" data-ide={d.id} aria-hidden>
                {d.mark}
              </span>
              <span className="min-w-0 flex-1">
                <b>{d.name}</b>
                <small>
                  {fit.best === d.id ? 'Fits best · ' : ''}
                  {f?.why}
                </small>
              </span>
              <span
                className="rumi-moss-fit-meter"
                title={`Fit: ${Math.round((f?.score ?? 0) * 100)}%`}
                aria-hidden
              >
                <i style={{ width: `${Math.round((f?.score ?? 0) * 100)}%` }} />
              </span>
            </li>
          );
        })}
      </ul>
      <label className="rumi-moss-fit-auto">
        <input type="checkbox" checked={auto} onChange={(e) => setFit(e.target.checked)} />
        Open each file in the IDE that fits it: a notebook in Zeal, a Java file in Gusto.
      </label>
    </section>
  );
}

export function MossHome({
  repoId,
  islands,
  fit,
}: {
  repoId: string;
  islands: Array<{ repoId: string; name: string }>;
  fit: RepoFit | null;
}) {
  const programs = useVsCodePrograms();
  const last = useMoss((s) => s.last);
  const repoName = islands.find((i) => i.repoId === repoId)?.name ?? 'repo';
  const found = programs?.map((p) => `${p.label}${p.version ? ` ${p.version}` : ''}`) ?? [];
  return (
    <div className="rumi-moss-home" data-testid="moss-home">
      <header className="rumi-moss-home-head" data-window-drag>
        <AppLogo app="moss" size={52} />
        <div className="min-w-0">
          <h1 className="rumi-moss-home-title">Moss</h1>
          <p className="rumi-moss-home-sub">
            {IDES.length} IDEs in one app. Moss opens the one that fits the repo. Hold{' '}
            <kbd className="rumi-moss-kbd">⌃⌘</kbd> and press <kbd className="rumi-moss-kbd">M</kbd>{' '}
            to change: the file in front, the terminals and the kernels come with you.
          </p>
        </div>
        <label className="rumi-moss-home-repo">
          <span>Repo</span>
          <select
            className="rumi-moss-select text-[12.5px]"
            value={repoId}
            onChange={(e) => useCode.setState({ repoId: e.target.value, selected: null })}
          >
            {islands.map((i) => (
              <option key={i.repoId} value={i.repoId}>
                {i.name}
              </option>
            ))}
          </select>
        </label>
      </header>
      <div className="rumi-moss-home-grid">
        {fit ? <RepoFitCard name={repoName} fit={fit} /> : null}
        <div className="rumi-moss-cards">
          {IDES.map((d) => (
            <IdeCard key={d.id} def={d} last={d.id === last} fits={fit?.best === d.id} />
          ))}
        </div>
      </div>
      <section className="rumi-moss-also" aria-label="Also on this computer">
        <p className="rumi-moss-also-title">Also on this computer</p>
        <button
          type="button"
          className="rumi-moss-also-row"
          onClick={() => openRoom('vscode')}
          data-testid="moss-open-vscode"
        >
          <AppIcon name="vscode" size={34} />
          <span className="min-w-0 flex-1 text-left">
            <span className="block text-[13px] font-semibold">Your VS Code</span>
            <span className="block truncate text-[12px] text-[color:var(--moss-ink-muted)]">
              {programs === null
                ? 'Moss looks for a VS Code server on this computer…'
                : found.length > 0
                  ? `Found: ${found.join(', ')}. It runs in a frame of its own.`
                  : 'No VS Code server on this computer. Rumi downloads nothing.'}
            </span>
          </span>
          <Glyph name="chevron-right" size={14} />
        </button>
        <button
          type="button"
          className="rumi-moss-also-row"
          onClick={() => useCode.setState({ sheet: 'env' })}
          data-testid="moss-home-env"
        >
          <span className="rumi-env-home-mark" aria-hidden>
            <Glyph name="pulse" size={18} />
          </span>
          <span className="min-w-0 flex-1 text-left">
            <span className="block text-[13px] font-semibold">Env doctor</span>
            <span className="block truncate text-[12px] text-[color:var(--moss-ink-muted)]">
              The tools that {repoName} asks for, and the versions on this computer. Rumi installs
              nothing.
            </span>
          </span>
          <Glyph name="chevron-right" size={14} />
        </button>
      </section>
      <EnvSheet repoId={repoId} />
    </div>
  );
}

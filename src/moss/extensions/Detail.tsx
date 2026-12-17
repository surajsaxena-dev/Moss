/** The page of an extension: what it is, what it does in Moss, and its own words. */
import { openUrl } from '@engine';
import { useEffect } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { Reply } from '../ai/markdown.tsx';
import { Facts, Get, Picture, Publisher, Works } from './Card.tsx';
import { CodePart } from './Code.tsx';
import { StoreGlyph } from './glyphs.tsx';
import { installedOf, removeExtension, turnExtension, useExtensions } from './installed.ts';
import { type Details, doesOf, type Installed, type Parts, sizeOf } from './model.ts';
import { fetchDetails, useStore } from './store.ts';
import { UseParts } from './Use.tsx';
import { standingOf } from './works.ts';

export function Detail({ id }: { id: string }) {
  const got = useStore((s) => s.details[id.toLowerCase()]);
  const have = useExtensions((s) => installedOf(s.list, id));
  useEffect(() => {
    void fetchDetails(id);
  }, [id]);
  const d = got && !('error' in got) ? got : null;
  const error = got && 'error' in got ? got.error : null;

  if (!d && !have)
    return (
      <div className="mx-note" role={error ? 'alert' : 'status'}>
        {error ? (
          <>
            <b>{error}</b>
            <button type="button" className="mx-quiet" onClick={() => void fetchDetails(id)}>
              Try again
            </button>
          </>
        ) : (
          <Wait activity="opening">Opening the page</Wait>
        )}
      </div>
    );

  const name = d?.name ?? have?.name ?? id;
  const parts = have?.parts ?? d?.parts ?? null;
  return (
    <article className="mx-page" data-testid="ext-page">
      <header className="mx-page-head">
        <Picture id={id} name={name} url={d?.icon ?? null} data={have?.icon ?? null} size={56} />
        <div className="mx-page-who">
          <h3>{name}</h3>
          <div className="mx-card-line">
            <Publisher
              card={{
                publisher: d?.publisher ?? have?.publisher ?? '',
                verified: d?.verified ?? false,
              }}
            />
            {d ? <Facts card={d} /> : null}
          </div>
          <p>{d?.description ?? have?.description}</p>
        </div>
        <div className="mx-page-do">
          {d ? <Get id={d.id} version={d.version} name={d.name} /> : null}
          {have ? <Own ext={have} /> : null}
        </div>
      </header>
      {d?.deprecated ? (
        <p className="mx-warn">Its makers do not maintain it any more. Look for another one.</p>
      ) : null}
      <div className="mx-page-cols">
        <div className="mx-page-main">
          {parts ? <Does id={id} parts={parts} have={have ?? null} /> : null}
          {d?.readme ? (
            <div className="mx-readme">
              <Reply text={d.readme.slice(0, 60_000)} noImages />
            </div>
          ) : null}
        </div>
        {d ? <Sheet d={d} have={have ?? null} /> : null}
      </div>
    </article>
  );
}

/** The switch and Remove of an extension that you have. */
export function Own({ ext }: { ext: Installed }) {
  return (
    <span className="mx-own">
      <button
        type="button"
        role="switch"
        aria-checked={ext.enabled}
        aria-label={`Use ${ext.name}`}
        title={ext.enabled ? 'Turn off' : 'Turn on'}
        className={`mx-switch ${ext.enabled ? 'is-on' : ''}`}
        onClick={() => void turnExtension(ext.id, !ext.enabled)}
        data-testid={`ext-switch-${ext.id}`}
      />
      <button
        type="button"
        className="mx-quiet"
        onClick={() => void removeExtension(ext.id)}
        aria-label={`Remove ${ext.name}`}
        data-testid={`ext-remove-${ext.id}`}
      >
        Remove
      </button>
    </span>
  );
}

function Does({ id, parts, have }: { id: string; parts: Parts; have: Installed | null }) {
  const standing = parts.runsCode ? standingOf(id, parts) : null;
  const does = doesOf(parts);
  // What has no code (colors, icons, snippets) works in any case.
  const works = does.filter((d) => d.works && (standing?.is !== 'soon' || d.still));
  const rest = does.filter((d) => !works.includes(d));
  return (
    <section className="mx-does" aria-label="What it does in Moss">
      <h4>
        In Moss
        <Works id={id} />
      </h4>
      {works.length ? (
        <ul>
          {works.map((d) => (
            <li key={d.text}>
              <StoreGlyph name={d.glyph} />
              {d.text}
            </li>
          ))}
        </ul>
      ) : null}
      {have ? <UseParts ext={have} /> : null}
      {have?.parts.runsCode ? <CodePart ext={have} /> : null}
      {rest.length ? (
        <p className="mx-does-no">
          <StoreGlyph name="close" size={11} />
          <span>
            Coming soon: {rest.map((d) => d.text.toLowerCase()).join(', ')}. {standing?.why}
          </span>
        </p>
      ) : null}
      {standing?.is === 'new' && works.length ? (
        <p className="mx-does-no">
          <span>
            It has code. Moss runs it, but we did not try this one yet: a part of it may not work.
          </span>
        </p>
      ) : null}
      {does.length === 0 ? <p className="mx-does-no">Moss has no use for its parts.</p> : null}
    </section>
  );
}

/** The facts beside the words. */
function Sheet({ d, have }: { d: Details; have: Installed | null }) {
  const day = d.updated ? new Date(d.updated) : null;
  const rows: Array<[string, string]> = [
    [
      'Version',
      have && have.version !== d.version ? `${d.version} (you have ${have.version})` : d.version,
    ],
    ...(day && !Number.isNaN(day.getTime())
      ? [
          [
            'Updated',
            day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
          ] as [string, string],
        ]
      : []),
    ...(d.size ? [['Size', sizeOf(d.size)] as [string, string]] : []),
    ...(d.license ? [['Licence', d.license] as [string, string]] : []),
    ['Id', d.id],
  ];
  return (
    <aside className="mx-sheet">
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {have ? (
        <p className="mx-sheet-note">
          {have.signed
            ? 'Moss checked the signature of Open VSX on it.'
            : 'It came without a signature of Open VSX.'}
        </p>
      ) : null}
      <div className="mx-links">
        <button type="button" onClick={() => openUrl(d.page)}>
          <StoreGlyph name="out" size={12} />
          Open VSX
        </button>
        {d.repository ? (
          <button type="button" onClick={() => openUrl(d.repository as string)}>
            <StoreGlyph name="out" size={12} />
            Source code
          </button>
        ) : null}
      </div>
      {d.categories.length ? <p className="mx-sheet-note">{d.categories.join(' · ')}</p> : null}
    </aside>
  );
}

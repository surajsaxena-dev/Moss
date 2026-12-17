/** The parts that each extension has in the store: its picture, its facts and its button. */
import { type CSSProperties, useEffect } from 'react';
import { StoreGlyph } from './glyphs.tsx';
import {
  forgetInstall,
  installExtension,
  installedOf,
  stopInstall,
  useExtensions,
} from './installed.ts';
import { type Card, count, newer, progressWords, worksIn } from './model.ts';
import { getFromCard, showDetail, useStore, wantIcon } from './store.ts';
import { standingOf } from './works.ts';

/** A color for an extension with no picture: the same one each time, from its name. */
function tintOf(id: string): string {
  let n = 0;
  for (const c of id) n = (n * 31 + c.charCodeAt(0)) % 360;
  return `oklch(0.72 0.1 ${n})`;
}

/** The picture of an extension: from the gallery (`url`), or from its own files (`data`). */
export function Picture({
  id,
  name,
  url = null,
  data = null,
  size = 36,
}: {
  id: string;
  name: string;
  url?: string | null;
  data?: string | null;
  size?: number;
}) {
  const got = useStore((s) => (url ? s.icons[url] : undefined));
  useEffect(() => {
    if (url && !data) wantIcon(url);
  }, [url, data]);
  const src = data || got;
  const style = { '--d': `${size}px`, '--tint': tintOf(id) } as CSSProperties;
  if (src)
    return (
      <span className="mx-pic" style={style}>
        <img src={src} alt="" width={size} height={size} />
      </span>
    );
  return (
    <span className="mx-pic is-letter" style={style} aria-hidden>
      {(name.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase()}
    </span>
  );
}

/** How many use it and how they rate it. */
export function Facts({ card }: { card: Card }) {
  return (
    <span className="mx-facts">
      <span title={`${card.downloads.toLocaleString('en-US')} downloads`}>
        <StoreGlyph name="down" size={11} />
        {count(card.downloads)}
      </span>
      {card.rating !== null && card.reviews > 0 ? (
        <span title={`${card.rating.toFixed(1)} of 5, from ${card.reviews} ratings`}>
          <StoreGlyph name="star" size={11} fill />
          {card.rating.toFixed(1)}
        </span>
      ) : null}
    </span>
  );
}

export function Publisher({ card }: { card: Pick<Card, 'publisher' | 'verified'> }) {
  return (
    <span className="mx-pub">
      <span className="mx-pub-name">{card.publisher}</span>
      {card.verified ? (
        <span
          className="mx-ok"
          title="Open VSX checked this publisher"
          role="img"
          aria-label="Checked publisher"
        >
          <StoreGlyph name="check" size={9} />
        </span>
      ) : null}
    </span>
  );
}

/** The mark of an extension with code that we tried. */
export function Works({ id }: { id: string }) {
  if (standingOf(id).is !== 'works') return null;
  return (
    <span className="mx-works" title="We tried it in Moss, with a real project">
      Works in Moss
    </span>
  );
}

/** Get, the progress of the install, or what you have. `kind`: the kind of the list that it stands in. */
export function Get({
  id,
  version,
  name,
  kind = null,
}: {
  id: string;
  version: string;
  name: string;
  kind?: string | null;
}) {
  const have = useExtensions((s) => installedOf(s.list, id));
  const p = useExtensions((s) => s.installs[id.toLowerCase()]);
  const details = useStore((s) => s.details[id.toLowerCase()]);
  // The page of the extension told what it has: one with nothing for Moss has no Get.
  const known = details && !('error' in details) ? details : null;
  const parts = known?.parts ?? null;
  const soon = (!parts || parts.runsCode) && standingOf(id, parts, kind).is === 'soon';
  const no = !known
    ? null
    : !known.forThisMac
      ? 'Not for this Mac'
      : known.parts && (soon || !worksIn(known.parts))
        ? 'Coming soon'
        : null;
  if (p?.phase === 'failed')
    return (
      <button
        type="button"
        className="mx-get is-failed"
        title={p.message ?? undefined}
        onClick={() => {
          forgetInstall(id);
          void installExtension(id);
        }}
        data-testid={`ext-get-${id}`}
      >
        Try again
      </button>
    );
  if (p) {
    const part =
      p.phase === 'download' && p.total ? p.bytes / p.total : p.phase === 'download' ? 0.04 : 1;
    return (
      <button
        type="button"
        className="mx-get is-busy"
        style={{ '--part': part } as CSSProperties}
        onClick={() => stopInstall(id)}
        aria-label={`${name}: ${progressWords(p)}. Stop`}
        title="Stop"
        data-testid={`ext-get-${id}`}
      >
        {progressWords(p)}
      </button>
    );
  }
  if (have && !newer(version, have.version))
    return (
      <span className="mx-have" data-testid={`ext-have-${id}`}>
        <StoreGlyph name="check" size={11} />
        {have.enabled ? 'Installed' : 'Off'}
      </span>
    );
  if (no && !have)
    return (
      <span className="mx-have" data-testid={`ext-no-${id}`}>
        {no}
      </span>
    );
  if (soon && !known && !have)
    return (
      <button
        type="button"
        className="mx-get is-see"
        aria-label={`${name}: support is coming soon. See its page`}
        onClick={() => showDetail(id)}
        data-testid={`ext-see-${id}`}
      >
        Coming soon
      </button>
    );
  return (
    <button
      type="button"
      className="mx-get"
      title={have ? `Version ${have.version} is installed` : undefined}
      aria-label={`${have ? 'Update' : 'Get'} ${name}`}
      onClick={() => void getFromCard(id)}
      data-testid={`ext-get-${id}`}
    >
      {have ? 'Update' : 'Get'}
    </button>
  );
}

/** An extension in a list. `why`: the reason of your assistant. `kind`: see Get. */
export function ExtensionCard({
  card,
  why,
  kind,
}: {
  card: Card;
  why?: string;
  kind?: string | null;
}) {
  const failed = useExtensions((s) => {
    const p = s.installs[card.id.toLowerCase()];
    return p?.phase === 'failed' ? p.message : null;
  });
  return (
    <article className="mx-card" data-testid={`ext-card-${card.id}`}>
      <button
        type="button"
        className="mx-card-open"
        onClick={() => showDetail(card.id)}
        aria-label={`${card.name}, by ${card.publisher}`}
      />
      <Picture id={card.id} name={card.name} url={card.icon} />
      <div className="mx-card-text">
        <b>{card.name}</b>
        <div className="mx-card-line">
          <Publisher card={card} />
          <Facts card={card} />
          <Works id={card.id} />
        </div>
        {failed ? (
          <p className="is-error">{failed}</p>
        ) : why ? (
          <p className="is-why">{why}</p>
        ) : (
          <p>{card.description}</p>
        )}
      </div>
      <Get id={card.id} version={card.version} name={card.name} kind={kind} />
    </article>
  );
}

/**
 * The extension store: a sheet over any room of Moss.
 *
 * - The rail: Discover, what you have, and the kinds of extensions.
 * - One field: it searches while you type. ⌘↩ gives the same words to your assistant, which proposes
 *   extensions with a reason. An address of an extension in the field offers its install.
 * - A card opens its page: what it does in Moss, its own words, its size and its licence.
 *
 * The gallery is Open VSX. Nothing installs until you press Get.
 */
import { useEffect, useRef, useState } from 'react';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { openAi } from '../ai/store.ts';
import { useDialogFocus } from '../focus.ts';
import { ExtensionCard, Get, Picture } from './Card.tsx';
import { CodeLine } from './Code.tsx';
import { Detail, Own } from './Detail.tsx';
import { StoreGlyph } from './glyphs.tsx';
import { installFile, installLink, useExtensions } from './installed.ts';
import { count, type Installed, KINDS, kindOf, linkIn, SHELVES, SORTS } from './model.ts';
import {
  askAssistant,
  closeStore,
  fetchList,
  go,
  keyOf,
  type Place,
  type Question,
  showDetail,
  stopAsking,
  useStore,
} from './store.ts';
import { UseParts } from './Use.tsx';
import { triedFirst } from './works.ts';

export function ExtensionStore() {
  const open = useStore((s) => s.open);
  return open ? <Body /> : null;
}

function Body() {
  const place = useStore((s) => s.place);
  const detail = useStore((s) => s.detail);
  const box = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const page = useRef<HTMLDivElement | null>(null);
  useDialogFocus(box, field);

  // Esc goes one step back: the page, the words, then the store.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      const s = useStore.getState();
      if (s.detail) showDetail(null);
      else if (s.place.at === 'search' || s.place.at === 'ask') {
        if (s.ask?.state === 'asking') stopAsking();
        else go({ at: 'discover' });
        field.current?.focus();
      } else closeStore();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: another page starts at its top
  useEffect(() => {
    page.current?.scrollTo(0, 0);
  }, [detail, place]);

  return (
    <div className="mx-layer" data-testid="store-layer">
      <button
        type="button"
        className="mx-dim"
        aria-label="Close the extension store"
        tabIndex={-1}
        onClick={closeStore}
      />
      <div
        ref={box}
        className="mx"
        role="dialog"
        aria-modal="true"
        aria-label="Extensions"
        tabIndex={-1}
        data-testid="store"
      >
        <Rail place={place} />
        <section className="mx-main">
          <Head field={field} />
          <div className="mx-body" ref={page} data-testid="store-body">
            {detail ? (
              <Detail id={detail} />
            ) : place.at === 'discover' ? (
              <Discover />
            ) : place.at === 'installed' ? (
              <Yours />
            ) : place.at === 'ask' ? (
              <Asked />
            ) : (
              <List />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

// ---- The rail -----------------------------------------------------------------------------------------

function Rail({ place }: { place: Place }) {
  const have = useExtensions((s) => s.list.length);
  const on = (p: Place) =>
    p.at === place.at && (p.at !== 'kind' || (place.at === 'kind' && p.kind === place.kind));
  const row = (
    p: Place,
    name: string,
    glyph: Parameters<typeof StoreGlyph>[0]['name'],
    note?: string,
  ) => (
    <button
      key={name}
      type="button"
      className={`mx-rail-row ${on(p) ? 'is-on' : ''}`}
      aria-current={on(p) ? 'page' : undefined}
      title={name}
      onClick={() => go(p)}
      data-testid={`store-go-${p.at === 'kind' ? p.kind : p.at}`}
    >
      <StoreGlyph name={glyph} />
      <span>{name}</span>
      {note ? <small>{note}</small> : null}
    </button>
  );
  return (
    <nav className="mx-rail" aria-label="Extensions">
      <h2>Extensions</h2>
      {row({ at: 'discover' }, 'Discover', 'discover')}
      {row({ at: 'installed' }, 'Installed', 'installed', have ? String(have) : undefined)}
      <i className="mx-rail-line" aria-hidden />
      <div className="mx-rail-kinds">
        {KINDS.filter((k) => !k.soon).map((k) => row({ at: 'kind', kind: k.id }, k.name, k.glyph))}
        <p className="mx-rail-cap" title="Moss has no place for these yet">
          Coming soon
        </p>
        {KINDS.filter((k) => k.soon).map((k) => row({ at: 'kind', kind: k.id }, k.name, k.glyph))}
      </div>
      <button
        type="button"
        className="mx-rail-row"
        title="Install from a file (.vsix)"
        onClick={() => void installFile().then((e) => e && showDetail(e.id))}
        data-testid="store-from-file"
      >
        <StoreGlyph name="file" />
        <span>From a file…</span>
      </button>
    </nav>
  );
}

// ---- The field -------------------------------------------------------------------------------------------

function Head({ field }: { field: React.RefObject<HTMLInputElement | null> }) {
  const query = useStore((s) => s.query);
  const detail = useStore((s) => s.detail);
  const asking = useStore((s) => s.ask?.state === 'asking');
  const type = (text: string) => {
    if (!text) return go({ at: 'discover' });
    const s = useStore.getState();
    useStore.setState({
      query: text,
      detail: null,
      place: { at: 'search' },
      sort: s.place.at === 'search' ? s.sort : 'relevance',
    });
  };
  return (
    <header className="mx-head">
      {detail ? (
        <button
          type="button"
          className="mx-icon"
          aria-label="Back to the list"
          title="Back (Esc)"
          onClick={() => showDetail(null)}
          data-testid="store-back"
        >
          <StoreGlyph name="back" />
        </button>
      ) : null}
      <label className="mx-field">
        <StoreGlyph name="search" />
        <input
          ref={field}
          type="text"
          value={query}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          placeholder="Search, paste an address, or say what you need"
          aria-label="Search extensions"
          onChange={(e) => type(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.metaKey) {
              e.preventDefault();
              void askAssistant(query);
            }
          }}
          data-testid="store-search"
        />
        <button
          type="button"
          className="mx-ask"
          disabled={!query.trim() || asking}
          title="Your assistant proposes extensions for these words (⌘↩)"
          onClick={() => void askAssistant(query)}
          data-testid="store-ask"
        >
          <StoreGlyph name="ai" size={13} />
          <span>Ask assistant</span>
          <kbd>⌘↩</kbd>
        </button>
      </label>
      <button
        type="button"
        className="mx-icon"
        aria-label="Close"
        title="Close"
        onClick={closeStore}
        data-testid="store-close"
      >
        <StoreGlyph name="close" />
      </button>
    </header>
  );
}

// ---- The lists ---------------------------------------------------------------------------------------------

function useList(q: Question, wait = 0) {
  const { query, kind, sort } = q;
  const key = keyOf(q);
  const found = useStore((s) => s.found[key]);
  useEffect(() => {
    const t = window.setTimeout(() => void fetchList({ query, kind, sort }), wait);
    return () => window.clearTimeout(t);
  }, [query, kind, sort, wait]);
  return found;
}

/** Cards with no words yet, so the page keeps its form while the gallery answers. */
function Ghosts({ n }: { n: number }) {
  return (
    <>
      {Array.from({ length: n }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the places of a list that is not there yet
        <div key={i} className="mx-card is-ghost" aria-hidden>
          <i />
          <span>
            <b />
            <b />
          </span>
        </div>
      ))}
    </>
  );
}

function Failed({ q, error }: { q: Question; error: string | null }) {
  return (
    <div className="mx-note" role="alert">
      <b>{error ?? 'The gallery did not answer.'}</b>
      <button
        type="button"
        className="mx-quiet"
        onClick={() => void fetchList(q)}
        data-testid="store-again"
      >
        Try again
      </button>
    </div>
  );
}

function Discover() {
  return (
    <>
      {SHELVES.map((s) => (
        <Shelf key={s.name} {...s} />
      ))}
      <p className="mx-foot">
        From Open VSX, the open gallery of extensions for VS Code. Moss asks it only while this
        store is open, and tells it nothing about your projects.
      </p>
    </>
  );
}

function Shelf({ kind, name, first }: (typeof SHELVES)[number]) {
  const q: Question = { query: '', kind, sort: 'downloadCount' };
  const found = useList(q);
  if (found?.state === 'failed')
    // One note is enough when the gallery is away: the first shelf shows it.
    return kind === null ? <Failed q={q} error={found.error} /> : null;
  return (
    <section className="mx-shelf">
      <div className="mx-shelf-head">
        <h3>{name}</h3>
        <button
          type="button"
          className="mx-quiet"
          onClick={() =>
            kind
              ? go({ at: 'kind', kind })
              : useStore.setState({ place: { at: 'search' }, sort: 'downloadCount', query: '' })
          }
        >
          See all
        </button>
      </div>
      <div className="mx-grid">
        {found?.cards.length ? (
          (kind ? found.cards : triedFirst(found.cards))
            .slice(0, first)
            .map((c) => <ExtensionCard key={c.id} card={c} />)
        ) : (
          <Ghosts n={first} />
        )}
      </div>
    </section>
  );
}

function List() {
  const place = useStore((s) => s.place);
  const query = useStore((s) => s.query).trim();
  const sort = useStore((s) => s.sort);
  const kind = place.at === 'kind' ? place.kind : null;
  const address = linkIn(query);
  const q: Question = { query: address ? '' : query, kind, sort };
  // Words come letter by letter: the gallery gets them when you stop for a moment.
  const found = useList(q, query ? 260 : 0);
  if (address) return <FromLink address={address} />;
  const name = kind ? (kindOf(kind)?.name ?? '') : query ? `“${query}”` : 'All extensions';
  const cards = found?.cards ?? [];
  return (
    <>
      <div className="mx-shelf-head is-list">
        <h3>{name}</h3>
        {found?.state === 'ready' ? (
          <small data-testid="store-total">{count(found.total)}</small>
        ) : null}
        <fieldset className="mx-sort">
          <legend>Order</legend>
          {SORTS.filter(([id]) => id !== 'relevance' || query).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={sort === id}
              className={sort === id ? 'is-on' : ''}
              onClick={() => useStore.setState({ sort: id })}
            >
              {label}
            </button>
          ))}
        </fieldset>
      </div>
      {found?.state === 'failed' ? (
        <Failed q={q} error={found.error} />
      ) : (
        <div className="mx-grid" data-testid="store-list">
          {cards.map((c) => (
            <ExtensionCard key={c.id} card={c} kind={kind} />
          ))}
          {!found || found.state === 'loading' ? <Ghosts n={cards.length ? 3 : 9} /> : null}
        </div>
      )}
      {found?.state === 'ready' && found.read === 0 ? (
        <div className="mx-note" data-testid="store-none">
          <b>Open VSX has nothing for these words.</b>
          <button type="button" className="mx-quiet" onClick={() => void askAssistant(query)}>
            Ask your assistant
          </button>
        </div>
      ) : null}
      {found?.state === 'ready' && found.read < found.total && found.read > 0 ? (
        <button
          type="button"
          className="mx-quiet mx-more"
          onClick={() => void fetchList(q, true)}
          data-testid="store-more"
        >
          Show more
        </button>
      ) : null}
    </>
  );
}

function FromLink({ address }: { address: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="mx-note" data-testid="store-link">
      <StoreGlyph name="link" size={20} />
      <b>Install from this address?</b>
      <code>{address}</code>
      <span>
        A page of Open VSX or of the VS Code marketplace, or a .vsix file. Moss asks you before it
        installs a file with code or with no signature.
      </span>
      <button
        type="button"
        className="mx-get"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void installLink(address).then((e) => {
            setBusy(false);
            if (e) showDetail(e.id);
          });
        }}
        data-testid="store-link-get"
      >
        {busy ? <Wait activity="running">Getting it</Wait> : 'Get'}
      </button>
    </div>
  );
}

// ---- The assistant -------------------------------------------------------------------------------------------

function Asked() {
  const ask = useStore((s) => s.ask);
  if (!ask) return null;
  return (
    <div className="mx-asked" data-testid="store-asked">
      <div className="mx-asked-say">
        {ask.state === 'asking' ? (
          <Orb activity="thinking" size={20} />
        ) : (
          <StoreGlyph name="ai" size={20} />
        )}
        <div>
          <small>{ask.words}</small>
          {ask.state === 'asking' ? (
            <p role="status">Looking for extensions that do this</p>
          ) : (
            <p role={ask.state === 'failed' ? 'alert' : 'status'}>
              {ask.say || (ask.picks.length ? 'These can help.' : 'Nothing that fits.')}
            </p>
          )}
        </div>
        {ask.state === 'asking' ? (
          <button
            type="button"
            className="mx-quiet"
            onClick={stopAsking}
            data-testid="store-ask-stop"
          >
            Stop
          </button>
        ) : null}
        {ask.connect ? (
          <button
            type="button"
            className="mx-get"
            onClick={() => {
              closeStore();
              openAi();
            }}
          >
            Connect
          </button>
        ) : null}
      </div>
      <div className="mx-grid">
        {ask.state === 'asking' ? <Ghosts n={3} /> : null}
        {ask.picks.map((p) => (
          <ExtensionCard key={p.card.id} card={p.card} why={p.why} />
        ))}
      </div>
      {ask.search.length ? (
        <div className="mx-use">
          <span className="mx-chip is-text">Search for</span>
          {ask.search.map((w) => (
            <button
              key={w}
              type="button"
              className="mx-chip"
              onClick={() =>
                useStore.setState({
                  query: w,
                  place: { at: 'search' },
                  sort: 'relevance',
                  detail: null,
                })
              }
            >
              {w}
            </button>
          ))}
        </div>
      ) : null}
      {ask.state === 'ready' ? (
        <p className="mx-foot">
          Moss looked each one up in Open VSX
          {ask.missing ? `, and left out ${ask.missing} that it does not have` : ''}. Your assistant
          saw your words and the names of your extensions, and nothing of your projects.
        </p>
      ) : null}
    </div>
  );
}

// ---- What you have ---------------------------------------------------------------------------------------------

function Yours() {
  const list = useExtensions((s) => s.list);
  const loaded = useExtensions((s) => s.loaded);
  if (!list.length)
    return (
      <div className="mx-note" data-testid="store-empty">
        {loaded ? (
          <>
            <b>You have no extensions yet.</b>
            <button type="button" className="mx-quiet" onClick={() => go({ at: 'discover' })}>
              Discover some
            </button>
          </>
        ) : (
          <Wait activity="reading">Reading your extensions</Wait>
        )}
      </div>
    );
  return (
    <div className="mx-yours" data-testid="store-yours">
      {list.map((e) => (
        <Mine key={e.id} ext={e} />
      ))}
    </div>
  );
}

function Mine({ ext }: { ext: Installed }) {
  // A newer version shows when the store has seen it in a list or on its page.
  const latest = useStore((s) => {
    const d = s.details[ext.id.toLowerCase()];
    return d && !('error' in d) ? d.version : null;
  });
  return (
    <article
      className={`mx-mine ${ext.enabled ? '' : 'is-off'}`}
      data-testid={`ext-mine-${ext.id}`}
    >
      <button
        type="button"
        className="mx-card-open"
        onClick={() => showDetail(ext.id)}
        aria-label={`${ext.name}, by ${ext.publisher}`}
      />
      <Picture id={ext.id} name={ext.name} data={ext.icon} size={32} />
      <div className="mx-card-text">
        <b>
          {ext.name} <small className="mx-ver">{ext.version}</small>
        </b>
        <UseParts ext={ext} most={6} />
        {ext.parts.runsCode ? <CodeLine ext={ext} /> : null}
      </div>
      {latest && latest !== ext.version ? (
        <Get id={ext.id} version={latest} name={ext.name} />
      ) : null}
      <Own ext={ext} />
    </article>
  );
}

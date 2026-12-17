/**
 * What is like the answer in front:
 *
 * - the same data as other charts, side by side;
 * - the other requests of the project, and the earlier answers of this one,
 *   that have the same fields (their names and types, never their values);
 * - the pictures of the answer: the web has pictures like them. Nothing goes
 *   out until you press the button, and then only the address of that picture.
 *
 * The answers that it compares are the ones that Pulse keeps on this Mac.
 */
import { openUrl } from '@engine';
import { useEffect, useState } from 'react';
import { Orb } from '../../../ui/fx/index.ts';
import { answersOfRepo, type StoredAnswer } from '../answers.ts';
import { usePulseUi } from '../front.ts';
import { type JsonNode, jsonDiff, parseJson } from '../json.ts';
import { useRepoRequests } from '../sets.ts';
import { type ChartKind, chartsOf, type Table } from '../shape.ts';
import {
  LIKE,
  type Likeness,
  likeness,
  pictureForWeb,
  pictureSearchUrl,
  picturesOf,
  searchUrl,
  webText,
} from '../similar.ts';
import { Minis } from './Chart.tsx';
import { Ico } from './icons.tsx';
import { patchPage } from './state.ts';
import { DiffTable, diffRows } from './Views.tsx';

/** The most answers in the list, and the largest body that a comparison reads. */
const MOST = 12;
const MAX_BODY = 400_000;

interface Like {
  key: string;
  path: string;
  answer: StoredAnswer;
  root: JsonNode;
  like: Likeness;
  /** An earlier answer of the same request. */
  own: boolean;
}

/** The kept answers of a repo that are like an answer: the nearest first, the own earlier ones after. */
async function findLike(
  repoId: string,
  path: string,
  answer: StoredAnswer,
  root: JsonNode,
): Promise<Like[]> {
  const out: Like[] = [];
  for (const kept of await answersOfRepo(repoId)) {
    const own = kept.path === path;
    // Of another request, the newest answer counts; of this one, each earlier answer.
    for (const a of own ? kept.answers : kept.answers.slice(0, 1)) {
      if (own && a.at === answer.at) continue;
      if (a.body === undefined || a.body.length > MAX_BODY) continue;
      const other = parseJson(a.body);
      if (!other) continue;
      const like = likeness(root, other);
      if (like.score < LIKE) continue;
      out.push({
        key: `${kept.path}\n${a.place ?? ''}\n${a.at}`,
        path: kept.path,
        answer: a,
        root: other,
        like,
        own,
      });
    }
  }
  return out
    .sort(
      (a, b) =>
        Number(a.own) - Number(b.own) || b.like.score - a.like.score || b.answer.at - a.answer.at,
    )
    .slice(0, MOST);
}

const when = (at: number) =>
  new Date(at).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** What two answers do not share, in a few words. */
function Fields({ like }: { like: Likeness }) {
  const list = (names: string[]) =>
    names.length > 8 ? [...names.slice(0, 8), `${names.length - 8} more`] : names;
  if (like.gone.length + like.added.length === 0)
    return <p className="pr-note">Both have the same fields.</p>;
  return (
    <div className="pr-simf">
      {like.gone.length > 0 ? (
        <p>
          <span>Only here</span>
          {list(like.gone).map((f) => (
            <code key={f}>{f}</code>
          ))}
        </p>
      ) : null}
      {like.added.length > 0 ? (
        <p>
          <span>Only there</span>
          {list(like.added).map((f) => (
            <code key={f}>{f}</code>
          ))}
        </p>
      ) : null}
    </div>
  );
}

function LikeRow({
  item,
  title,
  root,
  onOpen,
}: {
  item: Like;
  title: string;
  root: JsonNode;
  onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { answer: a, like } = item;
  return (
    <div className={`pr-simr ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-testid="pulse-similar-row"
      >
        <Ico name="chev" size={11} />
        <span className="pr-mth is-sm">{a.method}</span>
        <span className="pr-simt" title={item.path}>
          {item.own ? when(a.at) : title}
        </span>
        <span className="pr-quiet">
          {a.status}
          {a.place ? ` · ${a.place}` : ''}
          {item.own ? '' : ` · ${when(a.at)}`}
        </span>
        <b title="The share of the fields that both have">{Math.round(like.score * 100)}%</b>
      </button>
      {open ? (
        <div className="pr-simd">
          <Fields like={like} />
          {item.own ? (
            <DiffTable
              rows={diffRows(jsonDiff(item.root, root), root, 40)}
              left={when(a.at)}
              right="now"
            />
          ) : (
            <button type="button" className="pr-btn is-sm" onClick={onOpen}>
              <Ico name="open" size={12} />
              Open the request
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function SimilarView({
  repoId,
  path,
  answer,
  root,
  table,
  kind,
  onChart,
}: {
  repoId: string;
  path: string;
  answer: StoredAnswer;
  root: JsonNode | null;
  table: Table | null;
  kind: ChartKind | null;
  onChart(k: ChartKind): void;
}) {
  const [found, setFound] = useState<Like[] | null>(null);
  const requests = useRepoRequests(repoId);
  useEffect(() => {
    let live = true;
    setFound(null);
    if (!root) return;
    void findLike(repoId, path, answer, root)
      .catch(() => [] as Like[])
      .then((r) => {
        if (live) setFound(r);
      });
    return () => {
      live = false;
    };
  }, [repoId, path, answer, root]);
  const titleOf = (p: string) => requests?.requests.find((r) => r.path === p)?.title ?? p;
  const pictures = root ? picturesOf(root) : [];
  const others = found?.filter((f) => !f.own) ?? [];
  const own = found?.filter((f) => f.own) ?? [];
  const row = (f: Like) => (
    <LikeRow
      key={f.key}
      item={f}
      title={titleOf(f.path)}
      root={root as JsonNode}
      onOpen={() => {
        patchPage(repoId, path, { front: false });
        usePulseUi.setState({
          curl: false,
          roomOpen: f.path,
          roomPage: 'request',
          roomSet: f.path.split('/').slice(0, -1).join('/'),
        });
      }}
    />
  );
  return (
    <div className="pr-sim" data-testid="pulse-similar">
      <section>
        <h4>The same data as other charts</h4>
        {table && chartsOf(table).length > 0 ? (
          <Minis table={table} kind={kind} onPick={onChart} />
        ) : (
          <p className="pr-note">A list of records with a number gives charts.</p>
        )}
      </section>
      <section>
        <h4>
          In this project <span>by their fields · nothing leaves this Mac</span>
        </h4>
        {!root ? (
          <p className="pr-note">Pulse compares JSON answers.</p>
        ) : found === null ? (
          <p className="pr-note">
            <Orb activity="reading" size={20} /> Reading the kept answers
          </p>
        ) : (
          <>
            {others.map(row)}
            {own.length > 0 ? (
              <>
                <h5>Earlier answers of this request</h5>
                {own.map(row)}
              </>
            ) : null}
            {others.length === 0 ? (
              <p className="pr-note">
                No other request gave an answer like this one yet. Pulse compares the answers that
                it keeps on this Mac.
              </p>
            ) : null}
          </>
        )}
      </section>
      {pictures.length > 0 ? (
        <section>
          <h4>
            Pictures on the web <span>a search gets only the address of the picture</span>
          </h4>
          {pictures.map((p) => {
            const web = pictureForWeb(p);
            const url = new URL(p);
            return (
              <div key={p} className="pr-simp">
                <Ico name="picture" size={14} />
                <span className="pr-simt" title={p}>
                  {url.pathname.split('/').pop()} <small>{url.host}</small>
                </span>
                {web.ok ? null : <span className="pr-quiet">{web.why}</span>}
                <button
                  type="button"
                  className="pr-btn is-ghost is-sm"
                  disabled={!web.ok}
                  title="Opens Google in your browser with the address of this picture"
                  onClick={() => web.ok && openUrl(pictureSearchUrl(web.url))}
                  data-testid="pulse-similar-pictures"
                >
                  <Ico name="search" size={12} />
                  Similar pictures
                </button>
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}

/** The words of an error, and a search of the web for them: you see and change the words before they go. */
export function ErrorLine({ code, words }: { code: string | null; words: string | null }) {
  const start = webText([code, words].filter(Boolean).join(' ')) ?? webText(code ?? '') ?? '';
  const [text, setText] = useState<string | null>(null);
  const query = text === null ? null : webText(text);
  const go = () => {
    if (!query) return;
    openUrl(searchUrl(query));
    setText(null);
  };
  return (
    <div className="pr-errl" data-testid="pulse-error-line">
      {text === null ? (
        <>
          {words ? <span title={words}>{words}</span> : null}
          <button
            type="button"
            className="pr-link"
            onClick={() => setText(start)}
            data-testid="pulse-search-error"
          >
            <Ico name="search" size={12} />
            Search the web
          </button>
        </>
      ) : (
        <>
          <Ico name="search" size={13} />
          <input
            className="pr-input"
            value={text}
            aria-label="Words to search for on the web"
            // The button asks for the field.
            // biome-ignore lint/a11y/noAutofocus: the field opens from its button
            autoFocus
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') go();
              else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setText(null);
              }
            }}
          />
          <button
            type="button"
            className="pr-btn is-pri is-sm"
            disabled={!query}
            title={
              query || !text.trim()
                ? 'Opens Google in your browser with these words'
                : 'These words hold what looks like a key or a private address: they stay on this Mac'
            }
            onClick={go}
            data-testid="pulse-search-go"
          >
            Search in browser
          </button>
          <button
            type="button"
            className="pr-btn is-ghost is-sm is-icon"
            aria-label="Close the search"
            onClick={() => setText(null)}
          >
            <Ico name="x" size={10} />
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The Sentence layout of a request (Settings → Pulse request → Sentence):
 * the request reads as one sentence. "Get payments from staging v2 where
 * status is succeeded and limit is 5, signed with payments.token. Then check
 * 2 things and keep lastPayment." Each word in a box is a part: a click
 * opens its card. The method and the address stay under it as text that you
 * can change, and the answer replies as a sentence too.
 */

import { type CSSProperties, useLayoutEffect, useRef } from 'react';
import { Orb } from '../../../ui/fx/index.ts';
import { versionOf } from '../collections.ts';
import type { RequestDoc } from '../format.ts';
import type { RequestInfo } from '../repo.ts';
import { runKey, setPlace, usePulse } from '../run.ts';
import { useRequests } from '../sets.ts';
import { AnswerPanel } from './AnswerPanel.tsx';
import { AssistDock } from './Assist.tsx';
import { sendShown } from './act.ts';
import { authOf } from './auth.ts';
import { shownLine } from './edits.ts';
import { Floats } from './Floats.tsx';
import { Ico } from './icons.tsx';
import { LineFoot, RequestLine } from './Line.tsx';
import { useLean } from './motion.tsx';
import { ReqHead } from './Request.tsx';
import { anchorOf, openStudio, type PartId, togglePart, usePage, useRoomUi } from './state.ts';
import { useResolved } from './values.ts';

const VERBS: Record<string, string> = {
  GET: 'Get',
  POST: 'Post to',
  PUT: 'Put',
  PATCH: 'Patch',
  DELETE: 'Delete',
  HEAD: 'Look at',
  OPTIONS: 'Ask about',
};

/** The thing of an address: its last plain segment ("payments"), without values. */
function resourceOf(url: string): string {
  const path =
    url
      .replace(/^[^/]*\/\/[^/]+/, '')
      .replace(/^\{\{[^}]+\}\}/g, '')
      .split(/[?#]/)[0] ?? '';
  const parts = path.split('/').filter((p) => p && !/^\{\{.*\}\}$/.test(p) && !/^v\d+$/i.test(p));
  return parts[parts.length - 1] ?? 'the root';
}

function queryOf(url: string): Array<[string, string]> {
  const q = url.split('#')[0]?.split('?').slice(1).join('?') ?? '';
  return q
    .split('&')
    .filter(Boolean)
    .map((p) => {
      const eq = p.indexOf('=');
      return [eq < 0 ? p : p.slice(0, eq), eq < 0 ? '' : p.slice(eq + 1)];
    });
}

/** The names that the post-response script keeps: pulse.values.set("name", …). */
function keptBy(doc: RequestDoc): string[] {
  const code = doc.post?.kind === 'inline' ? doc.post.code : '';
  return [
    ...new Set(
      [...code.matchAll(/values\.set\(\s*["'`]([\w.-]+)["'`]/g)].map((m) => m[1] as string),
    ),
  ];
}

function list(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

export function SentencePage({
  repoId,
  info,
  places,
}: {
  repoId: string;
  info: RequestInfo;
  places: string[];
}) {
  const resolved = useResolved(repoId, info.path);
  const assist = useRoomUi((s) => s.assist);
  const page = usePage(repoId, info.path);
  const repo = useRequests((s) => s.repos[repoId]);
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]);
  const box = useRef<HTMLDivElement | null>(null);
  const send = useRef<HTMLButtonElement | null>(null);
  useLean(send);
  const doc = info.doc;
  // The sentence reads the line that shows: the one of the file, or the one that you typed.
  const { method, url } = shownLine(doc, page.line);
  const at = repo ? versionOf(repo.collections, info.path) : null;
  const auth = authOf(doc, info.path, repoId);
  const secret =
    /\{\{secret:([^}]+)\}\}/.exec(auth.value ?? '')?.[1] ??
    (auth.value?.includes('{{token}}') ? 'a token' : null);
  const query = queryOf(url);
  const kept = keptBy(doc);
  const out = run?.phase === 'sending' || run?.phase === 'waiting';
  const fresh = !!run?.shot?.fresh && run.phase === 'done';
  const liveSend = resolved.live && method !== 'GET';

  // The words come in once when the page opens; Send presses for a new answer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays when the page opens
  useLayoutEffect(() => {
    box.current?.classList.add('is-cascade');
    const t = window.setTimeout(() => box.current?.classList.remove('is-cascade'), 1400);
    return () => window.clearTimeout(t);
  }, [info.path]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays for a new answer only
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !fresh) return;
    el.classList.remove('is-go');
    void el.offsetWidth;
    el.classList.add('is-go');
  }, [run?.shot?.n]);

  let k = 0;
  const style = () => ({ '--k': k++ }) as CSSProperties;
  const open = (part: PartId) => (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (part === 'scripts') {
      openStudio(repoId, info.path, doc.post ? 'post' : 'pre', {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      });
      return;
    }
    togglePart(repoId, info.path, part, anchorOf(e.currentTarget));
  };
  const tok = (cls: string, part: PartId, label: React.ReactNode, title?: string) => (
    <button
      type="button"
      className={`pr-tok ${cls}`}
      style={style()}
      aria-expanded={part !== 'scripts' && page.pop === part}
      title={title}
      onClick={open(part)}
    >
      {label}
    </button>
  );

  return (
    <div className="pr-col" data-testid="pulse-request">
      <ReqHead repoId={repoId} info={info} />
      <div ref={box} className={`pr-sentence ${out ? 'is-out' : ''}`} data-testid="pulse-sentence">
        <p className="pr-sent">
          <span className="pr-verb" style={style()}>
            {VERBS[method] ?? method}
          </span>{' '}
          {tok('is-res', 'query', resourceOf(url), url)} from{' '}
          <span className="pr-tok is-place" style={style()}>
            <i />
            {resolved.place ?? 'no place'}
            {places.length > 1 ? (
              <select
                aria-label="Place"
                value={resolved.place ?? ''}
                onChange={(e) => setPlace(repoId, e.target.value)}
              >
                {places.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            ) : null}
          </span>
          {at ? (
            <>
              {' '}
              {tok('is-ver', 'query', at.version.name, `${at.collection.name} ${at.version.name}`)}
            </>
          ) : null}
          {query.length > 0 ? (
            <>
              {' '}
              where{' '}
              {query.map(([n, v], i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a query can name a field twice
                <span key={`${n}:${i}`}>
                  {i > 0 ? (i === query.length - 1 ? ' and ' : ', ') : ''}
                  {tok(
                    'is-q',
                    'query',
                    <>
                      {n} is <b>{v || 'set'}</b>
                    </>,
                  )}
                </span>
              ))}
            </>
          ) : null}
          {tok('is-add', 'query', '+', 'Add a field')}
          {secret ? (
            <>
              , signed with{' '}
              {tok(
                'is-auth',
                'auth',
                <>
                  <Ico name="lock" size={14} />
                  {secret}
                </>,
              )}
            </>
          ) : null}
          {doc.checks.length > 0 || kept.length > 0 || doc.pre || doc.post ? (
            <>
              . Then{' '}
              {doc.checks.length > 0
                ? tok(
                    'is-script',
                    'checks',
                    `check ${doc.checks.length} ${doc.checks.length === 1 ? 'thing' : 'things'}`,
                  )
                : null}
              {doc.checks.length > 0 && (kept.length > 0 || doc.post) ? ' and ' : null}
              {kept.length > 0
                ? tok('is-script', 'scripts', `keep ${list(kept)}`)
                : doc.post
                  ? tok('is-script', 'scripts', 'run its script')
                  : null}
              {doc.pre && doc.checks.length === 0 && kept.length === 0 && !doc.post
                ? tok('is-script', 'scripts', 'set it up first')
                : null}
              .
            </>
          ) : (
            '.'
          )}
        </p>
        <div className="pr-rawl">
          <span className="pr-cap">As text</span>
          <RequestLine repoId={repoId} info={info} values={resolved.values} />
          <button
            ref={send}
            type="button"
            className={`pr-send ${liveSend ? 'is-live' : ''}`}
            aria-label={liveSend ? 'Send to a live place' : 'Send'}
            title={liveSend ? 'Send to a live place: Pulse asks first' : 'Send ⌘↩'}
            disabled={out}
            data-send={info.path}
            onClick={() => void sendShown(repoId, info.path)}
            data-testid="pulse-send"
          >
            {out ? (
              <Orb activity={run?.phase === 'waiting' ? 'signin' : 'running'} size={20} />
            ) : (
              <Ico name="send" size={14} stroke={2} />
            )}
            <i className="pr-ring" aria-hidden />
          </button>
        </div>
        <LineFoot repoId={repoId} info={info} />
      </div>
      <div className={`pr-reply ${fresh ? 'is-land' : ''}`}>
        <AnswerPanel
          repoId={repoId}
          path={info.path}
          where="sentence"
          places={places}
          live={resolved.live}
        />
      </div>
      {assist ? <AssistDock repoId={repoId} info={info} /> : null}
      <Floats repoId={repoId} info={info} resolved={resolved} />
    </div>
  );
}

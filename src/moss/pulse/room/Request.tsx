/**
 * The page of one request in the room of Pulse. Its layout is a setting of
 * Moss (Settings → Pulse request): Capsule (here), Dialogue or Sentence.
 *
 * Capsule: one capsule holds the method, the address with its values, Copy
 * as code and Send. The parts sit under it as chips (Query, Auth, Headers,
 * Body, Scripts, Checks, and Settings behind the gear); a chip opens one
 * small card. The answer gets the room below, with its eight views.
 */

import { useLayoutEffect, useRef } from 'react';
import { Orb } from '../../../ui/fx/index.ts';
import { openFile } from '../../docs.ts';
import { openRoom } from '../../moss.ts';
import { useCode } from '../../store.ts';
import { versionOf } from '../collections.ts';
import { partsOf, type RequestDoc } from '../format.ts';
import { noteRun, usePulseUi } from '../front.ts';
import { PlanCard, usePlanFor } from '../Plan.tsx';
import { PlaceSwitch } from '../parts.tsx';
import { openRequestPlan } from '../plan.ts';
import type { RequestInfo } from '../repo.ts';
import { runKey, sendRequest, usePulse } from '../run.ts';
import { useRequests } from '../sets.ts';
import { AnswerPanel } from './AnswerPanel.tsx';
import { AssistDock, AssistToggle } from './Assist.tsx';
import { authOf } from './auth.ts';
import { Floats } from './Floats.tsx';
import { Ico } from './icons.tsx';
import { useLean } from './motion.tsx';
import {
  anchorOf,
  openStudio,
  type PartId,
  patchPage,
  togglePart,
  usePage,
  useRoomUi,
} from './state.ts';
import { TrayPill } from './Tray.tsx';
import { type Resolved, useResolved } from './values.ts';

/** Send a request from the room: a request that is not a GET to a live place shows its plan first. */
export function sendNow(repoId: string, path: string, doc: RequestDoc, live: boolean): void {
  if (live && doc.method && doc.method !== 'GET') {
    void openRequestPlan(repoId, path, 'room');
    return;
  }
  noteRun(repoId, path, 'send');
  void sendRequest(repoId, path);
}

/** Open the file of a request in the IDE that you used last. */
export function openInIde(repoId: string, path: string): void {
  openRoom(useCode.getState().ide);
  void openFile(repoId, path);
}

/** The head of the page: the way back to the set, Changes to write, Assist and the place. */
export function ReqHead({
  repoId,
  info,
  extra,
}: {
  repoId: string;
  info: RequestInfo;
  extra?: React.ReactNode;
}) {
  const repo = useRequests((s) => s.repos[repoId]);
  const at = repo ? versionOf(repo.collections, info.path) : null;
  const back = at
    ? `${at.collection.name} ${at.version.name}`
    : info.path.split('/').slice(0, -1).join('/') || 'the root';
  return (
    <div className="pr-head">
      <div className="pr-crumb">
        <button
          type="button"
          className="pr-link"
          onClick={() => usePulseUi.setState({ roomPage: 'sets', roomOpen: null })}
          data-testid="pulse-back"
        >
          {back}
        </button>
        <span>/</span>
        <b>{info.title}</b>
      </div>
      <div className="pr-end">
        {extra}
        <TrayPill repoId={repoId} />
        <AssistToggle />
        <PlaceSwitch repoId={repoId} />
      </div>
    </div>
  );
}

/** The address of a request: its values as soft chips, its secrets as masked chips, the query quiet. */
export function AddressText({ url, values }: { url: string; values: ReadonlyMap<string, string> }) {
  const parts = partsOf(url, values);
  let inQuery = false;
  return (
    <>
      {parts.map((p, i) => {
        if (p.kind === 'value')
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <span key={i} className="pr-vc" title={p.value ?? 'No value in this place'}>
              {`{{${p.name}}}`}
            </span>
          );
        if (p.kind === 'secret')
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <span key={i} className="pr-sec">
              <Ico name="lock" size={11} />
              {p.name}
            </span>
          );
        const q = p.text.indexOf('?');
        if (inQuery || q < 0)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <span key={i} className={inQuery ? 'pr-q' : ''}>
              {p.text}
            </span>
          );
        inQuery = true;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
          <span key={i}>
            {p.text.slice(0, q)}
            <span className="pr-q">{p.text.slice(q)}</span>
          </span>
        );
      })}
    </>
  );
}

/** The capsule: method, address, Copy as code and Send. */
export function Capsule({
  repoId,
  info,
  resolved,
  copy = true,
}: {
  repoId: string;
  info: RequestInfo;
  resolved: Resolved;
  copy?: boolean;
}) {
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]);
  const copyOpen = usePage(repoId, info.path).copy;
  const send = useRef<HTMLButtonElement | null>(null);
  const caps = useRef<HTMLDivElement | null>(null);
  useLean(send);
  const out = run?.phase === 'sending' || run?.phase === 'waiting';
  const fresh = !!run?.shot?.fresh && run.phase === 'done';
  // A new answer: Send presses, its ring goes out, a light runs along the capsule (once).
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays for a new answer only
  useLayoutEffect(() => {
    const el = caps.current;
    if (!el || !fresh) return;
    el.classList.remove('is-go');
    void el.offsetWidth;
    el.classList.add('is-go');
  }, [run?.shot?.n]);
  const doc = info.doc;
  const liveSend = resolved.live && !!doc.method && doc.method !== 'GET';
  return (
    <div ref={caps} className={`pr-caps ${out ? 'is-out' : ''}`} data-testid="pulse-capsule">
      <span className="pr-mth">{doc.method ?? '—'}</span>
      <div className="pr-adr" title={info.doc.url ?? ''}>
        <AddressText url={doc.url ?? ''} values={resolved.values} />
      </div>
      {copy ? (
        <button
          type="button"
          className="pr-cbtn"
          aria-label="Copy as code"
          title="Copy as code"
          aria-expanded={copyOpen}
          onClick={(e) => {
            const _r = e.currentTarget.getBoundingClientRect();
            patchPage(repoId, info.path, {
              copy: !copyOpen,
              pop: null,
              lens: null,
              tries: false,
              popAt: anchorOf(e.currentTarget, 'right'),
            });
          }}
          data-testid="pulse-copy-code"
        >
          <Ico name="copy" size={15} />
        </button>
      ) : null}
      <button
        ref={send}
        type="button"
        className={`pr-send ${liveSend ? 'is-live' : ''}`}
        aria-label={liveSend ? 'Send to a live place' : 'Send'}
        title={liveSend ? 'Send to a live place: Pulse asks first' : 'Send ⌘↩'}
        disabled={out}
        data-send={info.path}
        onClick={() => sendNow(repoId, info.path, doc, resolved.live)}
        data-testid="pulse-send"
      >
        {out ? (
          <Orb activity={run?.phase === 'waiting' ? 'signin' : 'running'} size={20} />
        ) : (
          <Ico name="send" size={17} stroke={2} />
        )}
        <i className="pr-ring" aria-hidden />
      </button>
      <i className="pr-streak" aria-hidden />
    </div>
  );
}

/** The kind of a body for its chip. */
function bodyKindOf(doc: RequestDoc): string | null {
  if (doc.body === null || doc.body === '') return null;
  const ct =
    doc.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value.toLowerCase() ?? '';
  if (ct.includes('multipart')) return 'Files';
  if (ct.includes('x-www-form-urlencoded')) return 'Form';
  try {
    JSON.parse(doc.body.replace(/\{\{[^}]+\}\}/g, '0'));
    return 'JSON';
  } catch {
    return 'Text';
  }
}

/** The chips of the parts, under the capsule. */
export function Chips({
  repoId,
  info,
  ideas,
}: {
  repoId: string;
  info: RequestInfo;
  ideas: boolean;
}) {
  const page = useRoomUi((s) => s.pages[`${repoId}:${info.path}`]);
  const doc = info.doc;
  const query = (() => {
    const q = (doc.url ?? '').split('?')[1];
    return q ? q.split('&').filter(Boolean).length : 0;
  })();
  const auth = authOf(doc, info.path, repoId);
  const own = doc.headers.filter((h) => h.name.toLowerCase() !== 'authorization').length;
  const body = bodyKindOf(doc);
  const pre = !!(doc as RequestDoc & { pre?: unknown }).pre;
  const post = !!(doc as RequestDoc & { post?: unknown }).post;
  const chips: Array<{ id: PartId; name: string; value: string | null; has: boolean }> = [
    { id: 'query', name: 'Query', value: query ? String(query) : null, has: query > 0 },
    { id: 'auth', name: 'Auth', value: auth.label, has: auth.from !== 'none' },
    { id: 'headers', name: 'Headers', value: own ? String(own) : null, has: own > 0 },
  ];
  if (body) chips.push({ id: 'body', name: 'Body', value: body, has: true });
  chips.push(
    {
      id: 'scripts',
      name: 'Scripts',
      value: [pre ? 'pre' : '', post ? 'post' : ''].filter(Boolean).join(' · ') || null,
      has: pre || post,
    },
    {
      id: 'checks',
      name: 'Checks',
      value: doc.checks.length ? String(doc.checks.length) : null,
      has: doc.checks.length > 0,
    },
  );
  const open = (part: PartId, el: HTMLElement) => {
    if (part === 'scripts') {
      const r = el.getBoundingClientRect();
      openStudio(repoId, info.path, pre || !post ? 'pre' : 'post', {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      });
      return;
    }
    const _r = el.getBoundingClientRect();
    togglePart(repoId, info.path, part, anchorOf(el));
  };
  return (
    <div className="pr-chips" role="toolbar" aria-label="Parts of the request">
      {chips.map((c) => {
        const ideaChip = ideas && c.id === 'checks';
        return (
          <button
            key={c.id}
            type="button"
            className={`pr-chip ${c.has ? 'is-has' : ''} ${ideaChip ? 'is-ideas is-shine' : ''}`}
            aria-expanded={page?.pop === c.id}
            onClick={(e) => open(c.id, e.currentTarget)}
            data-c={c.id}
            data-testid={`pulse-chip-${c.id}`}
          >
            <i className="pr-dot" aria-hidden />
            {c.name}
            {c.value ? <b>{c.value}</b> : null}
            {ideaChip ? (
              <span className="pr-ideas">
                <Ico name="spark" size={11} stroke={1.8} />
                ideas
              </span>
            ) : null}
          </button>
        );
      })}
      <button
        type="button"
        className="pr-chip is-icon"
        aria-label="Settings"
        title="Settings"
        aria-expanded={page?.pop === 'settings'}
        onClick={(e) => open('settings', e.currentTarget)}
        data-testid="pulse-chip-settings"
      >
        <Ico name="gear" size={14} />
      </button>
    </div>
  );
}

/** The Capsule layout. */
export function CapsulePage({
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
  const plan = usePlanFor('room', repoId, { path: info.path });
  return (
    <div className="pr-col" data-testid="pulse-request">
      <ReqHead repoId={repoId} info={info} />
      <div className="pr-hero">
        <Capsule repoId={repoId} info={info} resolved={resolved} />
        <Chips repoId={repoId} info={info} ideas={assist} />
      </div>
      {plan?.single ? <PlanCard plan={plan} where="room" /> : null}
      <AnswerPanel
        repoId={repoId}
        path={info.path}
        where="room"
        places={places}
        live={resolved.live}
      />
      {assist ? <AssistDock repoId={repoId} info={info} /> : null}
      <Floats repoId={repoId} info={info} resolved={resolved} />
    </div>
  );
}

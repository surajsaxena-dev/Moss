/**
 * The cards that float over the page of a request: the card of a part (under
 * its chip), the lens (a value of the answer), the tries and Copy as code.
 * One card is open at a time; Esc or a click outside closes it.
 *
 * A card of a part is a small form. Its changes stay in the card until you
 * choose: "Send as a try" sends the changed request and keeps the file as it
 * is; "Save" writes the file (Rumi asks for the consent "write" first). A
 * card never writes by itself. What comes from an answer (the lens) waits in
 * "Changes to write".
 */
import { openUrl } from '@engine';
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from '../../../ui/toast.ts';
import { useMoss } from '../../moss.ts';
import { parseCheck, parsePath } from '../checks.ts';
import { fromRoot, toCurl, toFetch, toPython } from '../curl.ts';
import {
  addChecks,
  bodyFileOf,
  dirOf,
  fileFrom,
  parseRequest,
  type RequestDoc,
  sentFile,
  setSetting,
} from '../format.ts';
import { type JsonNode, nodeAt, parseJson } from '../json.ts';
import { usePending } from '../pending.ts';
import { fileType } from '../pipeline.ts';
import { type RequestInfo, textOf } from '../repo.ts';
import { runKey, usePulse } from '../run.ts';
import { runValuesOf, setRunValues } from '../scripts.ts';
import { useRequests } from '../sets.ts';
import {
  isPictureUrl,
  pictureForWeb,
  pictureSearchUrl,
  searchUrl,
  valueForWeb,
} from '../similar.ts';
import { pinTry, type Try, triesDiff, useTriesOf } from '../tries.ts';
import { askFor } from './Assist.tsx';
import { proposeEdit, proposeValue, saveEdit, sendTry, sentNow, shownText } from './act.ts';
import { authOf } from './auth.ts';
import {
  applyOps,
  lineOps,
  type Op,
  opsFromTry,
  removeCheck,
  type SentRequest,
  shownLine,
} from './edits.ts';
import { chooseFile, FileRow } from './Files.tsx';
import { Ico } from './icons.tsx';
import { SlideBar } from './motion.tsx';
import { closeCards, type PartId, patchPage, usePage, useRoomUi } from './state.ts';
import type { Resolved } from './values.ts';

/**
 * The place of a card in the room: under its anchor, inside the room. With
 * `tall` (about how high the card is), it goes over its anchor when there is
 * no room under it.
 */
function placeAt(
  at: { left: number; top: number; bottom: number } | null,
  width: number,
  edge: 'left' | 'right',
  tall = 0,
): CSSProperties {
  const main =
    document.querySelector<HTMLElement>('.pr-frontb') ??
    document.querySelector<HTMLElement>('.pr-main');
  const max = (main?.clientWidth ?? 1000) - width - 12;
  if (!at) return { left: Math.max(12, max / 2), top: (main?.scrollTop ?? 0) + 120 };
  const left = Math.max(12, Math.min(max, edge === 'right' ? at.left - width : at.left - 14));
  if (main && tall > 0) {
    const under = main.scrollTop + main.clientHeight - at.bottom;
    const over = at.top - main.scrollTop;
    if (under < tall && over > tall) return { left, top: at.top - 8, translate: '0 -100%' };
  }
  return { left, top: at.bottom + 8 };
}

/** A text with its secrets as masked chips and its values as soft chips. */
export function MaskedText({ text }: { text: string }) {
  const parts = text.split(
    /(\{\{secret:[a-z0-9][a-z0-9._-]{0,63}\}\}|\{\{\s*[A-Za-z_][\w.-]*\s*\}\})/,
  );
  return (
    <>
      {parts.map((p, i) => {
        const secret = /^\{\{secret:(.+)\}\}$/.exec(p);
        if (secret)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a text keep their order
            <span key={i} className="pr-sec">
              <Ico name="lock" size={11} />
              {secret[1]}
            </span>
          );
        if (/^\{\{/.test(p))
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a text keep their order
            <span key={i} className="pr-vc">
              {p}
            </span>
          );
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a text keep their order
        return <span key={i}>{p}</span>;
      })}
    </>
  );
}

/** The switch of a row. */
function Switch({
  on,
  label,
  onChange,
}: {
  on: boolean;
  label: string;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      className="pr-switch"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
    >
      <i />
    </button>
  );
}

/** The buttons of a card with changes: send them as a try, or save them to the file. */
function Foot({
  dirty,
  note,
  onTry,
  onSave,
  saveOnly = false,
}: {
  dirty: boolean;
  note: ReactNode;
  onTry?: () => void;
  onSave: () => void;
  saveOnly?: boolean;
}) {
  return (
    <>
      {note ? <p className="pr-note">{note}</p> : null}
      {dirty ? (
        <div className="pr-fbtns">
          {!saveOnly && onTry ? (
            <button
              type="button"
              className="pr-btn is-sm"
              onClick={onTry}
              data-testid="pulse-card-try"
            >
              <Ico name="send" size={12} />
              Send as a try
            </button>
          ) : null}
          <button
            type="button"
            className="pr-btn is-sm is-pri"
            onClick={onSave}
            data-testid="pulse-card-save"
          >
            Save to the file
          </button>
        </div>
      ) : null}
    </>
  );
}

// ---- Query ------------------------------------------------------------------------------------------

interface Row {
  name: string;
  value: string;
  on: boolean;
  /** A row that you added in the card: its name is a field too. */
  fresh?: boolean;
}

function queryRows(url: string): Row[] {
  const q = url.split('#')[0]?.split('?').slice(1).join('?') ?? '';
  return q
    .split('&')
    .filter(Boolean)
    .map((p) => {
      const eq = p.indexOf('=');
      return { name: eq < 0 ? p : p.slice(0, eq), value: eq < 0 ? '' : p.slice(eq + 1), on: true };
    });
}

function sourceText(r: Resolved, name: string): string {
  const s = r.sources.get(name);
  if (!s) return `no value in ${r.place ?? 'this place'}`;
  if (s.source === 'run') return 'a script of this run';
  if (s.source === 'version') return 'version.pulse';
  if (s.source === 'request') return 'this request';
  return s.file?.split('/').pop() ?? `${r.place}.values`;
}

function QueryCard({ repoId, info, resolved }: CardProps) {
  // The address that shows: the one that you typed in the page, or the one of the file.
  const typed = usePage(repoId, info.path).line;
  const { url } = shownLine(info.doc, typed);
  const start = useMemo(() => queryRows(url), [url]);
  const [rows, setRows] = useState<Row[]>(start);
  useEffect(() => setRows(start), [start]);
  const base = url.split('?')[0] ?? url;
  const next = (() => {
    const on = rows.filter((r) => r.on && r.name.trim() !== '');
    return on.length > 0
      ? `${base}?${on.map((r) => (r.value === '' ? r.name : `${r.name}=${r.value}`)).join('&')}`
      : base;
  })();
  const dirty = next !== url;
  const ops: Op[] = [...lineOps(info.doc, typed), { kind: 'url', value: next }];
  const names = [
    ...new Set([...url.matchAll(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g)].map((m) => m[1] as string)),
  ];
  const set = (i: number, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <>
      <div className="pr-fh">
        Query
        <span className="pr-cap">
          {rows.length} {rows.length === 1 ? 'field' : 'fields'}
        </span>
      </div>
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows of the card keep their order
        <div key={i} className={`pr-row ${r.on ? '' : 'is-off'}`}>
          {r.fresh ? (
            <input
              className="pr-in pr-k"
              value={r.name}
              placeholder="name"
              aria-label="Name"
              onChange={(e) => set(i, { name: e.target.value })}
            />
          ) : (
            <span className="pr-k" title={r.name}>
              {r.name}
            </span>
          )}
          <input
            className="pr-in pr-v"
            value={r.value}
            aria-label={`Value of ${r.name || 'the field'}`}
            onChange={(e) => set(i, { value: e.target.value })}
          />
          <Switch
            on={r.on}
            label={`Send ${r.name || 'the field'}`}
            onChange={(on) => set(i, { on })}
          />
        </div>
      ))}
      {rows.length === 0 ? <p className="pr-empty">No query in this address.</p> : null}
      <button
        type="button"
        className="pr-link is-add"
        onClick={() => setRows((rs) => [...rs, { name: '', value: '', on: true, fresh: true }])}
      >
        + Add a field
      </button>
      <Foot
        dirty={dirty}
        note={
          names.length > 0
            ? names.map((n, i) => (
                <span key={n}>
                  {i > 0 ? '. ' : ''}
                  <span className="pr-mono">{n}</span> comes from {sourceText(resolved, n)}
                </span>
              ))
            : null
        }
        onTry={() => void sendTry(repoId, info.path, ops)}
        onSave={() => void saveEdit(repoId, info.path, (t) => applyOps(t, ops))}
      />
    </>
  );
}

// ---- Auth -------------------------------------------------------------------------------------------

type AuthKind = 'none' | 'bearer' | 'basic' | 'key' | 'request';
const AUTH_KINDS: ReadonlyArray<{ id: AuthKind; name: string }> = [
  { id: 'none', name: 'None' },
  { id: 'bearer', name: 'Bearer' },
  { id: 'basic', name: 'Basic' },
  { id: 'key', name: 'API key' },
  { id: 'request', name: 'From a request' },
];
const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function secretOf(value: string | null | undefined): string {
  return /\{\{secret:([a-z0-9][a-z0-9._-]{0,63})\}\}/.exec(value ?? '')?.[1] ?? '';
}

function authStart(doc: RequestDoc): { kind: AuthKind; secret: string; header: string } {
  const own = doc.headers.find((h) => h.name.toLowerCase() === 'authorization');
  const token = (doc.settings as { token?: unknown }).token;
  if (own && token && /\{\{\s*token\s*\}\}/.test(own.value))
    return { kind: 'request', secret: '', header: 'X-API-Key' };
  if (own && /^bearer\s/i.test(own.value))
    return { kind: 'bearer', secret: secretOf(own.value), header: 'X-API-Key' };
  if (own && /^basic\s/i.test(own.value))
    return { kind: 'basic', secret: secretOf(own.value), header: 'X-API-Key' };
  const key = doc.headers.find((h) => /api[-_]?key|^x-.*key$/i.test(h.name) && secretOf(h.value));
  if (key) return { kind: 'key', secret: secretOf(key.value), header: key.name };
  return { kind: own ? 'bearer' : 'none', secret: secretOf(own?.value), header: 'X-API-Key' };
}

function AuthCard({ repoId, info }: CardProps) {
  const doc = info.doc;
  const auth = authOf(doc, info.path, repoId);
  const start = useMemo(() => authStart(doc), [doc]);
  const [own, setOwn] = useState(auth.from === 'own' || start.kind !== 'none');
  const [kind, setKind] = useState<AuthKind>(start.kind);
  const [secret, setSecret] = useState(start.secret);
  const [header, setHeader] = useState(start.header);
  const repo = useRequests((s) => s.repos[repoId]);
  const near = (repo?.requests ?? []).filter(
    (r) => dirOf(r.path) === dirOf(info.path) && r.path !== info.path,
  );
  const tokenNow = (doc.settings as { token?: { path: string; from: string } }).token;
  const [login, setLogin] = useState(
    tokenNow?.path ?? (near[0] ? `./${near[0].path.split('/').pop()}` : ''),
  );
  const [from, setFrom] = useState(tokenNow?.from ?? 'body.access_token');

  if (!own)
    return (
      <>
        <div className="pr-fh">Auth</div>
        {auth.value ? (
          <div className="pr-row is-tall">
            <span className="pr-v">
              <MaskedText text={auth.value} />
            </span>
          </div>
        ) : (
          <p className="pr-empty">This request sends no auth.</p>
        )}
        <p className="pr-note">
          {auth.from === 'none'
            ? 'A version can give each of its requests one auth: auth = … in version.pulse.'
            : `Inherited from ${auth.label.replace(/^from /, '')} in ${auth.file?.split('/').pop()}.`}
        </p>
        <button
          type="button"
          className="pr-link is-add"
          onClick={() => setOwn(true)}
          data-testid="pulse-own-auth"
        >
          Give this request its own auth
        </button>
      </>
    );

  const badSecret =
    (kind === 'bearer' || kind === 'basic' || kind === 'key') && !SECRET_NAME.test(secret);
  const ops = (): Op[] => {
    const out: Op[] = [{ kind: 'header', name: 'Authorization', value: null }];
    const keyNow = doc.headers.find(
      (h) => h.name.toLowerCase() === start.header.toLowerCase() && start.kind === 'key',
    );
    if (keyNow) out.push({ kind: 'header', name: keyNow.name, value: null });
    if (kind === 'bearer')
      out.push({ kind: 'header', name: 'Authorization', value: `Bearer {{secret:${secret}}}` });
    if (kind === 'basic')
      out.push({ kind: 'header', name: 'Authorization', value: `Basic {{secret:${secret}}}` });
    if (kind === 'key')
      out.push({
        kind: 'header',
        name: header.trim() || 'X-API-Key',
        value: `{{secret:${secret}}}`,
      });
    if (kind === 'request')
      out.push({ kind: 'header', name: 'Authorization', value: 'Bearer {{token}}' });
    return out;
  };
  const make = (t: string) => {
    let text = applyOps(t, ops());
    text = setSetting(
      text,
      'token',
      kind === 'request' && login ? `${login} ${from.trim() || 'body.access_token'}` : null,
    );
    return text;
  };
  const dirty =
    kind !== start.kind ||
    secret !== start.secret ||
    (kind === 'key' && header !== start.header) ||
    kind === 'request';
  return (
    <>
      <div className="pr-fh">Auth</div>
      <SlideBar
        label="Auth type"
        className="is-sm"
        items={AUTH_KINDS}
        value={kind}
        onChange={setKind}
        testId="pulse-auth-kind"
      />
      {kind === 'bearer' || kind === 'basic' || kind === 'key' ? (
        <>
          {kind === 'key' ? (
            <div className="pr-row">
              <span className="pr-k">Header</span>
              <input
                className="pr-in pr-v"
                value={header}
                aria-label="Header"
                onChange={(e) => setHeader(e.target.value)}
              />
            </div>
          ) : null}
          <div className="pr-row">
            <span className="pr-k">Secret</span>
            <input
              className="pr-in pr-v"
              value={secret}
              placeholder="shop.token"
              aria-label="Name of the secret"
              aria-invalid={secret !== '' && badSecret}
              onChange={(e) => setSecret(e.target.value.trim().toLowerCase())}
            />
          </div>
          <p className="pr-note">
            The file names the secret. The kernel puts in its value from the vault, only for a host
            that you allow with it.
          </p>
        </>
      ) : null}
      {kind === 'request' ? (
        <>
          <div className="pr-row">
            <span className="pr-k">Request</span>
            <select
              className="pr-in pr-v"
              value={login}
              aria-label="The request that gives the token"
              onChange={(e) => setLogin(e.target.value)}
            >
              {near.map((r) => (
                <option key={r.path} value={`./${r.path.split('/').pop()}`}>
                  {r.title}
                </option>
              ))}
            </select>
          </div>
          <div className="pr-row">
            <span className="pr-k">Token at</span>
            <input
              className="pr-in pr-v"
              value={from}
              aria-label="Where the token is in its answer"
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <p className="pr-note">
            Pulse sends {login || 'that request'} first, takes {from || 'body.access_token'}, and
            sends it again after a 401. The token stays in memory.
          </p>
        </>
      ) : null}
      {kind === 'none' ? (
        <p className="pr-note">
          {auth.from === 'own'
            ? 'The request drops its own Authorization header.'
            : 'This request sends no auth of its own.'}
        </p>
      ) : null}
      <Foot
        dirty={dirty && !badSecret}
        note={null}
        onTry={() =>
          void textOfMade(repoId, info.path, make).then((t) => sendTry(repoId, info.path, t))
        }
        onSave={() => void saveEdit(repoId, info.path, make)}
      />
    </>
  );
}

async function textOfMade(
  repoId: string,
  path: string,
  make: (t: string) => string,
): Promise<string> {
  return make(await shownText(repoId, path));
}

// ---- Headers ----------------------------------------------------------------------------------------

function HeadersCard({ repoId, info }: CardProps) {
  const own = useMemo(
    () => info.doc.headers.filter((h) => h.name.toLowerCase() !== 'authorization'),
    [info.doc],
  );
  const start = useMemo<Row[]>(
    () => own.map((h) => ({ name: h.name, value: h.value, on: true })),
    [own],
  );
  const [rows, setRows] = useState<Row[]>(start);
  useEffect(() => setRows(start), [start]);
  const set = (i: number, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const ops: Op[] = [
    ...own.map((h) => ({ kind: 'header' as const, name: h.name, value: null })),
    ...rows
      .filter((r) => r.on && r.name.trim() !== '')
      .map((r) => ({ kind: 'header' as const, name: r.name.trim(), value: r.value })),
  ];
  const dirty = JSON.stringify(rows.filter((r) => r.on)) !== JSON.stringify(start);
  return (
    <>
      <div className="pr-fh">
        Headers<span className="pr-cap">{own.length}</span>
      </div>
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows of the card keep their order
        <div key={i} className={`pr-row ${r.on ? '' : 'is-off'}`}>
          {r.fresh ? (
            <input
              className="pr-in pr-k"
              value={r.name}
              placeholder="Name"
              aria-label="Name"
              onChange={(e) => set(i, { name: e.target.value })}
            />
          ) : (
            <span className="pr-k" title={r.name}>
              {r.name}
            </span>
          )}
          {/\{\{secret:/.test(r.value) && !r.fresh ? (
            <span className="pr-v">
              <MaskedText text={r.value} />
            </span>
          ) : (
            <input
              className="pr-in pr-v"
              value={r.value}
              aria-label={`Value of ${r.name || 'the header'}`}
              onChange={(e) => set(i, { value: e.target.value })}
            />
          )}
          <Switch
            on={r.on}
            label={`Send ${r.name || 'the header'}`}
            onChange={(on) => set(i, { on })}
          />
        </div>
      ))}
      {rows.length === 0 ? <p className="pr-empty">No headers of its own.</p> : null}
      <button
        type="button"
        className="pr-link is-add"
        onClick={() => setRows((rs) => [...rs, { name: '', value: '', on: true, fresh: true }])}
      >
        + Add a header
      </button>
      <Foot
        dirty={dirty}
        note="Moss adds Host and Content-Length when it sends. Auth has its own chip."
        onTry={() => void sendTry(repoId, info.path, ops)}
        onSave={() => void saveEdit(repoId, info.path, (t) => applyOps(t, ops))}
      />
    </>
  );
}

// ---- Body -------------------------------------------------------------------------------------------

function jsonProblem(body: string): string | null {
  try {
    JSON.parse(body.replace(/\{\{[^{}]+\}\}/g, '0'));
    return null;
  } catch (error) {
    return (error as Error).message.replace(/^JSON\.parse: /, '');
  }
}

/** The text of a body: its field, what is wrong with its JSON, and Format. */
export function BodyText({
  body,
  json,
  onChange,
}: {
  body: string;
  json: boolean;
  onChange: (body: string) => void;
}) {
  const empty = body.trim() === '';
  const problem = json && !empty ? jsonProblem(body) : null;
  return (
    <>
      <textarea
        className="pr-code pr-ta"
        value={body}
        spellCheck={false}
        aria-label="Body"
        rows={Math.min(14, Math.max(4, body.split('\n').length + 1))}
        onChange={(e) => onChange(e.target.value)}
      />
      {problem ? <p className="pr-note is-bad">This is not JSON yet: {problem}</p> : null}
      {json && !problem && !empty && !/\{\{/.test(body) ? (
        <button
          type="button"
          className="pr-link is-add"
          onClick={() => onChange(JSON.stringify(JSON.parse(body), null, 2))}
        >
          Format the JSON
        </button>
      ) : null}
    </>
  );
}

const FORM = 'multipart/form-data';

function BodyCard({ repoId, info }: CardProps) {
  const start = info.doc.body ?? '';
  const saved = info.doc.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const [body, setBody] = useState(start);
  /** The Content-Type that a file of the card brings, or null: the header stays as it is. */
  const [type, setType] = useState<string | null>(null);
  useEffect(() => {
    setBody(start);
    setType(null);
  }, [start]);
  const ct = (type ?? saved).toLowerCase();
  const isForm = ct.includes('multipart');
  const isJson = ct.includes('json') || (!ct && /^\s*[[{]/.test(body));
  const file = isForm ? null : bodyFileOf(body);
  const parts = useMemo(
    () => (isForm ? (parseRequest(`POST x\nContent-Type: ${FORM}\n\n${body}`).parts ?? []) : []),
    [isForm, body],
  );
  const ops: Op[] = [
    ...(type !== null && type !== saved
      ? [{ kind: 'header' as const, name: 'Content-Type', value: type || null }]
      : []),
    { kind: 'body', value: body },
  ];
  /** The whole body is this file. */
  const useFile = (f: string) => {
    setBody(`< ${fileFrom(info.path, f)}`);
    if (!saved || isForm) setType(fileType(f));
  };
  /** One more file of a form, or another file for the part `at`. */
  const setPart = (f: string, at: (typeof parts)[number] | null) => {
    const path = fileFrom(info.path, f);
    setBody((b) => {
      // The lines of the parts are 4 lines further down in the request that was read above.
      if (at)
        return b
          .split('\n')
          .map((l, i) => (i === at.line - 4 ? `${at.name} < ${path}` : l))
          .join('\n');
      return `${b.trim() ? `${b.replace(/\s+$/, '')}\n` : ''}file < ${path}`;
    });
    if (!isForm) setType(FORM);
  };
  const choose = (then: (f: string) => void) =>
    void chooseFile(repoId).then((f) => {
      if (f) then(f);
    });
  return (
    <>
      <div className="pr-fh">
        Body
        <span className="pr-cap">
          {isForm
            ? 'files and fields'
            : file !== null
              ? 'file'
              : isJson
                ? 'JSON'
                : ct.includes('form')
                  ? 'form'
                  : 'text'}
        </span>
      </div>
      {file !== null ? (
        <FileRow
          repoId={repoId}
          file={sentFile(info.path, file)}
          written={file}
          onChoose={useFile}
          onRemove={() => setBody('')}
        />
      ) : (
        <>
          {parts.map((p) =>
            p.file !== undefined ? (
              <FileRow
                key={`${p.name}:${p.line}`}
                repoId={repoId}
                file={sentFile(info.path, p.file)}
                written={p.file}
                label={p.name}
                onChoose={(f) => setPart(f, p)}
              />
            ) : null,
          )}
          <BodyText body={body} json={isJson} onChange={setBody} />
        </>
      )}
      {file === null ? (
        <div className="pr-filebar">
          {!isForm ? (
            <button
              type="button"
              className="pr-link"
              onClick={() => choose(useFile)}
              data-testid="pulse-body-file"
            >
              Send a file…
            </button>
          ) : null}
          {isForm || body.trim() === '' ? (
            <button
              type="button"
              className="pr-link"
              onClick={() => choose((f) => setPart(f, null))}
              data-testid="pulse-form-file"
            >
              {isForm ? '+ Add a file…' : 'Upload as a form…'}
            </button>
          ) : null}
        </div>
      ) : null}
      <Foot
        dirty={body !== start || (type !== null && type !== saved)}
        note={
          isForm
            ? 'One part on each line: "title = Spring" or "logo < ./images/logo.png".'
            : file !== null
              ? 'The file goes as it is when you send. The request keeps its path, not its text.'
              : null
        }
        onTry={() => void sendTry(repoId, info.path, ops)}
        onSave={() => void saveEdit(repoId, info.path, (t) => applyOps(t, ops))}
      />
    </>
  );
}

// ---- Checks -----------------------------------------------------------------------------------------

function ChecksCard({ repoId, info, resolved }: CardProps) {
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]);
  const results = run?.shot?.answer.checks ?? [];
  const assist = useRoomUi((s) => s.assist);
  const pendingAll = usePending((s) => s.items);
  const waiting = useMemo(
    () =>
      pendingAll
        .filter((c) => c.repoId === repoId && c.path === info.path)
        .flatMap((c) =>
          c.lines
            .filter(([k, l]) => k === '+' && l.startsWith('>'))
            .map(([, l]) => l.replace(/^>\s*/, '')),
        ),
    [pendingAll, repoId, info.path],
  );
  const start = useMemo(() => info.doc.checks.map((c) => c.text), [info.doc]);
  const [gone, setGone] = useState<string[]>([]);
  const [added, setAdded] = useState<string[]>([]);
  const [line, setLine] = useState('');
  // The file changed (a save): the card starts again from its checks.
  // biome-ignore lint/correctness/useExhaustiveDependencies: start is the trigger
  useEffect(() => {
    setGone([]);
    setAdded([]);
  }, [start]);
  const parsed = line.trim() === '' ? null : parseCheck(line.replace(/^>\s*/, ''), resolved.values);
  const add = () => {
    if (!parsed?.ok) return;
    setAdded((a) => [...a, line.replace(/^>\s*/, '').trim()]);
    setLine('');
  };
  const make = (t: string) =>
    addChecks(
      gone.reduce((x, c) => removeCheck(x, c), t),
      added,
    );
  return (
    <>
      <div className="pr-fh">
        Checks<span className="pr-cap">{start.length}</span>
      </div>
      {start
        .filter((c) => !gone.includes(c))
        .map((c) => {
          const r = results.find((x) => x.text === c);
          return (
            <div key={c} className="pr-row">
              <span
                className={`pr-kn is-mini ${r?.ok === true ? 'is-ok' : r?.ok === false ? 'is-bad' : ''}`}
                title={r?.problem ?? r?.got ?? ''}
              >
                <Ico name={r?.ok === false ? 'x' : 'check'} size={9} stroke={2.4} />
              </span>
              <span className="pr-v pr-mono">{c}</span>
              <button
                type="button"
                className="pr-btn is-ghost is-sm is-icon"
                aria-label={`Remove ${c}`}
                onClick={() => setGone((g) => [...g, c])}
              >
                <Ico name="x" size={10} />
              </button>
            </div>
          );
        })}
      {added.map((c) => (
        <div key={`+${c}`} className="pr-row is-new">
          <span className="pr-kn is-mini">
            <Ico name="plus" size={9} stroke={2.4} />
          </span>
          <span className="pr-v pr-mono">{c}</span>
          <button
            type="button"
            className="pr-btn is-ghost is-sm is-icon"
            aria-label={`Drop ${c}`}
            onClick={() => setAdded((a) => a.filter((x) => x !== c))}
          >
            <Ico name="x" size={10} />
          </button>
        </div>
      ))}
      {waiting.map((c) => (
        <div key={`w${c}`} className="pr-row">
          <span className="pr-kn is-mini">
            <Ico name="clock" size={9} />
          </span>
          <span className="pr-v pr-mono">{c}</span>
          <span className="pr-pend">waiting</span>
        </div>
      ))}
      {start.length + added.length + waiting.length === 0 ? (
        <p className="pr-empty">No checks yet. Click a value of the answer to check it.</p>
      ) : null}
      <div className="pr-addline">
        <span className="pr-mono">&gt;</span>
        <input
          className="pr-in"
          value={line}
          placeholder="status == 200"
          aria-label="A new check"
          aria-invalid={parsed?.ok === false}
          onChange={(e) => setLine(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <button type="button" className="pr-btn is-sm" disabled={!parsed?.ok} onClick={add}>
          Add
        </button>
      </div>
      {parsed && !parsed.ok ? <p className="pr-note is-bad">{parsed.problem}</p> : null}
      {assist ? (
        <button
          type="button"
          className="pr-btn is-sm is-as"
          onClick={() => askFor(repoId, info, 'checks')}
          data-testid="pulse-suggest-checks"
        >
          <Ico name="spark" size={12} stroke={1.7} />
          Suggest checks
        </button>
      ) : null}
      <Foot
        dirty={gone.length + added.length > 0}
        saveOnly
        note={results.length > 0 ? 'The marks are of the last answer.' : null}
        onSave={() => void saveEdit(repoId, info.path, make)}
      />
    </>
  );
}

// ---- Settings ---------------------------------------------------------------------------------------

const TIMEOUTS = [1000, 2000, 5000, 10_000, 20_000, 30_000, 60_000, 120_000];
const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_REDIRECTS = 5;

function SettingsCard({ repoId, info }: CardProps) {
  const s = info.doc.settings;
  const start = useMemo(
    () => ({
      timeoutMs: s.timeoutMs ?? DEFAULT_TIMEOUT,
      redirects: s.redirects ?? DEFAULT_REDIRECTS,
      cookies: s.cookies ?? true,
      retry: s.retry ?? 0,
      encode: s.encode ?? true,
    }),
    [s],
  );
  const [d, setD] = useState(start);
  useEffect(() => setD(start), [start]);
  const step = (dir: 1 | -1) => {
    const i = TIMEOUTS.findIndex((t) => t >= d.timeoutMs);
    const at = Math.max(0, Math.min(TIMEOUTS.length - 1, (i < 0 ? TIMEOUTS.length - 1 : i) + dir));
    setD({ ...d, timeoutMs: TIMEOUTS[at] as number });
  };
  const make = (t: string) => {
    let x = t;
    x = setSetting(
      x,
      'timeout',
      d.timeoutMs === DEFAULT_TIMEOUT
        ? null
        : d.timeoutMs % 1000 === 0
          ? `${d.timeoutMs / 1000} s`
          : `${d.timeoutMs} ms`,
    );
    x = setSetting(
      x,
      'redirects',
      d.redirects === DEFAULT_REDIRECTS ? null : d.redirects === 0 ? 'off' : String(d.redirects),
    );
    x = setSetting(x, 'cookies', d.cookies ? null : 'off');
    x = setSetting(x, 'retry', d.retry === 0 ? null : String(d.retry));
    x = setSetting(x, 'encode', d.encode ? null : 'off');
    return x;
  };
  const dirty = JSON.stringify(d) !== JSON.stringify(start);
  return (
    <>
      <div className="pr-fh">Settings</div>
      <div className="pr-row">
        <span className="pr-k is-ui">Timeout</span>
        <span className="pr-v" />
        <span className="pr-step">
          <button type="button" aria-label="Less time" onClick={() => step(-1)}>
            −
          </button>
          <b>{d.timeoutMs >= 1000 ? `${d.timeoutMs / 1000} s` : `${d.timeoutMs} ms`}</b>
          <button type="button" aria-label="More time" onClick={() => step(1)}>
            +
          </button>
        </span>
      </div>
      <div className="pr-row">
        <span className="pr-k is-ui">Follow redirects</span>
        <span className="pr-v pr-quiet">{d.redirects > 0 ? `up to ${d.redirects}` : 'off'}</span>
        <Switch
          on={d.redirects > 0}
          label="Follow redirects"
          onChange={(on) => setD({ ...d, redirects: on ? DEFAULT_REDIRECTS : 0 })}
        />
      </div>
      <div className="pr-row">
        <span className="pr-k is-ui">Keep cookies</span>
        <span className="pr-v pr-quiet">for this place, in memory</span>
        <Switch
          on={d.cookies}
          label="Keep cookies"
          onChange={(on) => setD({ ...d, cookies: on })}
        />
      </div>
      <div className="pr-row">
        <span className="pr-k is-ui">Retry</span>
        <span className="pr-v pr-quiet">after a network error</span>
        <span className="pr-step">
          <button
            type="button"
            aria-label="Fewer retries"
            onClick={() => setD({ ...d, retry: Math.max(0, d.retry - 1) })}
          >
            −
          </button>
          <b>{d.retry}</b>
          <button
            type="button"
            aria-label="More retries"
            onClick={() => setD({ ...d, retry: Math.min(3, d.retry + 1) })}
          >
            +
          </button>
        </span>
      </div>
      <div className="pr-row">
        <span className="pr-k is-ui">Encode the address</span>
        <span className="pr-v" />
        <Switch
          on={d.encode}
          label="Encode the address"
          onChange={(on) => setD({ ...d, encode: on })}
        />
      </div>
      <Foot
        dirty={dirty}
        note="Only a change from the default goes into the file."
        onTry={() =>
          void textOfMade(repoId, info.path, make).then((t) => sendTry(repoId, info.path, t))
        }
        onSave={() => void saveEdit(repoId, info.path, make)}
      />
    </>
  );
}

// ---- The card of a part -----------------------------------------------------------------------------

interface CardProps {
  repoId: string;
  info: RequestInfo;
  resolved: Resolved;
}

const CARDS: Partial<Record<PartId, (p: CardProps) => ReactNode>> = {
  query: QueryCard,
  auth: AuthCard,
  headers: HeadersCard,
  body: BodyCard,
  checks: ChecksCard,
  settings: SettingsCard,
};

// ---- The lens ---------------------------------------------------------------------------------------

function literal(n: JsonNode): string {
  if (n.t === 'str') return JSON.stringify(n.value);
  if (n.t === 'num' || n.t === 'lit') return n.raw;
  return '';
}

function typeOf(n: JsonNode): string {
  if (n.t === 'str') return 'string';
  if (n.t === 'num') return 'number';
  if (n.t === 'arr') return 'array';
  if (n.t === 'obj') return 'object';
  return n.raw === 'null' ? 'null' : 'boolean';
}

function LensCard({ repoId, info, resolved, path }: CardProps & { path: string }) {
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]);
  const root = useMemo(
    () => (run?.shot?.answer.body !== undefined ? parseJson(run.shot.answer.body) : null),
    [run?.shot],
  );
  const parts = parsePath(path.replace(/^body\.?/, ''));
  const node = root && parts ? nodeAt(root, parts) : undefined;
  if (!node) return <p className="pr-empty">This value is not in the answer now.</p>;
  const lit = literal(node);
  const type = typeOf(node);
  const each = /\[\d+\]/.test(path) ? path.replace(/\[\d+\]/, '[*]') : null;
  const name = (
    path
      .split(/[.[\]"]/)
      .filter((x) => x && !/^\d+$/.test(x))
      .pop() ?? 'value'
  ).replace(/[^\w.-]/g, '');
  const scalar = node.t === 'str' || node.t === 'num' || node.t === 'lit';
  const value =
    node.t === 'str' ? node.value : node.t === 'num' || node.t === 'lit' ? node.raw : '';
  // What looks like a secret never goes to the web, and "true" or "12" says nothing there.
  const picture = node.t === 'str' && isPictureUrl(node.value) ? pictureForWeb(node.value) : null;
  const words = node.t === 'str' ? valueForWeb(path, value) : null;
  const check = (line: string, label: string) =>
    void proposeEdit(repoId, info.path, label, (t) => addChecks(t, [line])).then((ok) => {
      if (ok) {
        toast('The check waits in Changes to write.');
        closeCards(repoId, info.path);
      }
    });
  return (
    <>
      <div className="pr-lp">{path}</div>
      <div className="pr-lv">
        <span className="pr-mono">
          {lit || (node.t === 'arr' ? `${node.items.length} items` : 'an object')}
        </span>{' '}
        · {type}
      </div>
      <div className="pr-menu">
        {scalar ? (
          <button
            type="button"
            onClick={() => check(`${path} == ${lit}`, 'A check you picked in the answer.')}
            data-testid="pulse-lens-equals"
          >
            <Ico name="check" size={13} />
            <span>
              Check that it equals{' '}
              <span className="pr-mono">{lit.length > 28 ? `${lit.slice(0, 27)}…` : lit}</span>
            </span>
          </button>
        ) : null}
        {scalar && each ? (
          <button
            type="button"
            onClick={() =>
              check(`${each} == ${lit}`, 'A check of each item, picked in the answer.')
            }
          >
            <Ico name="check" size={13} />
            <span>
              Check every item: <span className="pr-mono">{each.replace(/^body\./, '')}</span>
            </span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => check(`${path} is ${type}`, 'A check of a type, picked in the answer.')}
        >
          <Ico name="check" size={13} />
          <span>
            Check that it is {type === 'array' || type === 'object' ? 'an' : 'a'} {type}
          </span>
        </button>
        <button
          type="button"
          onClick={() => check(`${path} exists`, 'A check you picked in the answer.')}
        >
          <Ico name="check" size={13} />
          <span>Check that it is there</span>
        </button>
        {scalar ? (
          <button
            type="button"
            onClick={() => {
              setRunValues(repoId, { ...Object.fromEntries(runValuesOf(repoId)), [name]: value });
              toast(`{{${name}}} has this value for the next requests, until you clear it.`);
              closeCards(repoId, info.path);
            }}
          >
            <Ico name="play" size={13} />
            <span>
              Use it as <span className="pr-mono">{`{{${name}}}`}</span> now
            </span>
          </button>
        ) : null}
        {picture ? (
          <button
            type="button"
            disabled={!picture.ok}
            title={
              picture.ok
                ? 'Opens Google in your browser with the address of this picture'
                : picture.why
            }
            onClick={() => picture.ok && openUrl(pictureSearchUrl(picture.url))}
            data-testid="pulse-lens-picture"
          >
            <Ico name="picture" size={13} />
            <span>{picture.ok ? 'Similar pictures on the web' : picture.why}</span>
          </button>
        ) : words ? (
          <button
            type="button"
            title={`Opens Google in your browser with: ${words}`}
            onClick={() => openUrl(searchUrl(words))}
            data-testid="pulse-lens-search"
          >
            <Ico name="search" size={13} />
            <span>
              Search the web for{' '}
              <span className="pr-mono">
                {words.length > 28 ? `${words.slice(0, 27)}…` : words}
              </span>
            </span>
          </button>
        ) : null}
        {scalar ? (
          <button
            type="button"
            onClick={() =>
              void proposeValue(
                repoId,
                info.path,
                resolved.place,
                resolved.placeFile,
                name,
                value,
                'A value you kept from the answer.',
              ).then((ok) => ok && closeCards(repoId, info.path))
            }
            data-testid="pulse-lens-keep"
          >
            <Ico name="doc" size={13} />
            <span>
              Keep as the value <span className="pr-mono">{name}</span> of{' '}
              {resolved.place ?? 'local'}
            </span>
          </button>
        ) : null}
      </div>
      <p className="pr-note">
        A check or a kept value waits in Changes to write. Nothing is written yet.
      </p>
    </>
  );
}

// ---- Tries ------------------------------------------------------------------------------------------

function when(at: number): string {
  const d = new Date(at);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === today.toDateString()
    ? time
    : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
}

function asSent(t: Try): SentRequest {
  return { method: t.method, url: t.url, headers: t.headers, body: t.body };
}

/** Use a try: its changes wait in "Changes to write" for the file of the request. */
async function chooseTry(repoId: string, path: string, t: Try): Promise<void> {
  const now = await sentNow(repoId, path);
  if (!now) {
    toast('Pulse cannot read the request of now.', { tone: 'error' });
    return;
  }
  const ops = opsFromTry(now, asSent(t));
  if (!ops) {
    toast('This try went to another path. Copy it as code instead.', { tone: 'error' });
    return;
  }
  if (ops.length === 0) {
    toast('The file has this try already.');
    return;
  }
  await proposeEdit(repoId, path, `The try of ${when(t.at)} that you chose.`, (text) =>
    applyOps(text, ops),
  );
}

/** Send a try again, as it went (with the values of now for the rest). */
async function sendAgain(repoId: string, path: string, t: Try): Promise<void> {
  const now = await sentNow(repoId, path);
  const ops = now ? opsFromTry(now, asSent(t)) : null;
  if (!ops) {
    toast('This try went to another path. Pulse cannot send it from this file.', { tone: 'error' });
    return;
  }
  await sendTry(repoId, path, applyOps(await textOf(repoId, path), ops));
}

export function TriesList({ repoId, path, list }: { repoId: string; path: string; list: Try[] }) {
  const page = usePage(repoId, path);
  const pin = list.find((t) => t.pin) ?? list[0];
  const last = list[list.length - 1];
  const shown = [...list].reverse().slice(0, 40);
  if (list.length === 0)
    return <p className="pr-empty">No tries yet. Each send is a try, kept on this computer.</p>;
  return (
    <div className="pr-tlist">
      {shown.map((t) => {
        const diff = pin && t.id !== pin.id ? triesDiff(pin, t) : [];
        const ok = t.status > 0 && t.status < 400 && t.passed === t.of;
        const picked = page.tryPick === t.id;
        return (
          <div key={t.id}>
            <button
              type="button"
              className="pr-trow"
              aria-pressed={picked}
              onClick={() => patchPage(repoId, path, { tryPick: picked ? null : t.id })}
              data-testid="pulse-try"
            >
              <span className="pr-tpin">{t.pin ? <Ico name="pin" size={12} /> : null}</span>
              <span className="pr-tat">{when(t.at)}</span>
              <span className="pr-tdf">
                {t.pin ? (
                  <span className="pr-quiet">
                    {t.from === 'paste' ? 'the cURL you pasted' : 'the original'}
                  </span>
                ) : null}
                {diff.map((d) => (
                  <span key={d} className="pr-dch">
                    {d}
                  </span>
                ))}
                {!t.pin && diff.length === 0 ? (
                  <span className="pr-quiet">the same request</span>
                ) : null}
                {t.id === last?.id ? <span className="pr-infile">last</span> : null}
              </span>
              <span className={`pr-tst ${ok ? 'is-ok' : 'is-bad'}`}>
                {t.status || '—'} {ok ? '✓' : '✕'}
              </span>
            </button>
            {picked ? (
              <div className="pr-tact">
                <button
                  type="button"
                  className="pr-btn is-sm is-pri"
                  onClick={() => void chooseTry(repoId, path, t)}
                  data-testid="pulse-try-use"
                >
                  Use this one
                </button>
                <button
                  type="button"
                  className="pr-btn is-sm"
                  onClick={() => void sendAgain(repoId, path, t)}
                >
                  <Ico name="send" size={11} />
                  Send it again
                </button>
                <button
                  type="button"
                  className="pr-btn is-ghost is-sm"
                  onClick={() => void pinTry(repoId, path, t.id, !t.pin)}
                >
                  <Ico name="pin" size={11} />
                  {t.pin ? 'Unpin' : 'Pin as the original'}
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

// ---- Copy as code -----------------------------------------------------------------------------------

function CopyCard({ repoId, path }: { repoId: string; path: string }) {
  const page = usePage(repoId, path);
  const [req, setReq] = useState<SentRequest | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const info = useRequests((s) => s.repos[repoId]?.requests.find((r) => r.path === path));
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the request changes
  useEffect(() => {
    let live = true;
    void shownText(repoId, path)
      .then((text) => sentNow(repoId, path, text))
      .catch(() => null)
      .then((r) => {
        if (!live) return;
        setReq(r);
        setProblem(r ? null : 'Pick a place with the values of this request first.');
      });
    return () => {
      live = false;
    };
  }, [repoId, path, info?.doc, page.line]);
  const plain = req
    ? fromRoot(path, {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
        ...(info?.doc.parts
          ? {
              parts: info.doc.parts.map((p) => ({
                name: p.name,
                ...(p.value !== undefined ? { value: p.value } : {}),
                ...(p.file !== undefined ? { file: p.file } : {}),
                ...(p.type ? { type: p.type } : {}),
              })),
            }
          : {}),
      })
    : null;
  const code = plain
    ? page.copyLang === 'fetch'
      ? toFetch(plain)
      : page.copyLang === 'python'
        ? toPython(plain)
        : toCurl(plain)
    : '';
  // Copy at once when the card opens, and again for another language.
  useEffect(() => {
    if (!code) return;
    void navigator.clipboard?.writeText(code).catch(() => {});
  }, [code]);
  return (
    <>
      <div className="pr-fh">
        <span className="pr-okc">
          <Ico name="check" size={14} stroke={2} />
        </span>
        {code ? 'Copied' : 'Copy as code'}
        <span className="pr-sp">
          <SlideBar
            label="Copy as"
            className="is-sm"
            items={[
              { id: 'curl', name: 'cURL' },
              { id: 'fetch', name: 'fetch' },
              { id: 'python', name: 'Python' },
            ]}
            value={page.copyLang}
            onChange={(l) => patchPage(repoId, path, { copyLang: l })}
            testId="pulse-copy-lang"
          />
        </span>
      </div>
      {problem ? (
        <p className="pr-empty">{problem}</p>
      ) : (
        <pre className="pr-code" data-testid="pulse-copy-text">
          {code}
        </pre>
      )}
      <p className="pr-note">
        The values of the place are in it. A secret stays as its name: Pulse never copies its value.
      </p>
    </>
  );
}

// ---- All the cards ----------------------------------------------------------------------------------

export function Floats(props: CardProps) {
  const front = usePage(props.repoId, props.info.path).front;
  const cards = <Cards {...props} />;
  // The large view is in front of the page: its cards are in it.
  const sheet = front ? document.querySelector('.pr-frontb') : null;
  return sheet ? createPortal(cards, sheet) : cards;
}

function Cards({ repoId, info, resolved }: CardProps) {
  const page = usePage(repoId, info.path);
  const layout = useMoss((s) => s.pulseLayout.tries);
  const tries = useTriesOf(repoId, info.path);
  const open = page.pop || page.lens || page.tries || page.copy;
  // A click outside the card closes it; a click on its chip or on a value toggles it.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t || t.closest('.pr-float, [aria-expanded], [data-path], .pr-toast, .rumi-toasts'))
        return;
      closeCards(repoId, info.path);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open, repoId, info.path]);
  if (!open) return null;
  if (page.pop && page.pop !== 'scripts') {
    const Card = CARDS[page.pop];
    if (!Card) return null;
    return (
      <div
        key={`pop:${page.pop}`}
        className="pr-float pr-glass is-part"
        style={placeAt(page.popAt, 350, 'left')}
        role="dialog"
        aria-label={page.pop}
        data-testid={`pulse-card-${page.pop}`}
      >
        <Card repoId={repoId} info={info} resolved={resolved} />
      </div>
    );
  }
  if (page.lens)
    return (
      <div
        key={`lens:${page.lens}`}
        className="pr-float pr-glass is-lens"
        style={placeAt(page.popAt, 340, 'left', 330)}
        role="dialog"
        aria-label="Use this value"
        data-testid="pulse-lens"
      >
        <LensCard repoId={repoId} info={info} resolved={resolved} path={page.lens} />
      </div>
    );
  if (page.tries)
    return (
      <div
        key="tries"
        className="pr-float pr-glass is-tries"
        style={placeAt(page.popAt, 470, 'right')}
        role="dialog"
        aria-label="Tries"
        data-testid="pulse-tries-card"
      >
        <div className="pr-fh">
          Tries<span className="pr-cap">kept on this computer · the original stays pinned</span>
        </div>
        {layout === 'pt-dialogue' ? (
          <TriesTalk repoId={repoId} path={info.path} list={tries} />
        ) : (
          <TriesList repoId={repoId} path={info.path} list={tries} />
        )}
      </div>
    );
  return (
    <div
      key="copy"
      className="pr-float pr-glass is-copy"
      style={placeAt(page.popAt, 480, 'right')}
      role="dialog"
      aria-label="Copy as code"
      data-testid="pulse-copy-card"
    >
      <CopyCard repoId={repoId} path={info.path} />
    </div>
  );
}

/** The tries as a short talk: what you sent (its changes), and what came. The Dialogue form of the tries. */
export function TriesTalk({ repoId, path, list }: { repoId: string; path: string; list: Try[] }) {
  const page = usePage(repoId, path);
  const pin = list.find((t) => t.pin) ?? list[0];
  if (list.length === 0)
    return <p className="pr-empty">No tries yet. Each send is a try, kept on this computer.</p>;
  return (
    <div className="pr-ttalk">
      {list.slice(-12).map((t) => {
        const diff = pin && t.id !== pin.id ? triesDiff(pin, t) : [];
        const ok = t.status > 0 && t.status < 400 && t.passed === t.of;
        const picked = page.tryPick === t.id;
        return (
          <div key={t.id} className="pr-tt">
            <button
              type="button"
              className="pr-bub is-q is-sm"
              aria-pressed={picked}
              onClick={() => patchPage(repoId, path, { tryPick: picked ? null : t.id })}
            >
              <span className="pr-bl">
                <span className="pr-mth is-sm">{t.method}</span>
                <span className="pr-mono">{t.url.replace(/^https?:\/\/[^/]+/, '')}</span>
              </span>
              {diff.length > 0 ? (
                <span className="pr-dfs">
                  {diff.map((d) => (
                    <span key={d} className="pr-dch">
                      {d}
                    </span>
                  ))}
                </span>
              ) : null}
            </button>
            <span className="pr-who">
              {t.pin ? <Ico name="pin" size={11} /> : null}
              {t.pin ? (t.from === 'paste' ? 'pasted' : 'original') : 'you'} · {when(t.at)}
            </span>
            <div className={`pr-bub is-a is-sm ${ok ? '' : 'is-bad'}`}>
              <span className="pr-bl">
                <b className="pr-sc2">{t.status || '—'}</b>
                <span className="pr-quiet">
                  {Math.round(t.ms)} ms ·{' '}
                  {t.of > 0 ? `${t.passed} of ${t.of} checks` : (t.problem ?? 'no checks')}
                </span>
              </span>
            </div>
            {picked ? (
              <div className="pr-tact">
                <button
                  type="button"
                  className="pr-btn is-sm is-pri"
                  onClick={() => void chooseTry(repoId, path, t)}
                >
                  Use this one
                </button>
                <button
                  type="button"
                  className="pr-btn is-sm"
                  onClick={() => void sendAgain(repoId, path, t)}
                >
                  Send it again
                </button>
                <button
                  type="button"
                  className="pr-btn is-ghost is-sm"
                  onClick={() => void pinTry(repoId, path, t.id, !t.pin)}
                >
                  {t.pin ? 'Unpin' : 'Pin as the original'}
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export { chooseTry, sendAgain };

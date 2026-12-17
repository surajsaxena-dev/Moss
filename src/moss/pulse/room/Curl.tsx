/**
 * Paste a cURL: the sheet reads a request that you copied as cURL (from a
 * browser, a terminal or a doc) and fills in the rest.
 *
 * - The place: a place of the repo with the same base address, or a place
 *   that Pulse found in the code (a .values file comes with the save). The
 *   address then uses {{baseUrl}}{{basePath}}.
 * - The secrets: an Authorization, a key, a session cookie, a token in the
 *   query. They go to the Rumi vault (Rumi asks you), and the file names
 *   them: {{secret:name}}. Pulse never writes a value of a secret in a file.
 * - A variant: the same method and path as a saved request. It goes as a
 *   try of that request (its file does not change), so the original stays.
 * - Flags that Pulse cannot follow show as notes.
 * - All of it stays yours to change until you send or save it, and after a
 *   send too: the method, the address, each header, the body, the value of a
 *   secret. Pulse reads the secrets again after each change.
 * - Send sends the request as it would be saved; Save writes the new file.
 */
import { KernelCallError, kernel } from '@engine';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../../../ui/toast.ts';
import { useFocusBack } from '../../focus.ts';
import { askAssist, contextOf } from '../assist.ts';
import { parseVersionMeta, versionOf } from '../collections.ts';
import {
  type CurlNote,
  type CurlRequest,
  curlToHttp,
  movesAfter,
  parseCurl,
  type SecretMove,
  type SniffedSecret,
  secretText,
  withBody,
  withPlace,
  withSecret,
  useVault as withVault,
} from '../curl.ts';
import { bodyFileOf } from '../format.ts';
import { usePulseUi } from '../front.ts';
import { valuesFor } from '../repo.ts';
import { NO_PLACES, placeOf, runKey, sendRequest, usePulse } from '../run.ts';
import { useRequests } from '../sets.ts';
import { AnswerPanel } from './AnswerPanel.tsx';
import { AssistToggle } from './Assist.tsx';
import { tidyUrl } from './edits.ts';
import { chooseFile, FileRow, shortFiles } from './Files.tsx';
import { BodyText, MaskedText } from './Floats.tsx';
import { Ico } from './icons.tsx';
import { canWrite, readFile, reload, say, writeFile } from './io.ts';
import { AddressField, MethodPick } from './Line.tsx';
import { tryFolder } from './manage.ts';
import { fileOfTitle, titleFromPath } from './names.ts';
import { useRoomUi } from './state.ts';

interface Found {
  env: string;
  origin: string;
  basePath?: string;
  source: { path: string; line: number; kind: string };
  confidence: number;
}

interface PlaceMatch {
  place: string;
  baseUrl: string;
  basePath?: string;
  /** A place of the repo (it has a file), or one that Pulse found in the code (a new file). */
  kind: 'file' | 'found';
  why: string;
  live: boolean;
}

/** The folders where a paste can go: each version of each collection, the loose sets, and the requests to try. */
function targetsOf(
  repo: ReturnType<typeof useRequests.getState>['repos'][string] | undefined,
): Array<{ dir: string; label: string }> {
  const tries = { dir: tryFolder(repo), label: 'Untracked, to try' };
  if (!repo) return [{ dir: 'requests', label: 'requests' }, tries];
  const out: Array<{ dir: string; label: string }> = [];
  for (const c of repo.collections)
    for (const v of c.versions) out.push({ dir: v.dir, label: `${c.name} ${v.name}` });
  for (const s of repo.looseSets)
    if (s.dir !== tries.dir) out.push({ dir: s.dir, label: s.dir || 'the root' });
  if (out.length === 0) out.push({ dir: 'requests', label: 'requests' });
  return [...out, tries];
}

const NO_VALUES: ReadonlyMap<string, string> = new Map();

/** The scheme, the host and the port of an address; null while it is no address yet. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function CurlSheet({ repoId }: { repoId: string }) {
  const open = usePulseUi((s) => s.curl);
  // Esc gives the focus back to "Paste a cURL" (or to wherever the paste came from).
  useFocusBack(open);
  const assist = useRoomUi((s) => s.assist);
  const repo = useRequests((s) => s.repos[repoId]);
  const places = usePulse((s) => s.places[repoId] ?? NO_PLACES) as string[];
  const roomSet = usePulseUi((s) => s.roomSet);
  const [raw, setRaw] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [parsed, setParsed] = useState<{ request: CurlRequest; notes: CurlNote[] } | null>(null);
  const [title, setTitle] = useState('');
  const [named, setNamed] = useState<'path' | 'assist' | 'you'>('path');
  const [moves, setMoves] = useState<SecretMove[]>([]);
  /** The values of the names that showed in the sheet, so a name in a text that you change is still its value. */
  const known = useRef(new Map<string, string>());
  const [part, setPart] = useState<'headers' | 'body'>('headers');
  const [match, setMatch] = useState<PlaceMatch | null>(null);
  const [usePlace, setUsePlace] = useState(true);
  const [target, setTarget] = useState('');
  const [file, setFile] = useState('');
  const [busy, setBusy] = useState(false);
  const [sentPath, setSentPath] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement | null>(null);
  const sheet = useRef<HTMLDivElement | null>(null);
  const targets = useMemo(() => targetsOf(repo), [repo]);
  const run = usePulse((s) => (sentPath ? s.runs[runKey(repoId, sentPath)] : undefined));

  // A new sheet starts empty, with the folder in front (or with a cURL that you pasted elsewhere).
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new sheet starts again
  useEffect(() => {
    if (!open) return;
    setRaw('');
    setProblem(null);
    setParsed(null);
    setSentPath(null);
    const inFront =
      targets.find((t) => t.dir === roomSet) ??
      targets.find((t) =>
        repo?.collections.some((c) =>
          c.versions.some((v) => v.dir === t.dir && v.status === 'current'),
        ),
      ) ??
      targets[0];
    setTarget(inFront?.dir ?? 'requests');
    const pasted = usePulseUi.getState().curlText;
    if (pasted) {
      usePulseUi.setState({ curlText: null });
      void read(pasted, inFront?.dir ?? 'requests');
    } else requestAnimationFrame(() => area.current?.focus());
  }, [open]);

  // The field of the paste goes when a paste is read, and a button that is off during a send loses
  // the focus: the sheet takes it, so ⌘↩ goes on. Esc closes the
  // sheet wherever the focus is (a paste in an editor opens it, and Moss may take the focus then).
  useEffect(() => {
    if (!open) return;
    if (parsed && !busy && !sheet.current?.contains(document.activeElement)) sheet.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      usePulseUi.setState({ curl: false });
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open, parsed, busy]);

  // The place of an address. The last ask wins: the address can change while one is out.
  const hunt = useRef({ timer: 0, n: 0 });
  const huntPlace = (url: string, dir: string, wait: number) => {
    window.clearTimeout(hunt.current.timer);
    const n = ++hunt.current.n;
    hunt.current.timer = window.setTimeout(() => {
      void findPlace(repoId, url, dir || 'requests', places).then((m) => {
        if (n === hunt.current.n) setMatch(m);
      });
    }, wait);
  };

  // A paste: read it, find its place and its secrets.
  const read = async (text: string, dir = target) => {
    setRaw(text);
    const r = parseCurl(text);
    if (!r.ok) {
      setProblem(r.problem);
      setParsed(null);
      return;
    }
    setProblem(null);
    setParsed({ request: r.request, notes: r.notes });
    void shortFiles(repoId, r.request).then((request) =>
      setParsed((p) => (p?.request === r.request ? { ...p, request } : p)),
    );
    const t = titleFromPath(r.request.method, r.request.url);
    setTitle(t);
    setNamed('path');
    setFile(fileOfTitle(t));
    setMoves(
      r.secrets.map((secret) => ({ secret, name: secret.suggest, keep: true, stored: false })),
    );
    known.current = new Map();
    setPart(r.request.body !== null || r.request.parts ? 'body' : 'headers');
    setMatch(null);
    setUsePlace(true);
    huntPlace(r.request.url, dir, 0);
    if (assist) void nameWithAssist(r.request, r.secrets);
  };

  const nameWithAssist = async (request: CurlRequest, secrets: SniffedSecret[]) => {
    // Claude never gets a value of the paste that belongs in the vault: only its name.
    const masked = withVault(
      request,
      secrets.map((s) => ({ secret: s, name: s.suggest })),
    );
    try {
      const res = await askAssist({
        repoId,
        task: 'name',
        context: contextOf({
          file: 'a pasted cURL',
          fileText: `${masked.method} ${masked.url}\n${masked.headers.map(([n, v]) => `${n}: ${v}`).join('\n')}\n\n${masked.body ?? ''}`,
        }),
      });
      const n = res.name[0];
      if (n) {
        setTitle(n.title);
        setFile(`${n.file}.http`);
        setNamed('assist');
      }
    } catch {
      // The name from the path stays.
    }
  };

  if (!open) return null;
  const close = () => usePulseUi.setState({ curl: false });

  const vaulted = parsed
    ? withVault(
        parsed.request,
        moves.filter((m) => m.keep),
      )
    : null;
  // The base path of the version where the request goes wins over the one of the place.
  const at = repo ? versionOf(repo.collections, `${target}/x.http`) : null;
  const versionBase = at
    ? parseVersionMeta(repo?.metaTexts.get(`${at.version.dir}/version.pulse`) ?? '').basePath
    : null;
  const placed =
    match && usePlace
      ? { baseUrl: match.baseUrl, basePath: versionBase ?? match.basePath ?? '' }
      : null;
  const address = vaulted ? ((placed && withPlace(vaulted.url, placed)) ?? vaulted.url) : '';
  const variant = (() => {
    if (!vaulted || !repo) return null;
    const pathOf = (u: string) => u.split(/[?#]/)[0];
    return (
      repo.requests.find(
        (r) =>
          r.doc.method?.toUpperCase() === vaulted.method.toUpperCase() &&
          r.doc.url &&
          pathOf(r.doc.url) === pathOf(address),
      ) ?? null
    );
  })();
  const dir = target;
  const path = `${dir ? `${dir}/` : ''}${file}`;
  const taken = new Set(repo?.requests.map((r) => r.path) ?? []);
  const text = vaulted
    ? curlToHttp(
        // A header with no name is a row that you did not fill in yet.
        { ...vaulted, headers: vaulted.headers.filter(([n]) => n.trim() !== '') },
        { title, path: variant?.path ?? path, url: tidyUrl(address) },
      )
    : '';
  const sendPath = variant ? variant.path : path;
  const plainSecret = moves.some((m) => !m.keep);
  const toMove = moves.some((m) => m.keep && !m.stored);

  /** The request changed: read its secrets again, and its place when it has another host. */
  const change = (make: (r: CurlRequest) => CurlRequest) => {
    if (!parsed) return;
    const was = parsed.request;
    const next = make(was);
    for (const m of moves) if (m.keep) known.current.set(m.name, m.secret.value);
    setParsed({ ...parsed, request: next });
    setMoves(movesAfter(next, moves, known.current));
    if (named === 'path') {
      const t = titleFromPath(next.method, next.url);
      setTitle(t);
      setFile(fileOfTitle(t));
    }
    const origin = originOf(next.url);
    if (origin && origin !== originOf(was.url)) huntPlace(next.url, target, 300);
  };
  /** A text that you typed over a name of the sheet, with the value of each name back in its place. */
  const meant = (typed: string): string => {
    const values = new Map(known.current);
    for (const m of moves) if (m.keep) values.set(m.name, m.secret.value);
    return typed.replace(
      /\{\{secret:([a-z0-9][a-z0-9._-]{0,63})\}\}/g,
      (all, n: string) => values.get(n) ?? all,
    );
  };
  const typeAddress = (typed: string) => {
    const base = placed?.baseUrl.replace(/\/+$/, '') ?? '{{baseUrl}}';
    const url = meant(typed)
      .replace(/^\{\{\s*baseUrl\s*\}\}/, () => base)
      .replace(/\{\{\s*basePath\s*\}\}/, (all) => placed?.basePath ?? all);
    change((r) => ({ ...r, url }));
  };
  const typeHeader = (i: number, name: string, value: string) =>
    change((r) => ({
      ...r,
      headers: r.headers.map((h, k) => (k === i ? [name, meant(value)] : h)),
    }));

  const changePart = (i: number, next: { file: string } | { value: string }) =>
    change((r) => ({ ...r, parts: r.parts?.map((x, k) => (k === i ? { ...x, ...next } : x)) }));
  const bodyFile = bodyFileOf(parsed?.request.body);

  /** Move the secrets to the vault (Rumi asks for each one). False when one did not go. */
  const toVault = async (): Promise<boolean> => {
    for (const [i, m] of moves.entries()) {
      if (!m.keep || m.stored) continue;
      try {
        await kernel.call('secret.add', { name: m.name, value: m.secret.value }, 120_000);
      } catch (error) {
        if (error instanceof KernelCallError && error.code === 'E_CONFLICT') {
          if (
            !window.confirm(`The vault has a secret "${m.name}" already. Use it for this request?`)
          )
            return false;
        } else {
          if (!(error instanceof KernelCallError && error.code === 'E_CONFIRM_DENIED'))
            toast(say(error), { tone: 'error' });
          return false;
        }
      }
      setMoves((all) => all.map((x, j) => (j === i ? { ...x, stored: true } : x)));
    }
    return true;
  };

  /** A new place that Pulse found: its file comes with the request. */
  const writePlace = async (): Promise<boolean> => {
    if (match?.kind !== 'found' || !usePlace) return true;
    // Next to the requests of the collection: each version uses it.
    const placeDir = at ? at.collection.dir : dir;
    const placePath = `${placeDir ? `${placeDir}/` : ''}${match.place}.values`;
    const now = await readFile(repoId, placePath);
    if (now) return true;
    const lines = [`# Found in ${match.why}`, `baseUrl = ${match.baseUrl}`];
    if (match.live) lines.push('live = true');
    await writeFile(repoId, placePath, `${lines.join('\n')}\n`, 'create');
    return true;
  };

  const send = async () => {
    if (!vaulted || !text) return;
    setBusy(true);
    try {
      if (toMove && !(await toVault())) return;
      setSentPath(sendPath);
      await sendRequest(repoId, sendPath, { text, from: 'paste' });
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!vaulted || !text) return;
    if (taken.has(path)) {
      toast(`${path} is there already. Pick another name.`, { tone: 'error' });
      return;
    }
    if (!(await canWrite(repoId))) return;
    setBusy(true);
    try {
      if (toMove && !(await toVault())) return;
      await writePlace();
      await writeFile(repoId, path, text, 'create');
      await reload(repoId);
      usePulseUi.setState({ curl: false, roomOpen: path, roomPage: 'request', roomSet: dir });
      toast(`Saved ${path}.`);
    } catch (error) {
      toast(say(error), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const env = match && usePlace ? match.place : null;

  if (!parsed)
    return (
      <>
        <button type="button" className="pr-dim" aria-label="Close" onClick={close} />
        <div
          className="pr-sheet pr-glass pr-curl"
          role="dialog"
          aria-label="Paste a cURL"
          data-testid="pulse-curl"
        >
          <div className="pr-sh">
            <h3>Paste a cURL</h3>
            <span className="pr-sp">
              <AssistToggle />
              <button
                type="button"
                className="pr-btn is-ghost is-sm is-icon"
                aria-label="Close"
                onClick={close}
              >
                <Ico name="x" size={12} />
              </button>
            </span>
          </div>
          <div className="pr-drop">
            <Ico name="copy" size={22} stroke={1.4} />
            <b>Press ⌘V</b>
            <span>
              Copy a request as cURL in your browser, then paste it here. Pulse fills in the rest
              {assist ? ', and Assist names it' : ''}.
            </span>
            <textarea
              ref={area}
              value={raw}
              spellCheck={false}
              aria-label="The cURL"
              placeholder="curl 'https://api.shop.dev/v2/payments' -H 'Authorization: Bearer …'"
              onChange={(e) => setRaw(e.target.value)}
              onPaste={(e) => {
                const t = e.clipboardData.getData('text');
                if (t) {
                  e.preventDefault();
                  void read(t);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') close();
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void read(raw);
              }}
              data-testid="pulse-curl-input"
            />
            {problem ? <p className="pr-note is-bad">{problem}</p> : null}
            {raw.trim() && !problem ? (
              <button type="button" className="pr-btn is-sm" onClick={() => void read(raw)}>
                Read it
              </button>
            ) : null}
          </div>
        </div>
      </>
    );

  const rows: Array<{
    key: string;
    k: string;
    v: string;
    why: string;
    ai?: boolean;
    undo?: () => void;
  }> = [];
  if (!variant)
    rows.push({
      key: 'name',
      k: 'Name',
      v: title,
      why: named === 'assist' ? 'Assist named it' : named === 'path' ? 'from the path' : 'yours',
      ai: named === 'assist',
    });
  else
    rows.push({
      key: 'match',
      k: 'Same as',
      v: variant.title,
      why: 'the same method and path: it goes as a try',
    });
  if (match)
    rows.push({
      key: 'place',
      k: 'Place',
      v: usePlace ? match.place : 'none',
      why: usePlace ? match.why : 'the address stays as it is',
      undo: () => setUsePlace(!usePlace),
    });

  return (
    <>
      <button type="button" className="pr-dim" aria-label="Close" onClick={close} />
      <div
        ref={sheet}
        className="pr-sheet pr-glass pr-curl is-big"
        role="dialog"
        aria-label="A request from cURL"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.defaultPrevented) return;
          e.preventDefault();
          void send();
        }}
        data-testid="pulse-curl"
      >
        <div className="pr-sh">
          {variant ? (
            <h3>A variant of {variant.title}</h3>
          ) : (
            <input
              className="pr-input pr-title-in"
              value={title}
              aria-label="Name of the request"
              onChange={(e) => {
                setTitle(e.target.value);
                setFile(fileOfTitle(e.target.value));
                setNamed('you');
              }}
            />
          )}
          {env ? <span className={`pr-envd ${match?.live ? 'is-live' : ''}`}>{env}</span> : null}
          <span className="pr-sp">
            <AssistToggle />
            <button
              type="button"
              className="pr-btn is-ghost is-sm is-icon"
              aria-label="Close"
              onClick={close}
            >
              <Ico name="x" size={12} />
            </button>
          </span>
        </div>
        <div className="pr-curl-body">
          <div className="pr-caps">
            <MethodPick
              method={parsed.request.method}
              onPick={(method) => change((r) => ({ ...r, method }))}
            />
            <AddressField
              url={address}
              values={NO_VALUES}
              onChange={typeAddress}
              onSend={() => void send()}
              onCurl={(text) => void read(text)}
            />
            <button
              type="button"
              className="pr-send"
              aria-label="Send"
              disabled={busy}
              title={toMove ? 'Send: Moss asks you to keep the secrets first' : 'Send ⌘↩'}
              onClick={() => void send()}
              data-send={sendPath}
              data-testid="pulse-curl-send"
            >
              <Ico name="send" size={14} stroke={2} />
              <i className="pr-ring" aria-hidden />
            </button>
          </div>
          <div className="pr-chips" role="toolbar" aria-label="Parts of the request">
            <button
              type="button"
              className={`pr-chip ${parsed.request.headers.length > 0 ? 'is-has' : ''}`}
              aria-expanded={part === 'headers'}
              onClick={() => setPart('headers')}
              data-testid="pulse-curl-headers"
            >
              <i className="pr-dot" aria-hidden />
              Headers <b>{parsed.request.headers.length}</b>
            </button>
            <button
              type="button"
              className={`pr-chip ${parsed.request.body !== null || parsed.request.parts ? 'is-has' : ''}`}
              aria-expanded={part === 'body'}
              onClick={() => setPart('body')}
              data-testid="pulse-curl-body"
            >
              <i className="pr-dot" aria-hidden />
              Body <b>{BODY_NAMES[parsed.request.bodyKind]}</b>
            </button>
            {parsed.request.settings.timeoutMs ? (
              <span className="pr-chip is-has">
                Timeout <b>{parsed.request.settings.timeoutMs / 1000} s</b>
              </span>
            ) : null}
          </div>
          <div className="pr-cpart">
            {part === 'headers' ? (
              <>
                {(vaulted?.headers ?? []).map(([name, value], i) => (
                  <HeaderRow
                    // biome-ignore lint/suspicious/noArrayIndexKey: the headers keep their order
                    key={i}
                    name={name}
                    value={value}
                    onChange={(n, v) => typeHeader(i, n, v)}
                    onRemove={() =>
                      change((r) => ({ ...r, headers: r.headers.filter((_, k) => k !== i) }))
                    }
                  />
                ))}
                <button
                  type="button"
                  className="pr-link is-add"
                  onClick={() => change((r) => ({ ...r, headers: [...r.headers, ['', '']] }))}
                >
                  + Add a header
                </button>
              </>
            ) : parsed.request.parts ? (
              <>
                {parsed.request.parts.map((p, i) =>
                  p.file !== undefined ? (
                    <FileRow
                      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a form keep their order
                      key={i}
                      repoId={repoId}
                      file={p.file}
                      written={p.file}
                      label={p.name}
                      onChoose={(file) => changePart(i, { file })}
                    />
                  ) : (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a form keep their order
                    <div key={i} className="pr-row">
                      <span className="pr-k" title={p.name}>
                        {p.name}
                      </span>
                      <input
                        className="pr-in pr-v"
                        value={p.value ?? ''}
                        aria-label={`Value of ${p.name}`}
                        onChange={(e) => changePart(i, { value: e.target.value })}
                      />
                    </div>
                  ),
                )}
                <button
                  type="button"
                  className="pr-link is-add"
                  onClick={() =>
                    void chooseFile(repoId).then((file) => {
                      if (file)
                        change((r) => ({
                          ...r,
                          parts: [...(r.parts ?? []), { name: 'file', file }],
                        }));
                    })
                  }
                >
                  + Add a file…
                </button>
              </>
            ) : bodyFile !== null ? (
              <FileRow
                repoId={repoId}
                file={bodyFile}
                written={bodyFile}
                onChoose={(file) => change((r) => withBody(r, `< ${file}`))}
                onRemove={() => change((r) => withBody(r, ''))}
              />
            ) : (
              <>
                <BodyText
                  body={parsed.request.body ?? ''}
                  json={
                    parsed.request.bodyKind === 'json' || /^\s*[[{]/.test(parsed.request.body ?? '')
                  }
                  onChange={(body) => change((r) => withBody(r, body))}
                />
                <button
                  type="button"
                  className="pr-link is-add"
                  onClick={() =>
                    void chooseFile(repoId).then((file) => {
                      if (file) change((r) => withBody(r, `< ${file}`));
                    })
                  }
                  data-testid="pulse-curl-file"
                >
                  Send a file…
                </button>
              </>
            )}
          </div>
          <div className="pr-fill" data-testid="pulse-curl-fill">
            <div className="pr-fill-h">
              <Ico
                name={named === 'assist' ? 'spark' : 'check'}
                size={13}
                stroke={named === 'assist' ? 1.7 : 2}
              />
              <b>{named === 'assist' ? 'Filled with Assist' : 'Filled by Pulse'}</b>
              <span className="pr-cap">all of it is yours to change</span>
            </div>
            {rows.map((r, i) => (
              <div
                key={r.key}
                className="pr-fr is-in"
                style={{ '--dl': `${i * 70}ms` } as React.CSSProperties}
              >
                <span className={`pr-fi ${r.ai ? 'is-ai' : ''}`}>
                  <Ico name={r.ai ? 'spark' : 'check'} size={12} stroke={r.ai ? 1.8 : 2.2} />
                </span>
                <span className="pr-k">{r.k}</span>
                <span className="pr-v" title={r.v}>
                  {r.v}
                </span>
                <span className="pr-why">{r.why}</span>
                {r.undo ? (
                  <button
                    type="button"
                    className="pr-btn is-ghost is-sm is-icon"
                    aria-label={`Change ${r.k}`}
                    onClick={r.undo}
                  >
                    <Ico name={r.key === 'place' && !usePlace ? 'restore' : 'x'} size={10} />
                  </button>
                ) : (
                  <span />
                )}
              </div>
            ))}
            {moves.map((m, i) => (
              <SecretRow
                key={`${m.secret.where}:${m.secret.name}`}
                move={m}
                delay={(rows.length + i) * 70}
                onMove={(next) =>
                  setMoves((all) => all.map((x, k) => (k === i ? { ...x, ...next } : x)))
                }
                onValue={(typed) =>
                  change((r) => withSecret(r, m.secret, secretText(m.secret, typed)))
                }
              />
            ))}
            {parsed.notes.map((n) => (
              <div key={n.flag} className="pr-fr is-note">
                <span className="pr-fi">
                  <Ico name="info" size={12} />
                </span>
                <span className="pr-k">Left out</span>
                <span className="pr-v">{n.flag}</span>
                <span className="pr-why" title={n.text}>
                  {n.text}
                </span>
                <span />
              </div>
            ))}
          </div>
          {plainSecret ? (
            <p className="pr-note is-bad">
              A value that stays in the file goes into git with it. The vault is the safe place.
            </p>
          ) : null}
          {sentPath && run ? (
            <AnswerPanel
              repoId={repoId}
              path={sentPath}
              where="sentence"
              places={places}
              live={match?.live ?? false}
            />
          ) : null}
        </div>
        <div className="pr-foot">
          {variant ? (
            <span className="pr-to">
              <span className="pr-cap">A try of</span>
              <span className="pr-mono">{variant.path.split('/').pop()}</span>
              <span className="pr-quiet">· the file does not change</span>
            </span>
          ) : (
            <span className="pr-to">
              <span className="pr-cap">Save to</span>
              <select
                className="pr-select"
                value={target}
                aria-label="Folder"
                onChange={(e) => setTarget(e.target.value)}
              >
                {targets.map((t) => (
                  <option key={t.dir} value={t.dir}>
                    {t.label}
                  </option>
                ))}
              </select>
              <span className="pr-quiet">/</span>
              <input
                className="pr-input"
                value={file}
                aria-label="File name"
                onChange={(e) => {
                  setFile(e.target.value);
                  setNamed('you');
                }}
              />
              {taken.has(path) ? <span className="pr-note is-bad">taken</span> : null}
            </span>
          )}
          <span className="pr-sp">
            <button type="button" className="pr-btn is-ghost" onClick={() => setParsed(null)}>
              Paste another
            </button>
            {variant ? (
              <button
                type="button"
                className="pr-btn is-pri"
                disabled={busy}
                onClick={() => void send()}
                data-testid="pulse-curl-try"
              >
                Send as a try
              </button>
            ) : (
              <button
                type="button"
                className="pr-btn is-pri"
                disabled={busy || !file.endsWith('.http')}
                onClick={() => void save()}
                data-testid="pulse-curl-save"
              >
                Save
              </button>
            )}
          </span>
        </div>
      </div>
    </>
  );
}

const BODY_NAMES: Record<CurlRequest['bodyKind'], string> = {
  none: 'none',
  json: 'JSON',
  text: 'text',
  form: 'form',
  multipart: 'files and fields',
  file: 'file',
};

/**
 * One header of the paste. A value with a secret shows the name of the
 * secret: its value has its own field, in the row of the secret.
 */
function HeaderRow({
  name,
  value,
  onChange,
  onRemove,
}: {
  name: string;
  value: string;
  onChange: (name: string, value: string) => void;
  onRemove: () => void;
}) {
  // While you type, the field keeps its text: a value that reads as a secret becomes its name after.
  const [typing, setTyping] = useState<string | null>(null);
  return (
    <div className="pr-row">
      <input
        className="pr-in pr-k"
        value={name}
        placeholder="Name"
        spellCheck={false}
        aria-label="Name of the header"
        onChange={(e) => onChange(e.target.value, value)}
      />
      {typing === null && /\{\{secret:/.test(value) ? (
        <span className="pr-v">
          <MaskedText text={value} />
        </span>
      ) : (
        <input
          className="pr-in pr-v"
          value={typing ?? value}
          placeholder="Value"
          spellCheck={false}
          aria-label={`Value of ${name || 'the header'}`}
          onFocus={() => setTyping(value)}
          onBlur={() => setTyping(null)}
          onChange={(e) => {
            setTyping(e.target.value);
            onChange(name, e.target.value);
          }}
        />
      )}
      <button
        type="button"
        className="pr-btn is-ghost is-sm is-icon"
        aria-label={`Remove ${name || 'the header'}`}
        title="Remove"
        onClick={onRemove}
      >
        <Ico name="x" size={10} />
      </button>
    </div>
  );
}

/** A secret of the paste: its name in the vault, a new value for it, or plain text in the file. */
function SecretRow({
  move: m,
  delay,
  onMove,
  onValue,
}: {
  move: SecretMove;
  delay: number;
  onMove: (next: Partial<SecretMove>) => void;
  onValue: (typed: string) => void;
}) {
  // A new value, while its field is open. The old one never shows.
  const [value, setValue] = useState<string | null>(null);
  const s = m.secret;
  const done = () => {
    if (value?.trim()) onValue(value);
    setValue(null);
  };
  return (
    <div className="pr-fr is-in" style={{ '--dl': `${delay}ms` } as React.CSSProperties}>
      <span className="pr-fi">
        <Ico name="lock" size={12} />
      </span>
      <span className="pr-k" title={s.name}>
        {s.where === 'user' ? 'Password' : s.where === 'query' ? `?${s.name}` : s.name}
      </span>
      {value !== null ? (
        <span className="pr-vname">
          <input
            type="password"
            // The pencil asks for the field.
            // biome-ignore lint/a11y/noAutofocus: the field opens from its button
            autoFocus
            autoComplete="off"
            value={value}
            placeholder={s.where === 'user' ? 'user:password' : 'the new value'}
            aria-label={`New value of ${s.name}`}
            onChange={(e) => setValue(e.target.value)}
            onBlur={done}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Enter') done();
              else setValue(null);
            }}
          />
        </span>
      ) : m.keep ? (
        <span className="pr-vname">
          <span className="pr-quiet">in the vault as</span>
          <input
            value={m.name}
            // Not disabled: a disabled field that has the focus takes no keys, so ⌘↩ would be dead.
            readOnly={m.stored}
            spellCheck={false}
            aria-label={`Name of the secret of ${s.name}`}
            onChange={(e) => onMove({ name: e.target.value.toLowerCase() })}
          />
        </span>
      ) : (
        <span className="pr-v">plain text in the file</span>
      )}
      <span className="pr-why">
        {value !== null
          ? 'Return keeps it, Esc leaves the old one'
          : m.stored
            ? 'the vault has it'
            : m.keep
              ? 'Moss asks you, then the file names it'
              : 'anyone with the repo can read it'}
      </span>
      <span className="pr-acts">
        <button
          type="button"
          className="pr-btn is-ghost is-sm is-icon"
          aria-label={`Change the value of ${s.name}`}
          title="Change the value"
          onClick={() => setValue('')}
          data-testid="pulse-curl-secret-edit"
        >
          <Ico name="pencil" size={11} />
        </button>
        {!m.stored ? (
          <button
            type="button"
            className="pr-btn is-ghost is-sm is-icon"
            aria-label={m.keep ? `Keep ${s.name} in the file` : `Move ${s.name} to the vault`}
            title={m.keep ? 'Keep it in the file as plain text' : 'Move it to the vault'}
            onClick={() => onMove({ keep: !m.keep })}
          >
            <Ico name={m.keep ? 'x' : 'lock'} size={10} />
          </button>
        ) : null}
      </span>
    </div>
  );
}

/** The place of an address: a place of the repo with the same base, or one that Pulse found in the code. */
async function findPlace(
  repoId: string,
  url: string,
  dir: string,
  places: readonly string[],
): Promise<PlaceMatch | null> {
  const origin = originOf(url);
  if (!origin) return null;
  const probe = `${dir ? `${dir}/` : ''}probe.http`;
  for (const place of [placeOf(repoId), ...places].filter((p): p is string => !!p)) {
    const v = await valuesFor(repoId, probe, place).catch(() => null);
    const baseUrl = v?.values.get('baseUrl');
    if (!baseUrl || withPlace(url, { baseUrl, basePath: v?.values.get('basePath') ?? '' }) === null)
      continue;
    return {
      place,
      baseUrl,
      ...(v?.values.get('basePath') ? { basePath: v.values.get('basePath') as string } : {}),
      kind: 'file',
      why: `its base address is in ${v?.files[0]?.split('/').pop() ?? `${place}.values`}`,
      live: v?.values.get('live')?.trim().toLowerCase() === 'true',
    };
  }
  try {
    const r = await kernel.call<{ candidates: Found[] }>('relay.places', { repoId }, 30_000);
    const hit = r.candidates
      .filter((c) => c.origin === origin)
      .sort((a, b) => b.confidence - a.confidence)[0];
    if (hit)
      return {
        place: hit.env,
        baseUrl: hit.origin,
        kind: 'found',
        why: `its host is in ${hit.source.path.split('/').pop()}:${hit.source.line}`,
        live: hit.env === 'prod',
      };
  } catch {
    // An older Rumi finds no places: the address stays as it is.
  }
  return null;
}

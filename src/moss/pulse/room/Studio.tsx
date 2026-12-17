/**
 * The studio of the scripts of a request: two sides, Pre-request (set the
 * request up before it goes) and Post-response (test the answer, draw it,
 * keep values). The code of this request is in the editor; the scripts of
 * its version and collection run around it (the Order card says how).
 *
 * - "Try the setup" runs the pre-request scripts on the request as it goes
 *   and shows what changed. Nothing is sent.
 * - "Run on the last answer" runs the post-response scripts on the answer
 *   that the page shows.
 * - Save writes the script into the file of the request (or into its script
 *   file). Send sends with the code of the editor: a code that is not saved
 *   goes as a try, and the file stays.
 * - Scripts run in the sealed worker of Rumi. They never see a secret.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CodeBox, type CodeBoxHandle } from '../../../ui/CodeBox.tsx';
import { Orb } from '../../../ui/fx/index.ts';
import { toast } from '../../../ui/toast.ts';
import { useFocusBack } from '../../focus.ts';
import { onTabKeys } from '../../thread/parts.tsx';
import { versionOf } from '../collections.ts';
import { baseOf, parseRequest, pathFrom, setScript } from '../format.ts';
import { parseJson } from '../json.ts';
import { scriptSources, valuesForScripts } from '../pipeline.ts';
import { textOf } from '../repo.ts';
import { prepare, runOf } from '../run.ts';
import {
  runScripts,
  runValuesOf,
  type ScriptPhase,
  type ScriptResult,
  type ScriptSource,
  scriptErrorText,
  useRunValues,
} from '../scripts.ts';
import { useRequests } from '../sets.ts';
import { rowsOf } from '../shape.ts';
import { tryKey, useTries } from '../tries.ts';
import { AssistToggle, askScript } from './Assist.tsx';
import { saveEdit, sendShown, sendTry, shownText } from './act.ts';
import { Ico } from './icons.tsx';
import { morphFrom } from './motion.tsx';
import { closeStudio, useRoomUi } from './state.ts';
import { TableView } from './Views.tsx';

const SHELF: Record<ScriptPhase, Array<{ name: string; code: string; fresh?: boolean }>> = {
  pre: [
    {
      name: 'Add a timestamp',
      code: 'pulse.request.headers["X-Timestamp"] = String(Math.floor(Date.now() / 1000));',
    },
    {
      name: 'Make an idempotency key',
      code: 'pulse.request.headers["Idempotency-Key"] = crypto.randomUUID();',
    },
    {
      name: 'Sign the body',
      code: 'pulse.request.headers["X-Signature"] = pulse.sign("hmac-sha256", "name.of.secret", pulse.request.body);',
      fresh: true,
    },
    {
      name: 'Use a value of the place',
      code: 'pulse.request.headers["X-Tenant"] = pulse.values.get("tenant");',
    },
    {
      name: 'Change the body',
      code: 'const body = JSON.parse(pulse.request.body);\nbody.amount = 4200;\npulse.request.body = JSON.stringify(body);',
    },
  ],
  post: [
    {
      name: 'Status is 2xx',
      code: 'pulse.test("status is 2xx", () => pulse.expect(pulse.response.status).to.be.within(200, 299));',
    },
    {
      name: 'Check a field',
      code: 'pulse.test("has an id", () => pulse.expect(pulse.response.json().id).to.exist);',
    },
    { name: 'Keep a value', code: 'pulse.values.set("id", pulse.response.json().id);' },
    {
      name: 'Draw a chart',
      code: 'pulse.visualize({ type: "bar", rows: pulse.response.json().data, x: "id", y: "amount" });',
    },
    {
      name: 'Time under 500 ms',
      code: 'pulse.test("answers within 500 ms", () => pulse.expect(pulse.response.time).to.be.below(500));',
    },
  ],
};

const javascript = () => import('@codemirror/lang-javascript').then((m) => m.javascript());

interface Own {
  /** The code of this request now (in the file). */
  code: string;
  /** Where it is: a block of the .http file, or a script file of its own. */
  file: string | null;
}

/** The code of a side of a request: its block, or its script file. */
async function ownOf(repoId: string, path: string, side: ScriptPhase): Promise<Own> {
  const doc = parseRequest(await textOf(repoId, path), path);
  const ref = side === 'pre' ? doc.pre : doc.post;
  if (!ref) return { code: '', file: null };
  if (ref.kind === 'inline') return { code: ref.code, file: null };
  const file = pathFrom(path, ref.path);
  return { code: file ? await textOf(repoId, file).catch(() => '') : '', file };
}

/** What changed in the request after the setup: + a header, ~ a change. */
function setupRows(
  before: { method: string; url: string; headers: Array<[string, string]>; body: string | null },
  r: ScriptResult,
  values: Record<string, string>,
): Array<{ s: '+' | '~' | '−'; k: string; v: string }> {
  const out: Array<{ s: '+' | '~' | '−'; k: string; v: string }> = [];
  const sign = (v: string) =>
    v.replace(
      /\{\{sign:(\d)\}\}/g,
      (_m, i: string) => `•••••• Moss signs it with ${r.signs[Number(i)]?.secret ?? 'a secret'}`,
    );
  const after = r.request;
  if (after) {
    if (after.method !== before.method)
      out.push({ s: '~', k: 'method', v: `${before.method} → ${after.method}` });
    if (after.url !== before.url) out.push({ s: '~', k: 'address', v: after.url });
    const a = new Map(before.headers.map(([n, v]) => [n.toLowerCase(), v]));
    const b = new Map(after.headers.map(([n, v]) => [n.toLowerCase(), [n, v] as const]));
    for (const [k, [n, v]] of b) {
      if (!a.has(k)) out.push({ s: '+', k: n, v: sign(v) });
      else if (a.get(k) !== v) out.push({ s: '~', k: n, v: sign(v) });
    }
    for (const [k] of a) if (!b.has(k)) out.push({ s: '−', k, v: 'removed' });
    if ((after.body ?? '') !== (before.body ?? ''))
      out.push({ s: '~', k: 'body', v: sign(after.body ?? '') });
  }
  for (const [k, v] of Object.entries(r.values))
    if (values[k] !== v)
      out.push({
        s: values[k] === undefined ? '+' : '~',
        k: `${k} (value)`,
        v: values[k] === undefined ? v : `${values[k]} → ${v}`,
      });
  return out;
}

function Results({
  repoId,
  side,
  result,
  before,
}: {
  repoId: string;
  side: ScriptPhase;
  result: ScriptResult | null;
  before: StudioRun['before'];
}) {
  if (!result)
    return (
      <div className="pr-rcol is-wide is-empty">
        <span className="pr-cap">
          <b>Results</b>
        </span>
        <p>
          {side === 'pre'
            ? 'Try the setup: Pulse runs the scripts on the request as it goes, and sends nothing.'
            : 'Send the request, or run the script on the last answer. The tests, the drawing and the kept values show here.'}
        </p>
      </div>
    );
  if (result.error)
    return (
      <div className="pr-rcol is-wide">
        <div className="pr-problem" role="alert">
          <Ico name="info" />
          {scriptErrorText(result.error)}
        </div>
        {result.logs.length > 0 ? <pre className="pr-logs">{result.logs.join('\n')}</pre> : null}
      </div>
    );
  if (side === 'pre') {
    const rows = before ? setupRows(before.request, result, before.values) : [];
    return (
      <div className="pr-rcol is-wide">
        <span className="pr-cap">
          <b>The request after the setup</b> · nothing was sent · {result.ms} ms
        </span>
        {rows.length === 0 ? <p className="pr-empty">The scripts changed nothing.</p> : null}
        {rows.map((r, i) => (
          <div key={`${r.s}:${r.k}`} className="pr-rr" style={{ '--i': i } as React.CSSProperties}>
            <span className={`pr-s ${r.s === '+' ? 'is-add' : r.s === '−' ? 'is-del' : 'is-mod'}`}>
              {r.s}
            </span>
            <span className="pr-k">{r.k}</span>
            <span className="pr-v">{r.v}</span>
          </div>
        ))}
        {result.logs.length > 0 ? <pre className="pr-logs">{result.logs.join('\n')}</pre> : null}
      </div>
    );
  }
  const ok = result.tests.filter((t) => t.ok).length;
  // After a real send, the values that the scripts keep are the values of the run (the store keeps only those).
  const run = runValuesOf(repoId);
  const kept = Object.entries(result.values).filter(([k, v]) =>
    before ? before.values[k] !== v : run.get(k) === v,
  );
  const visual = result.visual;
  return (
    <>
      <div className="pr-rcol">
        <span className="pr-cap">
          <b>Tests</b> · {ok} of {result.tests.length} passed
        </span>
        {result.tests.length === 0 ? (
          <p className="pr-empty">No pulse.test in these scripts.</p>
        ) : null}
        {result.tests.map((t, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: two tests can have one name
            key={`${t.name}:${i}`}
            className={`pr-tr2 ${t.ok ? '' : 'is-bad'}`}
            style={{ '--i': i } as React.CSSProperties}
          >
            <span className={`pr-pick ${t.ok ? 'is-ok' : 'is-bad'}`}>
              <Ico name={t.ok ? 'check' : 'x'} size={9} stroke={2.4} />
            </span>
            <span>{t.name}</span>
            <small>{t.ok ? `${t.ms} ms` : t.message}</small>
          </div>
        ))}
      </div>
      <div className="pr-rcol">
        <span className="pr-cap">
          <b>Drawn by the script</b>
        </span>
        {visual?.rows && visual.rows.length > 0 ? (
          <TableView
            table={rowsOf(parseJson(JSON.stringify(visual.rows)) ?? { t: 'arr', items: [] })}
            sort={{ col: null, dir: 1 }}
            onSort={() => {}}
            lens={null}
            onLens={null}
          />
        ) : (
          <p className="pr-empty">pulse.visualize draws a table or a chart here.</p>
        )}
      </div>
      <div className="pr-rcol">
        <span className="pr-cap">
          <b>Kept for the next requests</b>
        </span>
        {kept.length === 0 ? <p className="pr-empty">No new value.</p> : null}
        {kept.map(([k, v]) => (
          <div key={k} className="pr-kept">
            <span className="pr-vpill2">{k}</span>
            <span className="pr-mono">{v}</span>
          </div>
        ))}
        {result.saves.length > 0 ? (
          <small className="pr-quiet">
            {result.saves.length} saved {result.saves.length === 1 ? 'value waits' : 'values wait'}{' '}
            in Changes to write.
          </small>
        ) : null}
        {result.logs.length > 0 ? <pre className="pr-logs">{result.logs.join('\n')}</pre> : null}
      </div>
    </>
  );
}

interface StudioRun {
  result: ScriptResult | null;
  before: {
    request: { method: string; url: string; headers: Array<[string, string]>; body: string | null };
    values: Record<string, string>;
  } | null;
  busy: boolean;
}

export function Studio() {
  const studio = useRoomUi((s) => s.studio);
  const assist = useRoomUi((s) => s.assist);
  // Esc gives the focus back to the chip that opened the studio.
  useFocusBack(studio !== null);
  const box = useRef<HTMLDivElement | null>(null);
  const editor = useRef<CodeBoxHandle | null>(null);
  const [side, setSide] = useState<ScriptPhase>(studio?.side ?? 'pre');
  const [own, setOwn] = useState<Record<ScriptPhase, Own | null>>({ pre: null, post: null });
  const [draft, setDraft] = useState<Record<ScriptPhase, string | null>>({ pre: null, post: null });
  const [runs, setRuns] = useState<Record<ScriptPhase, StudioRun>>({
    pre: { result: null, before: null, busy: false },
    post: { result: null, before: null, busy: false },
  });
  const [say, setSay] = useState('');
  const [writing, setWriting] = useState(false);
  const [dir, setDir] = useState(1);
  const repoId = studio?.repoId ?? '';
  const path = studio?.path ?? '';
  const repo = useRequests((s) => s.repos[repoId]);
  const info = repo?.requests.find((r) => r.path === path) ?? null;
  const at = repo && path ? versionOf(repo.collections, path) : null;
  const last = useRunValues((s) => s.last[`${repoId}:${path}`]);
  const language = useMemo(() => javascript(), []);

  // A new studio: its sides read the code of the file, it grows out of its chip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new studio starts again
  useLayoutEffect(() => {
    if (!studio) return;
    setSide(studio.side);
    setDraft({ pre: null, post: null });
    setRuns({
      pre: { result: null, before: null, busy: false },
      post: { result: null, before: null, busy: false },
    });
    void Promise.all([ownOf(repoId, path, 'pre'), ownOf(repoId, path, 'post')]).then(
      ([pre, post]) => setOwn({ pre, post }),
    );
    const el = box.current;
    if (el) {
      if (studio.from) morphFrom(el, studio.from);
      requestAnimationFrame(() => el.classList.add('is-open'));
    }
  }, [studio?.n]);

  // The results of a real send show too.
  useEffect(() => {
    if (!last) return;
    setRuns((r) => ({
      pre: last.pre ? { ...r.pre, result: last.pre } : r.pre,
      post: last.post ? { ...r.post, result: last.post } : r.post,
    }));
  }, [last]);

  // The editor shows the side in front.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the editor follows the side and the file
  useEffect(() => {
    const code = draft[side] ?? own[side]?.code ?? '';
    if (editor.current && editor.current.value() !== code) editor.current.setValue(code);
  }, [side, own]);

  if (!studio || !info) return null;
  const code = draft[side] ?? own[side]?.code ?? '';
  const dirty = (s: ScriptPhase) => draft[s] !== null && draft[s] !== (own[s]?.code ?? '');
  const close = () => {
    if (
      (dirty('pre') || dirty('post')) &&
      !window.confirm('Close the studio? The code that is not saved goes away.')
    )
      return;
    closeStudio();
  };
  const file = own[side]?.file ?? null;
  const switchSide = (s: ScriptPhase) => {
    if (s === side) return;
    setDir(s === 'post' ? 1 : -1);
    setSide(s);
  };

  /** The sources of a side with the code of the editor in place of the code of this request. */
  const sourcesWith = async (s: ScriptPhase): Promise<ScriptSource[]> => {
    const doc = parseRequest(await textOf(repoId, path), path);
    const all = await scriptSources(repoId, path, doc, s);
    const others = all.filter((x) => x.level !== 'request');
    const mine = (draft[s] ?? own[s]?.code ?? '').trim();
    const request = mine ? [{ level: 'request' as const, path: file ?? path, text: mine }] : [];
    return s === 'pre' ? [...others, ...request] : [...request, ...others];
  };

  const tryIt = async () => {
    setRuns((r) => ({ ...r, [side]: { ...r[side], busy: true } }));
    try {
      const prep = await prepare(repoId, path);
      if (!prep.ok) throw new Error(prep.problem);
      const sources = await sourcesWith(side);
      if (sources.length === 0) throw new Error('No script to run on this side yet.');
      const values = valuesForScripts(prep.values);
      let request = {
        method: prep.request.method,
        url: prep.request.url,
        headers: prep.request.headers,
        body: prep.request.body,
      };
      let response: Parameters<typeof runScripts>[0]['response'];
      if (side === 'post') {
        const shot = runOf(repoId, path).shot;
        if (!shot) throw new Error('Send the request first: there is no answer to run on.');
        const tries = useTries.getState().byKey[tryKey(repoId, path)] ?? [];
        const t = tries[tries.length - 1];
        if (t) request = { method: t.method, url: t.url, headers: t.headers, body: t.body };
        const a = shot.answer;
        response = {
          status: a.status,
          statusText: a.statusText,
          headers: a.headers,
          ...(a.body !== undefined ? { body: a.body } : {}),
          time: a.timings.total,
          bytes: a.bytes,
        };
      }
      const result = await runScripts({
        repoId,
        phase: side,
        sources,
        request,
        ...(response ? { response } : {}),
        values,
      });
      setRuns((r) => ({ ...r, [side]: { result, before: { request, values }, busy: false } }));
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
      setRuns((r) => ({ ...r, [side]: { ...r[side], busy: false } }));
    }
  };

  const save = async () => {
    const s = side;
    const text = draft[s] ?? '';
    const ok = file
      ? await saveEdit(repoId, file, () => (text.endsWith('\n') ? text : `${text}\n`))
      : await saveEdit(repoId, path, (t) => setScript(t, s, text.trim() === '' ? null : text));
    if (ok) {
      setOwn((o) => ({ ...o, [s]: { code: text, file } }));
      setDraft((d) => ({ ...d, [s]: null }));
    }
  };

  const send = async () => {
    if (!dirty('pre') && !dirty('post')) {
      await sendShown(repoId, path);
      return;
    }
    if (own.pre?.file || own.post?.file) {
      toast('Save the script file first: a try changes only the .http file.', { tone: 'error' });
      return;
    }
    let text = await shownText(repoId, path);
    for (const s of ['pre', 'post'] as const) if (dirty(s)) text = setScript(text, s, draft[s]);
    await sendTry(repoId, path, text);
  };

  const write = async () => {
    if (!say.trim()) return;
    setWriting(true);
    try {
      const items = await askScript(repoId, path, side, say.trim());
      const got = items.find((i) => i.phase === side) ?? items[0];
      if (!got) {
        toast('Assist wrote no script for this.');
        return;
      }
      const next = `${code.trimEnd()}${code.trim() ? '\n' : ''}// ${got.why.replace(/\n/g, ' ')}\n${got.code}`;
      setDraft((d) => ({ ...d, [side]: next }));
      editor.current?.setValue(next);
      setSay('');
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    } finally {
      setWriting(false);
    }
  };

  const order =
    side === 'pre'
      ? [
          { name: 'collection', has: !!at?.collection.scripts.pre },
          { name: 'version', has: !!at?.version.scripts.pre },
          { name: 'this request', me: true },
          { name: 'send' },
        ]
      : [
          { name: 'answer' },
          { name: 'this request', me: true },
          { name: 'version', has: !!at?.version.scripts.post },
          { name: 'collection', has: !!at?.collection.scripts.post },
        ];
  const run = runs[side];
  return (
    <>
      <button type="button" className="pr-dim" aria-label="Close the studio" onClick={close} />
      <div
        ref={box}
        className="pr-studio pr-glass"
        role="dialog"
        aria-label={`Scripts of ${info.title}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
        data-testid="pulse-studio"
      >
        <div className="pr-stin">
          <div className="pr-sthd">
            <div>
              <h3>Scripts</h3>
              <span className="pr-cap">{info.title} · a sealed worker</span>
            </div>
            <div
              className="pr-sides"
              role="tablist"
              aria-label="When the script runs"
              onKeyDown={onTabKeys}
            >
              {(['pre', 'post'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={side === s}
                  tabIndex={side === s ? 0 : -1}
                  onClick={() => switchSide(s)}
                  data-testid={`pulse-studio-${s}`}
                >
                  <b>
                    <Ico
                      name={s === 'pre' ? 'send' : 'check'}
                      size={12}
                      stroke={s === 'pre' ? 1.6 : 2}
                    />
                    {s === 'pre' ? 'Pre-request' : 'Post-response'}
                    {dirty(s) ? <i className="pr-dirty" title="Not saved" /> : null}
                  </b>
                  <small>
                    {s === 'pre'
                      ? 'Set the request up before it goes'
                      : 'Test the answer, draw it, keep values'}
                  </small>
                </button>
              ))}
            </div>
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
          <div
            key={side}
            className="pr-stbody is-slide"
            style={{ '--dir': dir } as React.CSSProperties}
          >
            <div className="pr-ed">
              <div className="pr-edtop">
                <span className="pr-cap">
                  {side === 'pre'
                    ? 'Runs after the scripts of the collection and the version, then the request goes'
                    : 'Runs when the answer comes, before the scripts of the version and the collection'}
                </span>
              </div>
              {assist ? (
                <div className="pr-say">
                  <Ico name="spark" size={13} stroke={1.7} />
                  <input
                    type="text"
                    value={say}
                    placeholder={
                      side === 'pre'
                        ? 'Describe the setup, for example: add a fresh timestamp header'
                        : 'Describe a test, for example: check that the currency is EUR'
                    }
                    aria-label="Describe the script"
                    onChange={(e) => setSay(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void write();
                    }}
                  />
                  <button
                    type="button"
                    className="pr-btn is-sm is-as"
                    disabled={writing || !say.trim()}
                    onClick={() => void write()}
                  >
                    {writing ? <Orb activity="writing" size={20} /> : null}
                    {writing ? 'Writing…' : 'Write it'}
                  </button>
                </div>
              ) : null}
              <div className="pr-edhost">
                <CodeBox
                  ref={editor}
                  initial={code}
                  language={language}
                  label={side === 'pre' ? 'Pre-request script' : 'Post-response script'}
                  placeholder={
                    side === 'pre'
                      ? '// pulse.request.headers["X-Id"] = crypto.randomUUID();'
                      : '// pulse.test("ok", () => pulse.expect(pulse.response.status).to.equal(200));'
                  }
                  onChange={(t) => setDraft((d) => ({ ...d, [side]: t }))}
                  keys={[
                    {
                      key: 'Mod-Enter',
                      run: () => {
                        void send();
                        return true;
                      },
                    },
                  ]}
                  testId="pulse-studio-editor"
                />
              </div>
            </div>
            <aside className="pr-shelf">
              <span className="pr-cap">
                <b>Start from</b>
              </span>
              {SHELF[side].map((c, i) => (
                <button
                  key={c.name}
                  type="button"
                  className="pr-scard"
                  style={{ '--i': i } as React.CSSProperties}
                  onClick={() => {
                    const next = `${code.trimEnd()}${code.trim() ? '\n' : ''}${c.code}\n`;
                    setDraft((d) => ({ ...d, [side]: next }));
                    editor.current?.setValue(next);
                    editor.current?.focus();
                  }}
                >
                  <b>
                    {c.name}
                    {c.fresh ? <span className="pr-newt">new</span> : null}
                  </b>
                  <code>{c.code.split('\n')[0]}</code>
                </button>
              ))}
              <div className="pr-order">
                <span className="pr-cap">
                  <b>Order</b>
                </span>
                <div className="pr-ol">
                  {order.map((o, i) => (
                    <span key={o.name} className={o.me ? 'is-me' : o.has ? 'is-has' : ''}>
                      {i > 0 ? <i aria-hidden>›</i> : null}
                      {o.name}
                    </span>
                  ))}
                </div>
              </div>
            </aside>
          </div>
          <div
            key={`r:${side}:${run.result?.ms ?? 0}`}
            className="pr-stres is-in"
            aria-live="polite"
          >
            <Results repoId={repoId} side={side} result={run.result} before={run.before} />
          </div>
          <div className="pr-stft">
            <span className="pr-cap">
              {file ? `Saved in ${baseOf(file)}` : `Saved in ${baseOf(path)} as a script block`} ·
              it never sees a secret
            </span>
            <span className="pr-sp">
              <button
                type="button"
                className="pr-btn"
                disabled={run.busy}
                onClick={() => void tryIt()}
                data-testid="pulse-studio-try"
              >
                <Ico name="play" size={12} />
                {side === 'pre' ? 'Try the setup' : 'Run on the last answer'}
              </button>
              <button
                type="button"
                className="pr-btn"
                disabled={!dirty(side)}
                onClick={() => void save()}
                data-testid="pulse-studio-save"
              >
                Save
              </button>
              <button
                type="button"
                className="pr-btn is-pri"
                onClick={() => void send()}
                data-testid="pulse-studio-send"
              >
                <Ico name="send" size={12} />
                {dirty('pre') || dirty('post') ? 'Send as a try' : 'Send'}{' '}
                <span className="pr-kbd">⌘↩</span>
              </button>
            </span>
          </div>
        </div>
      </div>
    </>
  );
}

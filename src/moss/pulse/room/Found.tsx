/**
 * The Places page of the room, besides "Where the values come from":
 *
 * - Found in the code: the places of the API that Rumi finds in the files of
 *   the repo (relay.places: .env web addresses, Spring profiles, configs,
 *   deploy files, the API description, the docs), by environment, each with
 *   the file and the line it came from. Accept writes one `<env>.values`
 *   file (you see its lines first). Ask Claude adds places with a citation
 *   that Rumi checked.
 * - Values from scripts: the values that the scripts of this session keep,
 *   in memory, with Clear. The cookies of the places too.
 */

import { kernel } from '@engine';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Orb, Wait } from '../../../ui/fx/index.ts';
import { toast } from '../../../ui/toast.ts';
import { openFile } from '../../docs.ts';
import { useDialogFocus } from '../../focus.ts';
import { openRoom } from '../../moss.ts';
import { useCode } from '../../store.ts';
import { AssistProblem, allowClaude, askAssist, type PlaceProposal } from '../assist.ts';
import { setKeys } from '../collections.ts';
import { usePulseUi } from '../front.ts';
import { clearCookies, forgetTokens } from '../pipeline.ts';
import { clearRunValues, useRunValues } from '../scripts.ts';
import type { RepoRequests } from '../sets.ts';
import { InRoom } from './InRoom.tsx';
import { Ico } from './icons.tsx';
import { canWrite, readFile, reload, say, writeFile } from './io.ts';

interface Candidate {
  env: string;
  origin: string;
  basePath?: string;
  source: { path: string; line: number; kind: string };
  confidence: 1 | 2 | 3;
  more: number;
  /** A place that Claude proposed: its quote. */
  quote?: string;
}

const ENVS = ['prod', 'preprod', 'staging', 'qa', 'dev', 'local'];
const CONF = ['', 'Maybe', 'Likely', 'Sure'];

function short(p: string): string {
  const a = p.split('/');
  return a.length > 2 ? `…/${a.slice(-2).join('/')}` : p;
}

/** The folder of the place files: the collection of the set in front, else the set, else the root. */
function placeDir(repo: RepoRequests, set: string | null): string {
  if (set === null) return '';
  const c = repo.collections.find((x) => x.dir === set || x.versions.some((v) => v.dir === set));
  return c ? c.dir : set;
}

export function FoundPlaces({ repoId, repo }: { repoId: string; repo: RepoRequests }) {
  const set = usePulseUi((s) => s.roomSet);
  const [state, setState] = useState<'scan' | 'ready' | 'old'>('scan');
  const [found, setFound] = useState<Candidate[]>([]);
  const [files, setFiles] = useState(0);
  const [claude, setClaude] = useState<Candidate[]>([]);
  const [asking, setAsking] = useState(false);
  const [pick, setPick] = useState<Candidate | null>(null);
  const dir = placeDir(repo, set);

  const look = useCallback(
    async (fresh: boolean) => {
      setState('scan');
      try {
        const r = await kernel.call<{ candidates: Candidate[]; files: number }>(
          'relay.places',
          { repoId, ...(fresh ? { fresh: true } : {}) },
          45_000,
        );
        setFound(r.candidates);
        setFiles(r.files);
        setState('ready');
      } catch {
        setState('old');
      }
    },
    [repoId],
  );
  useEffect(() => {
    void look(false);
  }, [look]);

  const accepted = (c: Candidate) => {
    const path = `${dir ? `${dir}/` : ''}${c.env}.values`;
    return repo.placeFiles.includes(path) ? path : null;
  };

  const ask = async () => {
    setAsking(true);
    try {
      const context = [
        'The places that Moss found in the code of the repo (env, origin, file:line):',
        ...found
          .slice(0, 60)
          .map((c) => `${c.env} ${c.origin}${c.basePath ?? ''} ${c.source.path}:${c.source.line}`),
        '',
        'Find the places that this list misses: deploy files, docs, CI, the API description.',
      ].join('\n');
      const res = await askAssist({ repoId, task: 'places', context });
      const known = new Set(found.map((c) => `${c.env} ${c.origin}`));
      const add = res.places
        .filter((p: PlaceProposal) => !known.has(`${p.env} ${p.origin}`))
        .map(
          (p): Candidate => ({
            env: p.env,
            origin: p.origin,
            ...(p.basePath ? { basePath: p.basePath } : {}),
            source: { path: p.path, line: p.line, kind: 'from Claude' },
            confidence: 2,
            more: 0,
            quote: p.quote,
          }),
        );
      setClaude(add);
      toast(
        add.length
          ? `Claude found ${add.length} more ${add.length === 1 ? 'place' : 'places'}, each with its line.`
          : 'Claude found no other place.',
      );
    } catch (error) {
      if (error instanceof AssistProblem && error.consent) {
        if (await allowClaude(repoId)) void ask();
      } else toast((error as Error).message, { tone: 'error' });
    } finally {
      setAsking(false);
    }
  };

  const groups = useMemo(() => {
    const all = [...found, ...claude];
    return ENVS.map((env) => ({ env, rows: all.filter((c) => c.env === env) })).filter(
      (g) => g.rows.length > 0,
    );
  }, [found, claude]);

  return (
    <section className="pl-psec pr-found" aria-label="Found in the code" data-testid="pulse-found">
      <div className="pl-phd">
        <span className="pr-cap">
          <b>Found in the code</b>
          {state === 'ready' ? ` · ${files} files read · nothing sent` : ''}
        </span>
        <span className="pr-end">
          <button
            type="button"
            className="pr-btn is-sm"
            disabled={asking || state !== 'ready'}
            onClick={() => void ask()}
            data-testid="pulse-found-claude"
          >
            {asking ? (
              <Orb activity="reading" size={20} />
            ) : (
              <Ico name="spark" size={12} stroke={1.7} />
            )}
            {asking ? 'Claude is reading…' : claude.length ? 'Ask Claude again' : 'Ask Claude'}
          </button>
          <button type="button" className="pr-btn is-ghost is-sm" onClick={() => void look(true)}>
            Look again
          </button>
        </span>
      </div>
      {state === 'scan' ? (
        <div className="pr-scan" role="status">
          <Wait activity="reading">Reading the files of this repo…</Wait>
        </div>
      ) : state === 'old' ? (
        <p className="pr-empty">The kernel of Moss does not find places yet. Update it.</p>
      ) : groups.length === 0 ? (
        <p className="pr-empty">Pulse found no web address of this API in the code.</p>
      ) : (
        groups.map((g, gi) => (
          <div key={g.env} className="pr-envg" style={{ '--i': gi } as React.CSSProperties}>
            <div className="pr-envh">
              <span className={`pr-envn ${g.env === 'prod' ? 'is-live' : ''}`}>{g.env}</span>
              {g.env === 'prod' ? <span className="pr-live">live</span> : null}
              <span className="pr-cap">{g.rows.length} found</span>
            </div>
            {g.rows.map((c) => {
              const done = accepted(c);
              return (
                <div
                  key={`${c.origin}:${c.source.path}:${c.source.line}`}
                  className="pr-pr"
                  data-testid="pulse-found-row"
                >
                  <div className="pr-o">
                    <b>
                      {c.origin}
                      {c.basePath ? <span>{c.basePath}</span> : null}
                      {c.quote !== undefined ? (
                        <span className="pr-fromc">
                          <Ico name="spark" size={10} stroke={1.8} />
                          from Claude
                        </span>
                      ) : null}
                    </b>
                    <small>
                      {c.quote !== undefined ? (
                        <>
                          Claude cited <q>{c.quote}</q>
                        </>
                      ) : (
                        <>
                          {c.source.kind}
                          {c.more
                            ? ` · and ${c.more} more ${c.more === 1 ? 'place' : 'places'}`
                            : ''}
                        </>
                      )}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="pr-fchip"
                    title={`Open ${c.source.path} at line ${c.source.line}`}
                    onClick={() => {
                      openRoom(useCode.getState().ide);
                      void openFile(repoId, c.source.path, c.source.line);
                    }}
                  >
                    <Ico name="doc" size={12} />
                    <span>
                      {short(c.source.path)}:{c.source.line}
                    </span>
                  </button>
                  <span
                    className="pr-conf"
                    title={`How sure Pulse is: ${CONF[c.confidence]?.toLowerCase()}`}
                  >
                    <i>
                      <b className={c.confidence >= 1 ? 'is-on' : ''} />
                      <b className={c.confidence >= 2 ? 'is-on' : ''} />
                      <b className={c.confidence >= 3 ? 'is-on' : ''} />
                    </i>
                    {CONF[c.confidence]}
                  </span>
                  {done ? (
                    <span className="pr-accd">
                      <Ico name="check" size={13} stroke={2} />
                      Accepted
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="pr-btn is-sm"
                      onClick={() => setPick(c)}
                      data-testid="pulse-found-accept"
                    >
                      Accept…
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))
      )}
      <div className="pr-looked">
        <Ico name="info" size={15} />
        <span>
          Pulse read the web address of keys such as API_URL in .env files, and nothing else from
          them. It dropped user names, passwords, query strings and each other value before the
          address reached this page.
        </span>
      </div>
      {pick ? (
        <AcceptSheet repoId={repoId} dir={dir} c={pick} onClose={() => setPick(null)} />
      ) : null}
    </section>
  );
}

function AcceptSheet({
  repoId,
  dir,
  c,
  onClose,
}: {
  repoId: string;
  dir: string;
  c: Candidate;
  onClose: () => void;
}) {
  const live = c.env === 'prod';
  const path = `${dir ? `${dir}/` : ''}${c.env}.values`;
  const sheet = useRef<HTMLDivElement | null>(null);
  const ok = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(sheet, ok);
  const lines = [
    `# Found in ${c.source.path}:${c.source.line}${c.quote !== undefined ? ' (proposed by Claude)' : ''}`,
    `baseUrl = ${c.origin}`,
    ...(c.basePath ? [`basePath = ${c.basePath}`] : []),
    ...(live ? ['live = true'] : []),
  ];
  const write = async () => {
    if (!(await canWrite(repoId))) return;
    try {
      const now = await readFile(repoId, path);
      if (now) {
        const updates: Record<string, string> = { baseUrl: c.origin };
        if (c.basePath) updates.basePath = c.basePath;
        if (live) updates.live = 'true';
        await writeFile(repoId, path, setKeys(now.text, updates), now.sha || null);
      } else await writeFile(repoId, path, `${lines.join('\n')}\n`, 'create');
      await reload(repoId);
      toast(`Wrote ${path}.`);
      onClose();
    } catch (error) {
      toast(say(error), { tone: 'error' });
    }
  };
  return (
    <InRoom>
      <button type="button" className="pr-dim" aria-label="Cancel" onClick={onClose} />
      <div
        ref={sheet}
        className="pr-sheet pr-glass pr-rsheet"
        role="dialog"
        aria-label="Accept a place"
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        data-testid="pulse-accept"
      >
        <div className="pr-sh">
          <h3>Accept {c.env}</h3>
          {live ? <span className="pr-live">live</span> : null}
        </div>
        <p>
          Pulse writes one file next to the requests. You can edit it later; git keeps its versions.
        </p>
        <div className="pr-row">
          <span className="pr-k is-ui">File</span>
          <span className="pr-v">{path}</span>
        </div>
        <pre className="pr-code">{lines.join('\n')}</pre>
        {live ? (
          <p className="pr-note">
            This place is live. A request that is not a GET shows its plan first, even a single one.
          </p>
        ) : null}
        <div className="pr-btns">
          <button type="button" className="pr-btn is-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            ref={ok}
            type="button"
            className="pr-btn is-pri"
            onClick={() => void write()}
            data-testid="pulse-accept-ok"
          >
            Write the file
          </button>
        </div>
      </div>
    </InRoom>
  );
}

/** The values that the scripts of this session keep, in memory, with Clear. */
export function RunValues({ repoId }: { repoId: string }) {
  const values = useRunValues((s) => s.byRepo[repoId]);
  const list = Object.entries(values ?? {});
  return (
    <section
      className="pl-psec pr-runvals"
      aria-label="Values from scripts"
      data-testid="pulse-run-values"
    >
      <div className="pl-phd">
        <span className="pr-cap">
          <b>Values from scripts</b> · in memory, for this session
        </span>
        <span className="pr-end">
          <button
            type="button"
            className="pr-btn is-ghost is-sm"
            onClick={() => {
              clearRunValues(repoId);
              forgetTokens(repoId);
              const n = clearCookies(repoId);
              toast(
                `Cleared the values of the scripts${n ? `, ${n} ${n === 1 ? 'cookie' : 'cookies'}` : ''} and the tokens of this repo.`,
              );
            }}
            data-testid="pulse-run-values-clear"
          >
            Clear
          </button>
        </span>
      </div>
      {list.length === 0 ? (
        <p className="pr-empty">
          No value yet. A script keeps one with pulse.values.set("name", value).
        </p>
      ) : (
        list.map(([k, v]) => (
          <div key={k} className="pr-row">
            <span className="pr-k">{k}</span>
            <span className="pr-v">{v}</span>
            <span className="pr-src">a script</span>
          </div>
        ))
      )}
    </section>
  );
}

/**
 * The composer: one surface with the chips (the selection, dropped files,
 * @files), the text, and a bar with attach, the model and thinking chip,
 * the tools, and Send (Stop while a turn runs; new words wait in a queue).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { useCode } from '../store.ts';
import * as k from './kernel.ts';
import {
  type Effort,
  type Extras,
  effortBars,
  fmtTokens,
  PROVIDER_NAME,
  runningTurn,
  type SessionInfo,
  type Thread,
} from './model.ts';
import { Icon } from './parts.tsx';
import { useSeconds } from './Stream.tsx';
import {
  ask,
  attachFile,
  dropAttachment,
  dropQueued,
  setModel,
  setSelection,
  stop,
  useAi,
} from './store.ts';

const THINK: Array<[string, Effort | null]> = [
  ['Off', null],
  ['Low', 'low'],
  ['Medium', 'medium'],
  ['High', 'high'],
];

/** The paths that the text names with @. */
export function mentionsOf(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:^|\s)@([\w./-]+[\w-])/g)].map((m) => m[1] as string))];
}

/** How many tools are on: commands, skills and MCP servers. */
export const toolsOn = (s: SessionInfo | undefined): number =>
  s ? (s.commands ? 1 : 0) + (s.skills?.length ?? 0) + (s.mcp?.length ?? 0) : 0;

/** The words under the name of a skill or a server: what it reads, runs or reaches. */
export function extraNote(
  x: { files: number; source: 'user' | 'repo' } | { command: string | null; host: string | null },
): string {
  if ('files' in x)
    return `Skill · ${x.files > 0 ? `text and ${x.files} ${x.files === 1 ? 'file' : 'files'}` : 'text only'}${x.source === 'repo' ? ' · from the repo' : ''}`;
  return x.command ? `Runs ${x.command}` : `Reaches ${x.host}`;
}

/**
 * The skills and the MCP servers of the session, each off until you turn it
 * on. Rumi asks you in a dialog first; a server that runs a program on the Mac
 * needs the shell consent of the repo too.
 */
function ExtraSwitches({ s }: { s: SessionInfo }) {
  const [list, setList] = useState<Extras | null>(null);
  const skills = s.skills ?? [];
  const mcp = s.mcp ?? [];
  const key = `${skills.join()}|${mcp.join()}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list loads again when the set changes.
  useEffect(() => {
    let live = true;
    k.extras(s.id)
      .then((r) => live && setList(r))
      .catch(() => live && setList(null));
    return () => {
      live = false;
    };
  }, [s.id, key]);
  if (!list) return null;
  const flip = <T,>(xs: readonly T[], x: T) =>
    xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x];
  return (
    <>
      {list.skills.map((x) => (
        <div className="ai-tog" key={`skill-${x.name}`}>
          <div>
            <strong>{x.name}</strong>
            <small>{extraNote(x)}</small>
          </div>
          <button
            type="button"
            className={`ai-sw${x.on ? ' is-on' : ''}`}
            role="switch"
            aria-checked={x.on}
            aria-label={`Skill ${x.name}`}
            onClick={() => void setModel(s.id, { skills: flip(skills, x.name) })}
          />
        </div>
      ))}
      {list.skillsNote ? <p className="ai-note">{list.skillsNote}</p> : null}
      {list.mcp.map((x) => (
        <div className="ai-tog" key={`mcp-${x.name}`}>
          <div>
            <strong>{x.name}</strong>
            <small>{extraNote(x)}</small>
          </div>
          <button
            type="button"
            className={`ai-sw${x.on ? ' is-on' : ''}`}
            role="switch"
            aria-checked={x.on}
            aria-label={`MCP server ${x.name}`}
            onClick={async () => {
              // A server that runs a program needs the shell consent: Rumi asks for it first.
              const shell = useAccess.getState().repos[s.repoId]?.shell === true;
              if (!x.on && x.command && !shell && !(await allowAccess(s.repoId, 'shell'))) return;
              await setModel(s.id, { mcp: flip(mcp, x.name) });
            }}
          />
        </div>
      ))}
      {list.mcpNote ? <p className="ai-note">{list.mcpNote}</p> : null}
    </>
  );
}

function Chooser({ thread, onClose }: { thread: Thread; onClose(): void }) {
  const providers = useAi((s) => s.providers);
  const models = providers?.find((p) => p.id === thread.session.provider)?.models ?? [];
  const s = thread.session;
  const bars = effortBars(s.effort);
  return (
    <>
      <button type="button" className="ai-scrim" aria-label="Close" onClick={onClose} />
      <div className="ai-pop" role="dialog" aria-label="Model, thinking and tools">
        <h4>MODEL</h4>
        {models.length === 0 ? <p className="ai-note">The program picks its usual model.</p> : null}
        {models.map((m) => (
          <button
            type="button"
            key={m.value}
            className={`ai-opt${s.model === m.value ? ' is-on' : ''}`}
            aria-pressed={s.model === m.value}
            onClick={() => void setModel(s.id, { model: m.value })}
          >
            <span>
              {m.name}
              <small>{m.description}</small>
            </span>
            {s.model === m.value ? <Icon name="check" /> : null}
          </button>
        ))}
        <h4>THINKING</h4>
        <div className="ai-think" style={{ ['--i' as string]: Math.min(bars, 3) }}>
          {THINK.map(([label, effort]) => (
            <button
              type="button"
              key={label}
              className={s.effort === effort || (effort === 'high' && bars >= 3) ? 'is-on' : ''}
              aria-pressed={s.effort === effort}
              onClick={() => void setModel(s.id, { effort })}
            >
              {label}
            </button>
          ))}
        </div>
        <h4>SKILLS AND TOOLS · OFF UNTIL YOU TURN EACH ON</h4>
        <div className="ai-tog">
          <div>
            <strong>Run commands</strong>
            <small>Needs the shell consent. Each command asks you first.</small>
          </div>
          <button
            type="button"
            className={`ai-sw${s.commands ? ' is-on' : ''}`}
            role="switch"
            aria-checked={s.commands}
            aria-label="Run commands"
            onClick={async () => {
              // Commands need the shell consent of the repo: Rumi asks for it first.
              const shell = useAccess.getState().repos[s.repoId]?.shell === true;
              if (!s.commands && !shell && !(await allowAccess(s.repoId, 'shell'))) return;
              await setModel(s.id, { commands: !s.commands });
            }}
          />
        </div>
        <ExtraSwitches s={s} />
        <p className="ai-note">Every tool call still asks you first.</p>
      </div>
    </>
  );
}

export function Composer({ repoId, thread }: { repoId: string; thread: Thread | null }) {
  const provider = useAi((s) => s.provider);
  const selection = useAi((s) => s.selection);
  const busy = useAi((s) => s.busy);
  const sid = thread?.session.id ?? '';
  const queue = useAi((s) => s.queue[sid]) ?? [];
  const attached = useAi((s) => s.attachments[sid]) ?? [];
  const tabs = useCode((s) => s.tabs);
  const [text, setText] = useState('');
  const [chooser, setChooser] = useState(false);
  const [drop, setDrop] = useState(false);
  const file = useRef<HTMLInputElement | null>(null);
  const live = runningTurn(thread);
  const secs = useSeconds(live?.at ?? '', live !== null);
  const who = PROVIDER_NAME[provider];
  const mentions = mentionsOf(text);
  const at = /(?:^|\s)@([\w./-]*)$/.exec(text);
  const offers = useMemo(() => {
    if (!at) return [];
    const q = (at[1] ?? '').toLowerCase();
    return tabs
      .filter((t) => t.repoId === repoId && t.path.toLowerCase().includes(q))
      .map((t) => t.path)
      .slice(0, 6);
  }, [at, tabs, repoId]);
  const s = thread?.session;
  const tokens = live
    ? live.usage.inputTokens + live.usage.cachedTokens + live.usage.outputTokens
    : 0;

  const submit = () => {
    const words = text.trim();
    if (!words) return;
    setText('');
    void ask(repoId, words, mentions);
  };

  return (
    <div className="ai-comp">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop of files from Finder; the attach button does the same by keyboard */}
      <div
        className={`ai-fc${drop ? ' is-drop' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDrop(true);
          }
        }}
        onDragLeave={() => setDrop(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setDrop(false);
          for (const f of e.dataTransfer.files) void attachFile(repoId, f);
        }}
      >
        {queue.map((q, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the queue keeps its order.
          <div className="ai-queued" key={i}>
            <b>Queued</b>
            <span>{q}</span>
            <button
              type="button"
              aria-label="Remove from the queue"
              onClick={() => dropQueued(sid, i)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        ))}
        {selection || attached.length || mentions.length ? (
          <div className="ai-chips">
            {selection ? (
              <span className="ai-chip">
                {selection.path} · {selection.text.split('\n').length} lines
                <button
                  type="button"
                  aria-label="Remove the selection"
                  onClick={() => setSelection(null)}
                >
                  <Icon name="close" size={12} />
                </button>
              </span>
            ) : null}
            {attached.map((a) => (
              <span className="ai-chip is-file" key={a.id}>
                <Icon name="lock" size={13} />
                {a.name} · read-only copy
                <button
                  type="button"
                  aria-label={`Remove ${a.name}`}
                  onClick={() => dropAttachment(sid, a.id)}
                >
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
            {mentions.map((m) => (
              <span className="ai-chip" key={m}>
                @{m}
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          rows={1}
          aria-label="Message"
          data-testid="ai-input"
          value={text}
          placeholder={
            live
              ? 'Type the next step. It waits in a queue.'
              : `Ask ${who}. Type @ for a file, or drop one here.`
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {offers.length ? (
          <div className="ai-offers" role="listbox" aria-label="Files">
            {offers.map((p) => (
              <button
                type="button"
                role="option"
                aria-selected={false}
                key={p}
                onClick={() => setText(text.replace(/@([\w./-]*)$/, `@${p} `))}
              >
                {p}
              </button>
            ))}
          </div>
        ) : null}
        <div className="ai-tbar">
          <button
            type="button"
            className="ai-ic-btn"
            aria-label="Attach a file"
            onClick={() => file.current?.click()}
          >
            <Icon name="attach" />
          </button>
          <input
            ref={file}
            type="file"
            hidden
            multiple
            onChange={(e) => {
              for (const f of e.target.files ?? []) void attachFile(repoId, f);
              e.target.value = '';
            }}
          />
          {live ? (
            <span
              className="ai-mode is-busy"
              role="status"
              aria-label={`Working, ${fmtTokens(tokens)} tokens, ${secs} seconds`}
            >
              <span className="ai-wave" aria-hidden>
                <i />
                <i />
                <i />
                <i />
              </span>
              <em>{tokens ? fmtTokens(tokens) : 'Thinking'}</em>
              <small>
                {tokens ? 'tokens · ' : ''}
                {secs} s
              </small>
            </span>
          ) : (
            <button
              type="button"
              className="ai-mode"
              disabled={!s}
              aria-label={`Model ${s?.model ?? 'usual'}, thinking ${s?.effort ?? 'off'}`}
              aria-expanded={chooser}
              onClick={() => setChooser(true)}
            >
              <span className="ai-dot" />
              <em>{s?.model ?? 'Usual model'}</em>
              <span className="ai-ticks" aria-hidden>
                {[0, 1, 2, 3].map((i) => (
                  <i key={i} className={i < effortBars(s?.effort ?? null) ? 'is-on' : ''} />
                ))}
              </span>
              <Icon name="up" size={12} />
            </button>
          )}
          <button
            type="button"
            className="ai-ic-btn"
            disabled={!s}
            aria-label={`Tools, ${toolsOn(s) > 0 ? `${toolsOn(s)} on` : 'none on'}`}
            onClick={() => setChooser(true)}
          >
            <Icon name="tools" />
            {toolsOn(s) > 0 ? <span className="ai-badge">{toolsOn(s)}</span> : null}
          </button>
          {live ? (
            <button
              type="button"
              className="ai-stopb"
              aria-label="Stop"
              data-testid="ai-stop"
              onClick={() => void stop(sid)}
            >
              <svg viewBox="0 0 26 26" aria-hidden>
                <circle
                  cx="13"
                  cy="13"
                  r="10"
                  fill="none"
                  stroke="currentColor"
                  strokeOpacity=".25"
                  strokeWidth="2"
                />
                <g className="ai-turning">
                  <circle
                    cx="13"
                    cy="13"
                    r="10"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeDasharray="16 60"
                  />
                </g>
                <rect x="9.5" y="9.5" width="7" height="7" rx="1.6" fill="currentColor" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="ai-sendb"
              aria-label="Send"
              data-testid="ai-send"
              disabled={busy || !text.trim()}
              onClick={submit}
            >
              <Icon name="send" />
            </button>
          )}
        </div>
      </div>
      {chooser && thread ? <Chooser thread={thread} onClose={() => setChooser(false)} /> : null}
    </div>
  );
}

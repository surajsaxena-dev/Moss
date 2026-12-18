/**
 * The composer: one surface with the chips (the selection, dropped files,
 * @files), the text, and a bar with attach, the chip of the chooser (the model, the mode, five
 * steps of thinking), the tools, and Send (Stop while a turn runs; new words wait in a queue).
 */
import { useMemo, useRef, useState } from 'react';
import { Beam, Orb } from '../../ui/fx/index.ts';
import { useMoss } from '../moss.ts';
import { useCode } from '../store.ts';
import { hueOf } from '../themes.ts';
import { turnActivity } from './activity.ts';
import { Chooser } from './Chooser.tsx';
import { BARS, effortBars, levelLabel, levelsOf, modelOf } from './levels.ts';
import {
  fmtTokens,
  modelsOf,
  modeOfSession,
  nameOf,
  type ProviderInfo,
  runningTurn,
  type SessionInfo,
  type Thread,
} from './model.ts';
import { MODE_INFO } from './modes.ts';
import { Icon } from './parts.tsx';
import { useSeconds } from './Stream.tsx';
import {
  ask,
  attachFile,
  dropAttachment,
  dropQueued,
  sendQueued,
  setSelection,
  stop,
  useAi,
} from './store.ts';
import { toolsOn } from './Tools.tsx';

export { extraNote, toolsOn } from './Tools.tsx';

const BAR_IDS = Array.from({ length: BARS }, (_, i) => i);

/** What the chip of the composer says: the model, the mode, the level, and how many bars are lit. */
export function chipOf(
  s: SessionInfo | undefined,
  providers: ReadonlyArray<ProviderInfo> | null,
): { name: string; mode: string; thinking: string; levels: number; bars: number } {
  const info = s ? providers?.find((p) => p.id === s.provider) : undefined;
  const models = modelsOf(info, s?.profileId);
  const levels = s ? levelsOf(models, s.model) : [];
  const profile = info?.profiles.find((p) => p.id === s?.profileId) ?? info?.profiles[0];
  const signedIn = profile ? profile.auth.signedIn || profile.hasKey : true;
  // An assistant that cannot run says why in the chip, so the chooser behind it has its action.
  const name = !s
    ? 'Model'
    : info && (!info.installed || profile?.installed === false)
      ? 'Not installed'
      : info && !signedIn
        ? 'Signed out'
        : (modelOf(models, s.model)?.name ?? (s.model ? s.model : 'Default'));
  return {
    name,
    mode: MODE_INFO[s ? modeOfSession(s) : 'ask'].label,
    thinking: s?.effort ? levelLabel(s.effort) : 'Auto',
    levels: levels.length,
    bars: effortBars(s?.effort ?? null, levels),
  };
}

/** The paths that the text names with @. */
export function mentionsOf(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:^|\s)@([\w./-]+[\w-])/g)].map((m) => m[1] as string))];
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
  const chip = useRef<HTMLButtonElement | null>(null);
  const providers = useAi((st) => st.providers);
  const live = runningTurn(thread);
  // The light rides the border of the composer while the assistant writes; the orb says what it does.
  const doing = live ? turnActivity(live) : null;
  const hue = hueOf(useMoss((st) => st.room));
  const secs = useSeconds(live?.at ?? '', live !== null);
  const who = nameOf(providers, provider, thread?.session.profileId ?? null);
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
  const chipView = chipOf(s, providers);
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
        <Beam active={doing === 'writing'} hue={hue} size="md" radius={20} inset={1} />
        {queue.map((q, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the queue keeps its order.
          <div className="ai-queued" key={i}>
            <b>{live ? 'Queued' : 'Waits'}</b>
            <span>{q.shown ?? q.text}</span>
            {live ? null : (
              <button
                type="button"
                aria-label="Send now"
                title="Send now"
                onClick={() => void sendQueued(sid, i)}
              >
                <Icon name="send" size={14} />
              </button>
            )}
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
              <Orb activity={doing ?? 'thinking'} size={20} />
              <em>{tokens ? fmtTokens(tokens) : 'Thinking'}</em>
              <small>
                {tokens ? 'tokens · ' : ''}
                {secs} s
              </small>
            </span>
          ) : (
            <button
              type="button"
              ref={chip}
              className={`ai-mode${s?.ultracode ? ' is-ultra' : ''}`}
              disabled={!s}
              aria-label={`Model ${chipView.name}, mode ${chipView.mode}, thinking ${chipView.thinking}`}
              aria-haspopup="dialog"
              aria-expanded={chooser}
              data-testid="ai-chip"
              onClick={() => setChooser(true)}
            >
              <span className="ai-dot" />
              <em>{chipView.name}</em>
              <span className="ai-mtag">{chipView.mode}</span>
              {chipView.levels > 0 ? (
                <span
                  className={`ai-ticks is-five${s?.effort == null ? ' is-soft' : ''}`}
                  aria-hidden
                >
                  {BAR_IDS.map((i) => (
                    <i key={i} className={i < chipView.bars ? 'is-on' : ''} />
                  ))}
                </span>
              ) : null}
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
      {chooser && thread ? (
        <Chooser
          thread={thread}
          onClose={() => {
            setChooser(false);
            window.setTimeout(() => chip.current?.focus(), 0);
          }}
        />
      ) : null}
    </div>
  );
}

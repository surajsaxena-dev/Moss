/**
 * The chooser of a session: mode, model and thinking, with Ultracode and the tools.
 *
 * - Mode: a track of four stops, from careful to on its own. Keep and Auto ask for their consents
 *   once, in Moss's own sheet; said no, the mode stays.
 * - Model: the usual one first, then the main ones, then "N more models". An assistant with no
 *   models says why (Not installed, Signed out) and offers the action. The list is never empty.
 * - Thinking: the levels that the program lists for the chosen model, and Auto, which is the
 *   default of the model. A model with no levels has no row, and no Ultracode.
 * - Ultracode is off in the kernel: the switch shows its reason and never turns on.
 */
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useSlide, Wait } from '../../ui/fx/index.ts';
import {
  levelsOf,
  type ModelInfo,
  modelOf,
  moreWords,
  noModels,
  splitModels,
  thinkChoices,
  thinkIndex,
  thinkNote,
} from './levels.ts';
import {
  modelsOf,
  modeOfSession,
  nameOf,
  PROGRAM,
  programTitle,
  type SessionInfo,
  type Thread,
} from './model.ts';
import { MODE_INFO, MODE_NEEDS, MODES, type Mode, modeHeading, modeIndex } from './modes.ts';
import { Glint, Icon, PathIcon } from './parts.tsx';
import { ensureModels, loadProviders, patchSession, runInPanel, setView, useAi } from './store.ts';
import { Tools } from './Tools.tsx';

/** What the chooser shows before the kernel has answered a change. */
interface Overlay {
  mode?: Mode;
  model?: string | null;
  effort?: string | null;
}

function NoModelsCard({
  why,
  s,
  name,
  program,
}: {
  why: 'missing' | 'signed-out' | 'none';
  s: SessionInfo;
  name: string;
  program: string;
}) {
  // An assistant of your own has no install or sign-in of Moss: its form fixes both.
  const own = s.provider === 'own';
  const words = {
    missing: own
      ? ['Not found', `Moss does not find the program of ${name}.`]
      : ['Not installed', `${programTitle(s.provider)} is not on this Mac.`],
    'signed-out': own
      ? ['Needs a key', `${name} answers once it has its key.`]
      : ['Signed out', `Sign in to ${name} to see its models.`],
    none: own
      ? ['No model list', `${name} picks its model itself.`]
      : ['No models yet', `Moss could not read the list from ${program}.`],
  }[why];
  return (
    <div className="ai-nomodels" role="status" data-testid="ai-nomodels" data-why={why}>
      <div>
        <strong>{words[0]}</strong>
        <small>{words[1]}</small>
      </div>
      {own && why !== 'none' ? (
        <Glint tone="p" size="sm" onClick={() => setView('accounts')}>
          Change it
        </Glint>
      ) : own ? null : why === 'missing' ? (
        <Glint
          tone="p"
          size="sm"
          onClick={() => void runInPanel('install', s.provider, 'default', s.repoId)}
        >
          Get {program}
        </Glint>
      ) : why === 'signed-out' ? (
        <Glint
          tone="p"
          size="sm"
          onClick={() => void runInPanel('login', s.provider, s.profileId, s.repoId)}
        >
          Sign in
        </Glint>
      ) : (
        <Glint size="sm" onClick={() => void loadProviders(true, true)}>
          Look again
        </Glint>
      )}
    </div>
  );
}

/**
 * A track of buttons with a pill under the one that is on. The pill flows from one button to the
 * next (src/ui/fx); without it (reduce motion) the CSS thumb of the track slides, as before.
 */
function Track({
  className,
  label,
  n,
  at,
  testId,
  children,
}: {
  className: string;
  label: string;
  n: number;
  at: number;
  testId?: string;
  children: ReactNode;
}) {
  // The chooser grows in for a moment: the pill takes over when it has its size.
  const slide = useSlide<HTMLDivElement>({
    selector: 'button.is-on',
    fill: 'var(--af)',
    shadow: '0 3px 8px -3px rgba(20, 16, 40, 0.35)',
    settle: 380,
  });
  return (
    // biome-ignore lint/a11y/useSemanticElements: a track of buttons with a sliding thumb; a fieldset cannot hold it
    <div
      ref={slide.ref}
      {...slide.props}
      className={className}
      role="group"
      aria-label={label}
      data-testid={testId}
      style={{ ['--n' as string]: n, ['--i' as string]: at }}
    >
      {slide.layer}
      {children}
    </div>
  );
}

export function Chooser({ thread, onClose }: { thread: Thread; onClose(): void }) {
  const s = thread.session;
  const info = useAi((st) => st.providers?.find((p) => p.id === s.provider));
  const reading = useAi((st) => st.reading);
  const [over, setOver] = useState<Overlay>({});
  const [expanded, setExpanded] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const first = useRef<HTMLButtonElement | null>(null);
  const noteId = useId();

  useEffect(() => {
    ensureModels();
    first.current?.focus();
  }, []);

  const name = useAi((st) => nameOf(st.providers, s.provider, s.profileId));
  const program = PROGRAM[s.provider];
  const models: ModelInfo[] = modelsOf(info, s.profileId);
  const mode = over.mode ?? modeOfSession(s);
  const model = 'model' in over ? (over.model ?? null) : s.model;
  const effort = 'effort' in over ? (over.effort ?? null) : s.effort;
  const levels = levelsOf(models, model);
  const choices = thinkChoices(levels);
  const current = modelOf(models, model);
  const profile = info?.profiles.find((p) => p.id === s.profileId) ?? info?.profiles[0];
  const signedIn = profile ? profile.auth.signedIn || profile.hasKey : false;
  const empty = info
    ? noModels(info.installed && profile?.installed !== false, signedIn, models)
    : null;
  const list = splitModels(models, model, expanded);
  const uc = info?.ultracode;
  const ucShown = choices.length > 0 && uc != null && (uc.available || uc.reason !== null);

  const change = async (next: Overlay, patch: Parameters<typeof patchSession>[1]) => {
    setNote(null);
    setOver(next);
    const r = await patchSession(s.id, patch);
    setOver({});
    if (!r.ok) setNote(r.message);
  };

  return (
    <>
      <button type="button" className="ai-scrim" aria-label="Close" onClick={onClose} />
      <div
        className="ai-pop ai-chooser"
        role="dialog"
        aria-label="Mode, model and thinking"
        data-testid="ai-chooser"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <h4>{modeHeading(name)}</h4>
        <Track className="ai-mtrack" label="Mode" n={MODES.length} at={modeIndex(mode)}>
          {MODES.map((m) => (
            <button
              type="button"
              key={m}
              ref={m === mode ? first : undefined}
              className={m === mode ? 'is-on' : ''}
              aria-pressed={m === mode}
              data-testid={`ai-mode-${m}`}
              onClick={() => {
                if (m === mode) return;
                // A mode that needs a consent waits for the answer before the thumb moves.
                void change(MODE_NEEDS[m].length ? {} : { mode: m }, { mode: m });
              }}
            >
              <PathIcon d={MODE_INFO[m].icon} />
              {MODE_INFO[m].label}
            </button>
          ))}
        </Track>
        <div className="ai-mscale" aria-hidden>
          <span>CAREFUL</span>
          <span>ON ITS OWN</span>
        </div>
        <p className="ai-mdesc" data-testid="ai-mdesc">
          {MODE_INFO[mode].short}{' '}
          <button
            type="button"
            className="ai-more-link"
            onClick={() => {
              setView('modes');
              onClose();
            }}
          >
            About the modes
          </button>
        </p>
        {note ? (
          <p className="ai-note is-warn" role="status" id={noteId} data-testid="ai-chooser-note">
            {note}
          </p>
        ) : null}

        <h4>MODEL</h4>
        {info === undefined ? (
          <p className="ai-note">
            <Wait activity="reading">Moss looks for the assistants on this Mac…</Wait>
          </p>
        ) : empty ? (
          <NoModelsCard why={empty} s={s} name={name} program={program} />
        ) : (
          <>
            {list.shown.map((m) => {
              const on = current?.value === m.value;
              return (
                <button
                  type="button"
                  key={m.value}
                  className={`ai-opt${on ? ' is-on' : ''}`}
                  aria-pressed={on}
                  data-testid={`ai-model-${m.value}`}
                  onClick={() => {
                    // A list with no "Default" shows its first model as the usual one: a tap on it
                    // still pins that model, so the session no longer depends on the program's own pick.
                    const pin = model === null && m.value !== 'default';
                    if (!on || pin)
                      void change(
                        { model: m.value === 'default' ? null : m.value },
                        { model: m.value },
                      );
                  }}
                >
                  <span>
                    {m.name}
                    {m.description ? <small>{m.description}</small> : null}
                  </span>
                  {on ? <Icon name="check" /> : null}
                </button>
              );
            })}
            {list.more > 0 ? (
              <button
                type="button"
                className="ai-more"
                aria-expanded={false}
                onClick={() => setExpanded(true)}
              >
                {moreWords(list.more)}
                <Icon name="down" size={12} />
              </button>
            ) : expanded ? (
              <button
                type="button"
                className="ai-more"
                aria-expanded
                onClick={() => setExpanded(false)}
              >
                Fewer models
                <Icon name="up" size={12} />
              </button>
            ) : null}
            {reading ? (
              <p className="ai-note" role="status">
                <Wait activity="reading">Reading the list from {program}…</Wait>
              </p>
            ) : null}
          </>
        )}

        {choices.length > 0 ? (
          <>
            <h4>THINKING</h4>
            <Track
              className="ai-think ai-thinkv"
              label={`Thinking for ${current?.name ?? 'this model'}`}
              n={choices.length}
              at={thinkIndex(levels, effort)}
              testId="ai-think"
            >
              {choices.map((c) => {
                const on =
                  c.value === effort || (c.value === null && !levels.includes(effort ?? ''));
                return (
                  <button
                    type="button"
                    key={c.label}
                    className={on ? 'is-on' : ''}
                    aria-pressed={on}
                    data-testid={`ai-think-${c.value ?? 'auto'}`}
                    onClick={() => {
                      if (!on) void change({ effort: c.value }, { effort: c.value });
                    }}
                  >
                    {c.label}
                  </button>
                );
              })}
            </Track>
            <p className="ai-tnote" data-testid="ai-tnote">
              {s.ultracode ? 'Ultracode thinks at Extra or Max.' : thinkNote(current, effort)}
            </p>
          </>
        ) : null}

        {choices.length === 0 && current && !empty ? (
          <p className="ai-note" data-testid="ai-nothink">
            {current.name} has no thinking steps. It thinks on its own.
          </p>
        ) : null}

        {ucShown && uc ? (
          <div className="ai-tog ai-tog-card">
            <div>
              <strong>Ultracode</strong>
              <small id={`${noteId}-uc`}>
                {uc.available
                  ? `${name} splits a large task across many agents at once. It uses far more of your plan.`
                  : uc.reason}
              </small>
            </div>
            <button
              type="button"
              className={`ai-sw${s.ultracode ? ' is-on' : ''}${uc.available ? '' : ' is-off'}`}
              role="switch"
              aria-checked={s.ultracode === true}
              aria-disabled={!uc.available}
              aria-label="Ultracode"
              aria-describedby={`${noteId}-uc`}
              data-testid="ai-ultracode"
              onClick={() => {
                if (!uc.available) return;
                const top = ['max', 'xhigh'].find((l) => levels.includes(l)) ?? null;
                void change(
                  {},
                  { ultracode: !s.ultracode, ...(!s.ultracode && top ? { effort: top } : {}) },
                );
              }}
            />
          </div>
        ) : null}

        <Tools s={s} />
      </div>
    </>
  );
}

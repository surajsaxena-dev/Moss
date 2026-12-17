/**
 * Your own assistants (Settings › Assistants › Your own, the + of the bead rail, and the Accounts
 * view of one of them): add, change and remove them.
 *
 * - A program that speaks the Agent Client Protocol: Moss starts it for each turn. What it asks of
 *   Moss (read or change a file, run a command) goes through the checks of Moss and waits for you.
 * - A model behind an address with the chat API of OpenAI: Moss runs the turn itself, with the same
 *   tools and checks. A key is optional and stays in the vault.
 *
 * The kernel asks before it adds or changes what runs (a dialog of the Mac shows the command).
 */
import { useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { KeyCard } from './KeyCard.tsx';
import * as k from './kernel.ts';
import type { ProfileInfo } from './model.ts';
import {
  describeOwn,
  EMPTY_FORM,
  formOf,
  formProblem,
  isLocal,
  type OwnForm,
  ownState,
  specOf,
} from './own.ts';
import { Glint, Icon } from './parts.tsx';
import { chooseProvider, loadProviders, useAi } from './store.ts';

const NO_PROFILES: ProfileInfo[] = [];

const STATE_WORDS = {
  ready: null,
  missing: 'Moss does not find its program',
  'needs-key': 'Needs a key',
} as const;

export function OwnAssistants({
  repoId,
  inPanel = false,
  startWith = null,
}: {
  repoId: string | null;
  /** In the panel, a new assistant opens its chat. */
  inPanel?: boolean;
  /** The one to show first; null shows the form that adds one. */
  startWith?: string | null;
}) {
  const loaded = useAi((s) => s.providers !== null);
  const profiles = useAi((s) => s.providers?.find((p) => p.id === 'own')?.profiles ?? NO_PROFILES);
  const [picked, setPicked] = useState<string | null>(startWith);
  const [note, setNote] = useState<string | null>(null);
  const editing = profiles.find((p) => p.id === picked) ?? null;
  if (!loaded)
    return (
      <p className="ai-note">
        <Wait activity="reading">Moss looks for the assistants on this Mac…</Wait>
      </p>
    );
  return (
    <div className="ai-body-in" data-testid="ai-own" data-hue="own">
      <h2 className="ai-h2">Your own assistants</h2>
      {profiles.length === 0 ? (
        <p className="ai-note">
          Add a program that speaks the Agent Client Protocol, or a model behind an address with the
          chat API of OpenAI: one on this Mac, such as Ollama or LM Studio, or a service with a key.
        </p>
      ) : null}
      {profiles.map((p) => {
        const state = ownState(p);
        const on = p.id === editing?.id;
        return (
          <button
            type="button"
            key={p.id}
            className={`ai-prow${on ? ' is-on' : ''}`}
            aria-pressed={on}
            data-testid={`ai-own-row-${p.id}`}
            onClick={() => {
              setNote(null);
              setPicked(p.id);
            }}
          >
            <span className="ai-av">
              <Icon name={p.own?.kind === 'model' ? 'cube' : 'prompt'} size={14} />
            </span>
            <span className="ai-prow-t">
              <strong>{p.name}</strong>
              <small className="ai-own-line" title={describeOwn(p.own)}>
                {describeOwn(p.own)}
              </small>
            </span>
            {STATE_WORDS[state] ? (
              <span className="ai-pill is-warn">{STATE_WORDS[state]}</span>
            ) : null}
          </button>
        );
      })}
      {editing ? (
        <button
          type="button"
          className="ai-prow is-add"
          data-testid="ai-own-new"
          onClick={() => {
            setNote(null);
            setPicked(null);
          }}
        >
          <span className="ai-av">
            <Icon name="plus" size={14} />
          </span>
          <span className="ai-prow-t">
            <strong>Add an assistant…</strong>
          </span>
        </button>
      ) : null}
      <FormCard
        key={editing?.id ?? 'new'}
        profile={editing}
        repoId={repoId}
        inPanel={inPanel}
        onDone={(id, words) => {
          setPicked(id);
          setNote(words);
        }}
      />
      {note ? (
        <p className="ai-note" role="status" data-testid="ai-own-note">
          {note}
        </p>
      ) : null}
    </div>
  );
}

function FormCard({
  profile,
  repoId,
  inPanel,
  onDone,
}: {
  profile: ProfileInfo | null;
  repoId: string | null;
  inPanel: boolean;
  onDone(id: string | null, note: string | null): void;
}) {
  const start = profile ? formOf(profile) : EMPTY_FORM;
  const [form, setForm] = useState<OwnForm>(start);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const problem = formProblem(form);
  const touched = JSON.stringify(form) !== JSON.stringify(start);
  const put = (patch: Partial<OwnForm>) => {
    setNote(null);
    setForm((f) => ({ ...f, ...patch }));
  };
  const agent = form.kind === 'agent';

  const submit = async () => {
    if (problem || busy) return;
    setBusy(true);
    setNote(null);
    try {
      if (profile) {
        const r = await k.updateOwn(profile.id, form.name.trim(), specOf(form));
        await loadProviders(false, true);
        onDone(
          profile.id,
          r.consentsEnded
            ? 'Saved. It runs something else now, so each repo asks again before it reads.'
            : 'Saved.',
        );
      } else {
        const r = await k.addOwn(form.name.trim(), specOf(form), key.trim() || undefined);
        await loadProviders(false, true);
        if (inPanel && repoId) chooseProvider('own', repoId, r.profile.id);
        else
          onDone(r.profile.id, `${r.profile.name} is added. It is in the panel, next to Claude.`);
      }
    } catch (error) {
      setNote(k.problemOf(error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="ai-acct" data-testid="ai-own-form">
        <h3>
          <Icon name={profile ? (agent ? 'prompt' : 'cube') : 'plus'} size={18} />
          {profile ? `Change ${profile.name}` : 'Add an assistant'}
        </h3>
        <div className="ai-segs is-small" role="radiogroup" aria-label="Kind of assistant">
          {(
            [
              ['agent', 'Program', 'prompt'],
              ['model', 'Model address', 'cube'],
            ] as const
          ).map(([kind, label, icon]) => (
            // biome-ignore lint/a11y/useSemanticElements: two segments of one control, styled as the other segments
            <button
              type="button"
              key={kind}
              role="radio"
              aria-checked={form.kind === kind}
              className={form.kind === kind ? 'is-on' : ''}
              data-testid={`ai-own-kind-${kind}`}
              onClick={() => put({ kind })}
            >
              <Icon name={icon} size={12} />
              {label}
            </button>
          ))}
        </div>
        <label className="ai-flabel">
          Name
          <input
            className="ai-field"
            data-testid="ai-own-name"
            placeholder={agent ? 'Gemini' : 'Local model'}
            maxLength={40}
            value={form.name}
            onChange={(e) => put({ name: e.target.value })}
          />
        </label>
        {agent ? (
          <>
            <label className="ai-flabel">
              Program
              <input
                className="ai-field is-mono"
                data-testid="ai-own-command"
                placeholder="Its name on the PATH, or its full path"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={form.command}
                onChange={(e) => put({ command: e.target.value })}
              />
            </label>
            <label className="ai-flabel">
              Arguments
              <input
                className="ai-field is-mono"
                data-testid="ai-own-args"
                placeholder="As in a terminal; quotes keep spaces"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={form.args}
                onChange={(e) => put({ args: e.target.value })}
              />
            </label>
          </>
        ) : (
          <>
            <label className="ai-flabel">
              Address
              <input
                className="ai-field is-mono"
                data-testid="ai-own-url"
                placeholder="http://localhost:11434/v1"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={form.baseUrl}
                onChange={(e) => put({ baseUrl: e.target.value })}
              />
            </label>
            <label className="ai-flabel">
              Model
              <input
                className="ai-field is-mono"
                data-testid="ai-own-model"
                placeholder="Its name at that address"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={form.model}
                onChange={(e) => put({ model: e.target.value })}
              />
            </label>
            {profile ? null : (
              <label className="ai-flabel">
                API key
                <input
                  className="ai-field"
                  type="password"
                  autoComplete="off"
                  data-testid="ai-own-key"
                  placeholder={
                    isLocal(form.baseUrl)
                      ? 'None needed on this Mac'
                      : 'Optional; kept in the vault'
                  }
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
              </label>
            )}
          </>
        )}
        <div className="ai-row2">
          <Glint
            tone="p"
            disabled={problem !== null || busy || (profile !== null && !touched)}
            data-testid="ai-own-save"
            onClick={() => void submit()}
          >
            {busy ? (
              <Wait activity="reading">{profile ? 'Saving…' : 'Adding…'}</Wait>
            ) : profile ? (
              'Save'
            ) : (
              'Add'
            )}
          </Glint>
          {profile && inPanel && repoId ? (
            <Glint
              data-testid="ai-own-use"
              onClick={() => chooseProvider('own', repoId, profile.id)}
            >
              Open its chat
            </Glint>
          ) : null}
        </div>
        <p className={`ai-note${note || (touched && problem) ? ' is-warn' : ''}`} role="status">
          {note ??
            (touched && problem
              ? problem
              : agent
                ? 'Moss starts it for each turn, as you, in the folder of the repo. What it asks of Moss (to read or change a file, or to run a command) goes through the checks of Moss and waits for you. What it does by itself does not: add only a program that you trust. It signs in its own way.'
                : 'Moss sends your question, and the files that the model reads, to this address. A key stays in the vault and goes to this address only. A model on this Mac needs no key.')}
        </p>
      </div>
      {profile?.own?.kind === 'model' ? (
        <KeyCard
          provider="own"
          profileId={profile.id}
          hasKey={profile.hasKey}
          label={profile.name}
        />
      ) : null}
      {profile ? (
        <div className="ai-own-acts">
          {repoId ? (
            <button
              type="button"
              className="ai-lnk"
              onClick={async () => {
                try {
                  await k.revokeConsent(repoId, 'own', profile.id);
                  setNote(
                    `${profile.name} can no longer read this repo. The next question asks again.`,
                  );
                } catch (error) {
                  setNote(k.problemOf(error).message);
                }
              }}
            >
              Stop {profile.name} reading this repo
            </button>
          ) : null}
          <button
            type="button"
            className="ai-lnk"
            data-testid="ai-own-remove"
            onClick={async () => {
              try {
                await k.removeProfile('own', profile.id);
                await loadProviders(false, true);
                onDone(null, `${profile.name} is removed, with its sessions and its key.`);
              } catch (error) {
                setNote(k.problemOf(error).message);
              }
            }}
          >
            Remove {profile.name}
          </button>
        </div>
      ) : null}
    </>
  );
}

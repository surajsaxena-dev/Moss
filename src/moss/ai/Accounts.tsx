/**
 * Profiles and sign-in of an assistant: "My account on this Mac" (a
 * terminal of Rumi runs the sign-in of the program) and "API key" (kept in
 * the vault; Moss never reads it back). Gemini takes a paid key or a
 * business plan of Google only. A missing program gets its official install.
 */
import { useState } from 'react';
import * as k from './kernel.ts';
import { PROGRAM, PROVIDER_NAME, type ProviderId, programTitle } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { chooseProfile, loadProviders, useAi } from './store.ts';

function say(error: unknown): string {
  return k.problemOf(error).message;
}

function KeyCard({
  provider,
  profileId,
  hasKey,
}: {
  provider: ProviderId;
  profileId: string;
  hasKey: boolean;
}) {
  const [value, setValue] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const gemini = provider === 'gemini';
  return (
    <div className="ai-acct">
      <h3>
        <Icon name="key" size={18} />
        API key
      </h3>
      <input
        className="ai-field"
        type="password"
        autoComplete="off"
        aria-label={`${PROVIDER_NAME[provider]} API key`}
        placeholder={hasKey ? 'A key is in the vault' : 'Paste a key'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <div className="ai-row2">
        <Glint
          tone="p"
          disabled={value.trim().length < 8}
          onClick={async () => {
            try {
              await k.setKey(provider, profileId, value.trim());
              setValue('');
              setNote('The key is in the vault.');
              await loadProviders();
            } catch (error) {
              setNote(say(error));
            }
          }}
        >
          Keep the key
        </Glint>
        {hasKey ? (
          <Glint
            onClick={async () => {
              await k.setKey(provider, profileId, null).catch((e) => setNote(say(e)));
              await loadProviders();
            }}
          >
            Remove it
          </Glint>
        ) : null}
      </div>
      <p className="ai-note">
        {note ??
          (gemini
            ? 'A paid key of Google AI Studio or Vertex AI. Kept in the vault. Moss never reads it back.'
            : 'Kept in the vault. Moss never reads it back.')}
      </p>
    </div>
  );
}

export function Accounts({ repoId, provider }: { repoId: string; provider: ProviderId }) {
  const info = useAi((s) => s.providers?.find((p) => p.id === provider));
  const chosen = useAi((s) => s.profileOf[provider] ?? 'default');
  const [name, setName] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const who = PROVIDER_NAME[provider];
  if (!info) return <p className="ai-note">Moss asks Rumi which assistants are on this Mac…</p>;
  if (!info.installed)
    return (
      <div className="ai-body-in">
        <div className="ai-notice" role="status">
          <span className="ai-ni is-i">
            <Icon name="get" />
          </span>
          <div>
            <strong>{programTitle(provider)} is missing</strong>
            <p>Moss opens a terminal with the official install command. Needs the shell consent.</p>
            <div className="ai-acts">
              <Glint
                tone="p"
                size="sm"
                onClick={() => void k.install(provider, repoId).catch((e) => setNote(say(e)))}
              >
                Get {PROGRAM[provider]}
              </Glint>
              <Glint size="sm" onClick={() => void loadProviders(true)}>
                Look again
              </Glint>
            </div>
          </div>
        </div>
        {note ? <p className="ai-note">{note}</p> : null}
      </div>
    );
  const profile = info.profiles.find((p) => p.id === chosen) ?? info.profiles[0];
  return (
    <div className="ai-body-in">
      <h2 className="ai-h2">
        {provider === 'gemini' ? 'Sign in to Gemini' : `Profiles for ${who}`}
      </h2>
      {provider === 'gemini' ? (
        <div className="ai-limit" role="note">
          <span className="ai-ni is-i">
            <Icon name="ask" />
          </span>
          <div>
            <strong>A personal Google account does not work here</strong>
            <p>
              Since June 2026 the Gemini CLI serves a paid API key or a Google business plan only.
            </p>
          </div>
        </div>
      ) : null}
      {info.profiles.map((p) => (
        <button
          type="button"
          key={p.id}
          className={`ai-prow${p.id === profile?.id ? ' is-on' : ''}`}
          aria-pressed={p.id === profile?.id}
          onClick={() => chooseProfile(provider, p.id)}
        >
          <span className="ai-av">{(p.name || 'P').slice(0, 1).toUpperCase()}</span>
          <span className="ai-prow-t">
            <strong>{p.name || 'Personal'}</strong>
            <small>
              {p.problem ??
                (p.auth.signedIn
                  ? p.auth.method === 'apiKey'
                    ? 'API key'
                    : `My account on this Mac${p.auth.plan ? ` · ${p.auth.plan}` : ''}`
                  : 'Not signed in')}
            </small>
          </span>
          {p.id === profile?.id ? <span className="ai-pill">In use</span> : null}
        </button>
      ))}
      {profile ? (
        <>
          <div className="ai-acct">
            <h3>
              <Icon name="mac" size={18} />
              {provider === 'gemini' ? 'Business plan' : 'My account on this Mac'}
            </h3>
            <Glint
              tone={profile.auth.signedIn ? 'q' : 'p'}
              onClick={() =>
                void k.login(provider, profile.id, repoId).catch((e) => setNote(say(e)))
              }
            >
              {profile.auth.signedIn
                ? 'Sign in again'
                : provider === 'gemini'
                  ? 'Sign in with the work account'
                  : 'Sign in'}
            </Glint>
            <p className="ai-note">
              {provider === 'gemini'
                ? 'Gemini Code Assist Standard or Enterprise. Opens a terminal in this repo. Needs the shell consent. Your own ~/.gemini stays as it is.'
                : 'Opens a terminal in this repo. Needs the shell consent. Your sessions stay when you switch.'}
            </p>
          </div>
          <KeyCard provider={provider} profileId={profile.id} hasKey={profile.hasKey} />
          <div className="ai-acct">
            <h3>
              <Icon name="shield" size={18} />
              Budget for each day
            </h3>
            <Budget provider={provider} profileId={profile.id} usd={profile.budget.dailyUsd} />
            <p className="ai-note">
              {provider === 'gemini' || (provider === 'chatgpt' && profile.hasKey)
                ? `${who} tells its usage only at the end of a turn, so a turn with a budget gets a time limit from it.`
                : `${who} tells its usage while it works, so a turn stops as soon as it passes the budget.`}
            </p>
          </div>
        </>
      ) : null}
      <h3 className="ai-sect">ADD A PROFILE</h3>
      <div className="ai-row2">
        <input
          className="ai-field"
          aria-label="Name of the new profile"
          placeholder="Work"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Glint
          disabled={!name.trim()}
          onClick={async () => {
            try {
              const { profile: p } = await k.addProfile(provider, name.trim());
              setName('');
              chooseProfile(provider, p.id);
              await loadProviders();
            } catch (error) {
              setNote(say(error));
            }
          }}
        >
          Add
        </Glint>
      </div>
      {profile && profile.id !== 'default' ? (
        <button
          type="button"
          className="ai-lnk"
          onClick={async () => {
            await k.removeProfile(provider, profile.id).catch((e) => setNote(say(e)));
            chooseProfile(provider, 'default');
            await loadProviders();
          }}
        >
          Remove the profile {profile.name}
        </button>
      ) : null}
      <button
        type="button"
        className="ai-lnk"
        onClick={async () => {
          try {
            await k.revokeConsent(repoId, provider);
            setNote(`${who} can no longer read this repo. The next question asks again.`);
          } catch (error) {
            setNote(say(error));
          }
        }}
      >
        Stop {who} reading this repo
      </button>
      {note ? (
        <p className="ai-note" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

function Budget({
  provider,
  profileId,
  usd,
}: {
  provider: ProviderId;
  profileId: string;
  usd: number | null;
}) {
  const [value, setValue] = useState(usd === null ? '' : String(usd));
  return (
    <div className="ai-row2">
      <input
        className="ai-field"
        inputMode="decimal"
        aria-label="Budget in dollars for each day"
        placeholder="No budget"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <Glint
        onClick={async () => {
          const n = Number(value);
          await k
            .setBudget(provider, profileId, value.trim() && n > 0 ? n : null, null)
            .catch(() => {});
          await loadProviders();
        }}
      >
        Set
      </Glint>
    </div>
  );
}

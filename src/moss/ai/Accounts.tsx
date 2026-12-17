/**
 * Profiles and sign-in of an assistant (Settings › Assistants, and the Accounts view of the panel).
 *
 * - The account card: how you signed in, the plan, the email (masked until Show), the account and
 *   organization ids (masked, with Copy), and the version of the program.
 * - "Sign in again" opens the sign-in inside Moss, in a card with its terminal, so you can paste
 *   the code. "Use an API key" keeps a key in the vault; Moss never reads it back. Antigravity
 *   signs in with Google only, so it has no key row.
 * - A missing program gets its official install, in the same kind of card.
 */
import { useEffect, useState } from 'react';
import { type AccountRow, accountView } from './account.ts';
import * as k from './kernel.ts';
import {
  PROGRAM,
  PROVIDER_NAME,
  type ProfileInfo,
  type ProviderId,
  type ProviderInfo,
  programTitle,
} from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { SigninCard } from './SignIn.tsx';
import { signinKey } from './signin.ts';
import { chooseProfile, loadProviders, startTask, useAi } from './store.ts';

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
      <p className="ai-note">{note ?? 'Kept in the vault. Moss never reads it back.'}</p>
    </div>
  );
}

/** The rows of the account of a profile, with Show and Hide for the email and Copy for an id. */
function AccountCard({
  provider,
  info,
  profile,
  repoId,
  onKey,
}: {
  provider: ProviderId;
  info: ProviderInfo;
  profile: ProfileInfo | undefined;
  repoId: string;
  onKey(): void;
}) {
  const [email, setEmail] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const view = accountView(info, profile, { email });
  const who = PROVIDER_NAME[provider];
  // Antigravity signs in with Google only: it takes no API key.
  const google = provider === 'antigravity';
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(null), 1400);
    return () => window.clearTimeout(t);
  }, [copied]);
  const act = (r: AccountRow) => {
    if (r.reveal)
      return (
        <button
          type="button"
          aria-label={email ? 'Hide the email' : 'Show the email'}
          aria-pressed={email}
          onClick={() => setEmail(!email)}
        >
          {email ? 'Hide' : 'Show'}
        </button>
      );
    if (r.copy)
      return (
        <button
          type="button"
          aria-label={`Copy the ${r.label.toLowerCase()}`}
          onClick={() => {
            // The id is read now, from the profile: the page does not hold it while it is masked.
            const id = profile?.auth[r.copy as 'accountId' | 'orgId'];
            if (id) void navigator.clipboard?.writeText(id);
            setCopied(r.id);
          }}
        >
          {copied === r.id ? 'Copied' : 'Copy'}
        </button>
      );
    return <span />;
  };
  return (
    <div className="ai-acct ai-account" data-testid="ai-account" data-state={view.state}>
      <h3>
        <span className="ai-dot" />
        {who}
        <span className={`ai-apill is-${view.state}`} data-testid="ai-account-pill">
          {view.pill}
        </span>
      </h3>
      {view.rows.length > 0 ? (
        <div className="ai-kvs">
          {view.rows.map((r) => (
            <div className="ai-kv" key={r.id} data-row={r.id}>
              <span>{r.label}</span>
              <b className={r.mono ? 'is-mono' : undefined}>{r.value}</b>
              {act(r)}
            </div>
          ))}
        </div>
      ) : view.problem ? (
        <p className="ai-note">{view.problem}</p>
      ) : null}
      {view.state === 'missing' ? null : (
        <div className="ai-row2">
          <Glint
            tone={view.state === 'signed-in' ? 'q' : 'p'}
            data-testid="ai-signin-start"
            onClick={() => void startTask('login', provider, profile?.id ?? 'default', repoId)}
          >
            {view.state === 'signed-in'
              ? 'Sign in again'
              : google
                ? 'Sign in with Google'
                : 'Sign in'}
          </Glint>
          {google ? null : (
            <Glint onClick={onKey} data-testid="ai-use-key">
              Use an API key
            </Glint>
          )}
        </div>
      )}
      {view.state === 'missing' ? null : (
        <p className="ai-note">
          {google
            ? 'Sign-in opens in a card here, with a link for Google. It needs Allow terminals. Each profile keeps its own Google account. Antigravity takes no API key.'
            : 'Sign-in opens in a card here. Paste the code from the browser into it. It needs Allow terminals. Your sessions stay when you switch.'}
        </p>
      )}
    </div>
  );
}

export function Accounts({ repoId, provider }: { repoId: string; provider: ProviderId }) {
  const info = useAi((s) => s.providers?.find((p) => p.id === provider));
  const chosen = useAi((s) => s.profileOf[provider] ?? 'default');
  const [name, setName] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [key, setKey] = useState(false);
  const who = PROVIDER_NAME[provider];
  if (!info) return <p className="ai-note">Moss looks for the assistants on this Mac…</p>;
  const installKey = signinKey('install', provider, 'default');
  if (!info.installed)
    return (
      <div className="ai-body-in">
        <AccountCard
          key={`${provider}-missing`}
          provider={provider}
          info={info}
          profile={undefined}
          repoId={repoId}
          onKey={() => {}}
        />
        <div className="ai-notice" role="status">
          <span className="ai-ni is-i">
            <Icon name="get" />
          </span>
          <div>
            <strong>{programTitle(provider)} is missing</strong>
            <p>Moss opens the official install in a card here. It needs Allow terminals.</p>
            <div className="ai-acts">
              <Glint
                tone="p"
                size="sm"
                data-testid="ai-install-start"
                onClick={() => void startTask('install', provider, 'default', repoId)}
              >
                Get {PROGRAM[provider]}
              </Glint>
              <Glint size="sm" onClick={() => void loadProviders(true, true)}>
                Look again
              </Glint>
            </div>
          </div>
        </div>
        <SigninCard taskKey={installKey} />
        {note ? <p className="ai-note">{note}</p> : null}
      </div>
    );
  const profile = info.profiles.find((p) => p.id === chosen) ?? info.profiles[0];
  return (
    <div className="ai-body-in">
      <h2 className="ai-h2">Profiles for {who}</h2>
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
          <AccountCard
            key={`${provider}-${profile.id}`}
            provider={provider}
            info={info}
            profile={profile}
            repoId={repoId}
            onKey={() => setKey(!key)}
          />
          <SigninCard taskKey={signinKey('login', provider, profile.id)} />
          {provider !== 'antigravity' && (key || profile.hasKey) ? (
            <KeyCard provider={provider} profileId={profile.id} hasKey={profile.hasKey} />
          ) : null}
          <div className="ai-acct">
            <h3>
              <Icon name="shield" size={18} />
              Budget for each day
            </h3>
            <Budget provider={provider} profileId={profile.id} usd={profile.budget.dailyUsd} />
            <p className="ai-note">
              {provider === 'chatgpt' && profile.hasKey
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

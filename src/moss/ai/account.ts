/**
 * The account of an assistant, as Settings › Assistants shows it: how you signed in, the plan,
 * the email (masked until you press Show), the account and organization ids (masked, with Copy)
 * and the version of the program.
 *
 * The page keeps the secret parts out of the page while they are masked: a masked row holds the
 * masked text only, and Copy reads the id at the moment of the press.
 */
import type { AuthInfo, ProfileInfo, ProviderId, ProviderInfo } from './model.ts';

/** "sam@example.com" gives "s•••@example.com". The same mask as the kernel. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '•••';
  return `${email.charAt(0)}•••${email.slice(at)}`;
}

/** An id as eight dots and its last four characters: "••••••••-9f3a". */
export function maskId(id: string): string {
  return `••••••••-${id.slice(-4)}`;
}

/** "max" gives "Max"; "Go" and "Pro" stay as they are. */
export function titleCase(word: string): string {
  const w = word.trim();
  return w ? w.charAt(0).toUpperCase() + w.slice(1) : w;
}

export type AccountState = 'signed-in' | 'signed-out' | 'missing';

/**
 * Can an assistant answer with this profile: signed in (a key counts too), signed out, or is its
 * program missing. null: Moss has not read the assistants yet.
 */
export function stateOfAccount(
  info: ProviderInfo | undefined,
  profileId: string | undefined,
): AccountState | null {
  if (!info) return null;
  if (!info.installed) return 'missing';
  const p = info.profiles.find((x) => x.id === profileId) ?? info.profiles[0];
  // An assistant of your own: its program can be missing while the others are there.
  if (p?.installed === false) return 'missing';
  return p && (p.auth.signedIn || p.hasKey) ? 'signed-in' : 'signed-out';
}

export interface AccountRow {
  id: 'with' | 'email' | 'org' | 'plan' | 'account' | 'orgid' | 'program';
  label: string;
  /** What shows now: the masked text, or the real one after Show. */
  value: string;
  mono: boolean;
  /** This row has Show and Hide, for the email. */
  reveal: boolean;
  /** The id that Copy puts on the clipboard. It is read when you press Copy. */
  copy: 'accountId' | 'orgId' | null;
}

export interface AccountView {
  state: AccountState;
  /** The pill in the title: Signed in, Signed out or Not installed. */
  pill: string;
  rows: AccountRow[];
  /** Why the assistant cannot run, in words, when the kernel tells. */
  problem: string | null;
}

export const PROGRAM_LABEL: Record<ProviderId, string> = {
  claude: 'Claude Code',
  chatgpt: 'Codex',
  antigravity: 'Antigravity CLI',
  own: 'Program',
};

/** "Claude Max account", "ChatGPT account", "Google account" or "API key". */
export function signedInWith(provider: ProviderId, auth: AuthInfo): string {
  if (auth.method === 'apiKey') return 'API key';
  if (provider === 'antigravity') return 'Google account';
  if (provider === 'chatgpt') return 'ChatGPT account';
  return auth.plan ? `Claude ${titleCase(auth.plan)} account` : 'Claude account';
}

const row = (
  id: AccountRow['id'],
  label: string,
  value: string,
  more: Partial<Pick<AccountRow, 'mono' | 'reveal' | 'copy'>> = {},
): AccountRow => ({
  id,
  label,
  value,
  mono: more.mono ?? false,
  reveal: more.reveal ?? false,
  copy: more.copy ?? null,
});

/** The email as it shows now: the masked text, or the real address after Show. */
export function emailShown(auth: AuthInfo, show: boolean): string | null {
  const real = auth.email ?? null;
  if (real && show) return real;
  return auth.account ?? (real ? maskEmail(real) : null);
}

/** The rows of the account card of one profile of an assistant. */
export function accountView(
  provider: ProviderInfo,
  profile: ProfileInfo | undefined,
  show: { email: boolean },
): AccountView {
  if (!provider.installed)
    return { state: 'missing', pill: 'Not installed', rows: [], problem: provider.problem };
  const auth = profile?.auth;
  if (!profile || !auth?.signedIn)
    return {
      state: 'signed-out',
      pill: 'Signed out',
      rows: [],
      problem: profile?.problem ?? provider.problem,
    };
  const rows: AccountRow[] = [];
  const email = emailShown(auth, show.email);
  if (provider.id === 'antigravity') {
    // Antigravity signs in with Google: the email is the account.
    if (email) rows.push(row('email', 'Google account', email, { reveal: auth.email != null }));
  } else {
    rows.push(row('with', 'Signed in with', signedInWith(provider.id, auth)));
    if (email) rows.push(row('email', 'Email', email, { reveal: auth.email != null }));
    if (auth.org) rows.push(row('org', 'Organization', auth.org));
    if (auth.plan) rows.push(row('plan', 'Plan', titleCase(auth.plan)));
    if (auth.accountId)
      rows.push(
        row('account', 'Account ID', maskId(auth.accountId), { mono: true, copy: 'accountId' }),
      );
    if (auth.orgId)
      rows.push(row('orgid', 'Org ID', maskId(auth.orgId), { mono: true, copy: 'orgId' }));
  }
  if (provider.version)
    rows.push(row('program', PROGRAM_LABEL[provider.id], `${provider.version} · on this Mac`));
  return { state: 'signed-in', pill: 'Signed in', rows, problem: null };
}

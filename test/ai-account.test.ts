/**
 * Settings › Assistants: the account card. The email, the account id and the organization id are
 * masked until you ask; a masked view holds none of the secret text.
 */
import { describe, expect, it } from 'vitest';
import {
  accountView,
  emailShown,
  maskEmail,
  maskId,
  PROGRAM_LABEL,
  signedInWith,
  titleCase,
} from '../src/moss/ai/account.ts';
import type { AuthInfo, ProfileInfo, ProviderInfo } from '../src/moss/ai/model.ts';

const ACCOUNT = '3f2a9c1e-77b4-4d0a-9b1c-5a6f1e9d9f3a';
const ORG = 'c0ffee00-1111-4222-8333-44445555aaaa';

const auth = (over: Partial<AuthInfo> = {}): AuthInfo => ({
  signedIn: true,
  method: 'subscription',
  plan: 'max',
  account: 's•••@example.com',
  email: 'sam@example.com',
  accountId: ACCOUNT,
  orgId: ORG,
  org: 'Example Org',
  ...over,
});

const profile = (a: AuthInfo, over: Partial<ProfileInfo> = {}): ProfileInfo => ({
  id: 'default',
  name: 'Personal',
  createdAt: '',
  hasKey: false,
  auth: a,
  problem: null,
  budget: { dailyUsd: null, dailyTokens: null },
  ...over,
});

const provider = (
  id: ProviderInfo['id'],
  profiles: ProfileInfo[],
  over: Partial<ProviderInfo> = {},
): ProviderInfo => ({
  id,
  name: id,
  installed: true,
  version: '2.1.292',
  install: null,
  models: [],
  problem: null,
  consentScope: id,
  canFork: id === 'claude',
  profiles,
  ...over,
});

describe('masking', () => {
  it('shows the first letter and the domain of an email', () => {
    expect(maskEmail('sam@example.com')).toBe('s•••@example.com');
    expect(maskEmail('@example.com')).toBe('•••');
    expect(maskEmail('nope')).toBe('•••');
  });

  it('shows an id as dots and its last four characters', () => {
    expect(maskId(ACCOUNT)).toBe('••••••••-9f3a');
    expect(maskId('abc')).toBe('••••••••-abc');
  });

  it('shows the real email only after Show, and falls back to its own mask', () => {
    expect(emailShown(auth(), false)).toBe('s•••@example.com');
    expect(emailShown(auth(), true)).toBe('sam@example.com');
    expect(emailShown(auth({ account: null }), false)).toBe('s•••@example.com');
    expect(emailShown(auth({ email: null, account: null }), true)).toBeNull();
  });

  it('holds no secret text while the rows are masked', () => {
    const view = accountView(provider('claude', [profile(auth())]), profile(auth()), {
      email: false,
    });
    const all = JSON.stringify(view);
    expect(all).not.toContain('sam@example.com');
    expect(all).not.toContain(ACCOUNT);
    expect(all).not.toContain(ORG);
  });
});

describe('the account of Claude', () => {
  const p = profile(auth());
  const view = accountView(provider('claude', [p]), p, { email: false });

  it('lists what the board lists, in its order', () => {
    expect(view.state).toBe('signed-in');
    expect(view.pill).toBe('Signed in');
    expect(view.rows.map((r) => [r.label, r.value])).toEqual([
      ['Signed in with', 'Claude Max account'],
      ['Email', 's•••@example.com'],
      ['Organization', 'Example Org'],
      ['Plan', 'Max'],
      ['Account ID', '••••••••-9f3a'],
      ['Org ID', '••••••••-aaaa'],
      ['Claude Code', '2.1.292 · on this Mac'],
    ]);
  });

  it('gives Show to the email and Copy to the ids', () => {
    const by = Object.fromEntries(view.rows.map((r) => [r.id, r]));
    expect(by.email?.reveal).toBe(true);
    expect(by.account).toMatchObject({ copy: 'accountId', mono: true, reveal: false });
    expect(by.orgid).toMatchObject({ copy: 'orgId', mono: true });
    expect(by.plan?.reveal).toBe(false);
  });

  it('shows the email after Show', () => {
    const shown = accountView(provider('claude', [p]), p, { email: true });
    expect(shown.rows.find((r) => r.id === 'email')?.value).toBe('sam@example.com');
    // The ids stay masked: only Copy gives them.
    expect(shown.rows.find((r) => r.id === 'account')?.value).toBe('••••••••-9f3a');
  });

  it('says API key when the profile signed in with a key, with no email and no plan', () => {
    const k = profile(
      auth({
        method: 'apiKey',
        plan: null,
        email: null,
        account: null,
        accountId: null,
        orgId: null,
        org: null,
      }),
    );
    const v = accountView(provider('claude', [k]), k, { email: false });
    expect(v.rows.map((r) => r.label)).toEqual(['Signed in with', 'Claude Code']);
    expect(v.rows[0]?.value).toBe('API key');
  });
});

describe('the account of ChatGPT and Antigravity', () => {
  it('names the account and the plan of ChatGPT', () => {
    const p = profile(auth({ plan: 'go', accountId: 'acct_000000009999', orgId: null, org: null }));
    const v = accountView(provider('chatgpt', [p], { version: '0.5.1' }), p, { email: false });
    expect(v.rows.map((r) => [r.label, r.value])).toEqual([
      ['Signed in with', 'ChatGPT account'],
      ['Email', 's•••@example.com'],
      ['Plan', 'Go'],
      ['Account ID', '••••••••-9999'],
      ['Codex', '0.5.1 · on this Mac'],
    ]);
  });

  it('shows the Google account of Antigravity as its email', () => {
    const p = profile(auth({ plan: null, accountId: null, orgId: null, org: null }));
    const v = accountView(provider('antigravity', [p], { version: '1.0.0' }), p, { email: false });
    expect(v.rows.map((r) => [r.label, r.value])).toEqual([
      ['Google account', 's•••@example.com'],
      ['Antigravity CLI', '1.0.0 · on this Mac'],
    ]);
    expect(v.rows[0]?.reveal).toBe(true);
  });

  it('names how each assistant signed in', () => {
    expect(signedInWith('claude', auth({ plan: null }))).toBe('Claude account');
    expect(signedInWith('chatgpt', auth())).toBe('ChatGPT account');
    expect(signedInWith('antigravity', auth())).toBe('Google account');
    expect(signedInWith('chatgpt', auth({ method: 'apiKey' }))).toBe('API key');
    expect(PROGRAM_LABEL.chatgpt).toBe('Codex');
    expect(titleCase('plus')).toBe('Plus');
  });
});

describe('an assistant that cannot run', () => {
  it('says Not installed, with the problem of the kernel', () => {
    const v = accountView(
      provider('claude', [], {
        installed: false,
        version: null,
        problem: 'Claude Code is not installed.',
      }),
      undefined,
      { email: false },
    );
    expect(v).toEqual({
      state: 'missing',
      pill: 'Not installed',
      rows: [],
      problem: 'Claude Code is not installed.',
    });
  });

  it('says Signed out, and offers no secret', () => {
    const p = profile(
      auth({
        signedIn: false,
        method: null,
        plan: null,
        account: null,
        email: null,
        accountId: null,
        orgId: null,
        org: null,
      }),
      {
        problem: 'Sign in to Claude Code first.',
      },
    );
    const v = accountView(provider('claude', [p]), p, { email: true });
    expect(v.state).toBe('signed-out');
    expect(v.pill).toBe('Signed out');
    expect(v.rows).toEqual([]);
    expect(v.problem).toBe('Sign in to Claude Code first.');
  });
});

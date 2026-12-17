/**
 * Signing in inside Moss: the state machine of the card, the link that the program prints, and
 * the words of the card. One task is one card.
 */
import { describe, expect, it } from 'vitest';
import {
  CLOSE_AFTER_MS,
  isActive,
  linkOf,
  reduceSignin,
  type Signin,
  type SigninEvent,
  signinKey,
  signinWords,
  startSignin,
} from '../src/moss/ai/signin.ts';

const run = (s: Signin, ...events: SigninEvent[]): Signin => events.reduce(reduceSignin, s);
const login = () => startSignin('login', 'claude', 'default', 'r_1');

describe('the card of a sign-in', () => {
  it('starts, then waits for the browser when its terminal opens', () => {
    const s = login();
    expect(s.phase).toBe('starting');
    expect(isActive(s)).toBe(true);
    const w = run(s, { type: 'opened', terminalId: 't_1', link: 'https://claude.ai/login' });
    expect(w).toMatchObject({
      phase: 'waiting',
      terminalId: 't_1',
      link: 'https://claude.ai/login',
    });
    expect(isActive(w)).toBe(true);
  });

  it('says Signed in with exit code 0 and then stays done', () => {
    const done = run(
      login(),
      { type: 'opened', terminalId: 't_1', link: null },
      { type: 'exit', code: 0 },
    );
    expect(done.phase).toBe('signed');
    expect(done.exitCode).toBe(0);
    expect(isActive(done)).toBe(false);
    // Nothing after it changes it: not a second exit, not a closed terminal, not a late link.
    expect(
      run(
        done,
        { type: 'exit', code: 1 },
        { type: 'closed' },
        { type: 'link', link: 'https://x.io' },
      ),
    ).toBe(done);
    expect(CLOSE_AFTER_MS).toBeGreaterThan(0);
  });

  it('fails with the exit code, or when the program stops without one', () => {
    const open = run(login(), { type: 'opened', terminalId: 't_1', link: null });
    expect(run(open, { type: 'exit', code: 1 })).toMatchObject({
      phase: 'failed',
      exitCode: 1,
      message: 'The sign-in stopped with exit code 1.',
    });
    expect(run(open, { type: 'exit', code: null }).message).toBe(
      'The sign-in stopped before it finished.',
    );
    expect(run(open, { type: 'closed' })).toMatchObject({ phase: 'failed' });
  });

  it('fails when the terminal cannot open, and a failed card can be tried again', () => {
    const failed = run(login(), { type: 'error', message: 'Claude Code is not installed.' });
    expect(failed).toMatchObject({ phase: 'failed', message: 'Claude Code is not installed.' });
    expect(isActive(failed)).toBe(false);
  });

  it('keeps the first terminal: a second "opened" changes nothing', () => {
    const w = run(login(), { type: 'opened', terminalId: 't_1', link: null });
    expect(run(w, { type: 'opened', terminalId: 't_2', link: null })).toBe(w);
  });

  it('ignores an exit before the terminal opened', () => {
    const s = login();
    expect(run(s, { type: 'exit', code: 0 })).toBe(s);
  });

  it('keeps the newest link that the program prints', () => {
    const w = run(
      login(),
      { type: 'opened', terminalId: 't_1', link: null },
      { type: 'link', link: 'https://claude.ai/a' },
    );
    expect(w.link).toBe('https://claude.ai/a');
  });

  it('is one card for each task: a sign-in for each profile, one install for each program', () => {
    expect(signinKey('login', 'claude', 'default')).toBe('login:claude:default');
    expect(signinKey('login', 'claude', 'pf_work')).toBe('login:claude:pf_work');
    expect(signinKey('install', 'chatgpt', 'pf_work')).toBe('install:chatgpt:default');
    expect(startSignin('install', 'chatgpt', 'pf_work', 'r_1').profileId).toBe('default');
  });

  it('words each state', () => {
    const w = run(login(), { type: 'opened', terminalId: 't_1', link: null });
    expect(signinWords(login(), 'Claude', 'Claude Code')).toEqual({
      title: 'Sign in to Claude',
      chip: 'Starting…',
      tone: 'wait',
    });
    expect(signinWords(w, 'Claude', 'Claude Code').chip).toBe('Waiting for your browser');
    expect(signinWords(run(w, { type: 'exit', code: 0 }), 'Claude', 'Claude Code')).toMatchObject({
      chip: 'Signed in',
      tone: 'ok',
    });
    expect(signinWords(run(w, { type: 'exit', code: 2 }), 'Claude', 'Claude Code')).toMatchObject({
      chip: 'Did not finish',
      tone: 'bad',
    });
    const install = run(startSignin('install', 'claude', 'default', 'r_1'), {
      type: 'opened',
      terminalId: 't_2',
      link: null,
    });
    expect(signinWords(install, 'Claude', 'Claude Code')).toEqual({
      title: 'Install Claude Code',
      chip: 'Installing…',
      tone: 'wait',
    });
    expect(signinWords(run(install, { type: 'exit', code: 0 }), 'Claude', 'Claude Code').chip).toBe(
      'Installed',
    );
  });
});

describe('the link in the output of the program', () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);

  it('finds a plain address', () => {
    const out =
      'Opening your browser to sign in to Claude.\r\nIf it did not open, use this link:\r\nhttps://claude.ai/oauth/authorize?code=true&client_id=abc\r\nPaste the code here: ';
    expect(linkOf(out)).toBe('https://claude.ai/oauth/authorize?code=true&client_id=abc');
  });

  it('reads through colors and cursor moves', () => {
    const out = `${ESC}[2mIf it did not open:${ESC}[0m ${ESC}[36mhttps://auth.openai.com/oauth?x=1${ESC}[0m${ESC}[K`;
    expect(linkOf(out)).toBe('https://auth.openai.com/oauth?x=1');
  });

  it('reads a link with a hyperlink mark, and prefers it', () => {
    const out = `${ESC}]8;;https://accounts.google.com/o/oauth2/v2/auth?x=1${BEL}Sign in${ESC}]8;;${BEL}`;
    expect(linkOf(out)).toBe('https://accounts.google.com/o/oauth2/v2/auth?x=1');
  });

  it('prefers an address that is not on this Mac, and drops the dot at the end of a sentence', () => {
    expect(
      linkOf('Listening on http://localhost:8123/callback\nOpen https://claude.ai/login.'),
    ).toBe('https://claude.ai/login');
    expect(linkOf('Listening on http://localhost:8123/callback')).toBe(
      'http://localhost:8123/callback',
    );
  });

  it('finds none in text with no address, and never reads a script address', () => {
    expect(linkOf('Waiting…')).toBeNull();
    expect(linkOf('javascript:alert(1) ftp://x.io/file')).toBeNull();
  });
});

/**
 * Signing in, and installing a program, inside Moss.
 *
 * The kernel opens a terminal for the task (`assist.auth.login`, `assist.install`): one task is
 * one terminal, so the card of a task shows that terminal and never opens a second one. The card
 * waits for the program to end. With exit code 0 it says "Signed in" (or "Installed") and closes
 * by itself.
 *
 * This file is the state machine of the card, and the link of the sign-in, read from the output
 * of the terminal. The store runs it; the card draws it.
 */
import type { ProviderId } from './model.ts';

export type TaskKind = 'login' | 'install';
export type Phase = 'starting' | 'waiting' | 'signed' | 'failed';

export interface Signin {
  kind: TaskKind;
  provider: ProviderId;
  /** The profile of a sign-in. An install belongs to the program, so it has "default". */
  profileId: string;
  repoId: string;
  phase: Phase;
  terminalId: string | null;
  exitCode: number | null;
  /** Said when the task did not finish. */
  message: string | null;
  /** The address of the sign-in, read from the output of the program. */
  link: string | null;
}

export type SigninEvent =
  | { type: 'opened'; terminalId: string; link: string | null }
  | { type: 'link'; link: string }
  | { type: 'exit'; code: number | null }
  /** The terminal was closed by someone, with no exit code. */
  | { type: 'closed' }
  | { type: 'error'; message: string };

/** One task at a time for each assistant, profile and kind. */
export const signinKey = (kind: TaskKind, provider: ProviderId, profileId: string): string =>
  `${kind}:${provider}:${kind === 'install' ? 'default' : profileId}`;

export function startSignin(
  kind: TaskKind,
  provider: ProviderId,
  profileId: string,
  repoId: string,
): Signin {
  return {
    kind,
    provider,
    profileId: kind === 'install' ? 'default' : profileId,
    repoId,
    phase: 'starting',
    terminalId: null,
    exitCode: null,
    message: null,
    link: null,
  };
}

const what = (kind: TaskKind) => (kind === 'install' ? 'The install' : 'The sign-in');

/** The next state of the card. An event that does not fit the phase changes nothing. */
export function reduceSignin(s: Signin, e: SigninEvent): Signin {
  switch (e.type) {
    case 'opened':
      return s.phase === 'starting'
        ? { ...s, phase: 'waiting', terminalId: e.terminalId, link: e.link ?? s.link }
        : s;
    case 'link':
      return s.phase === 'waiting' || s.phase === 'starting' ? { ...s, link: e.link } : s;
    case 'exit':
      if (s.phase !== 'waiting') return s;
      return e.code === 0
        ? { ...s, phase: 'signed', exitCode: 0 }
        : {
            ...s,
            phase: 'failed',
            exitCode: e.code,
            message:
              e.code === null
                ? `${what(s.kind)} stopped before it finished.`
                : `${what(s.kind)} stopped with exit code ${e.code}.`,
          };
    case 'closed':
      return s.phase === 'waiting'
        ? {
            ...s,
            phase: 'failed',
            message: `The terminal of ${what(s.kind).toLowerCase()} was closed.`,
          }
        : s;
    case 'error':
      return s.phase === 'signed' ? s : { ...s, phase: 'failed', message: e.message };
  }
}

/** True while the card holds a terminal that runs: a second click brings this card back. */
export const isActive = (s: Signin | undefined): s is Signin =>
  s !== undefined && (s.phase === 'starting' || s.phase === 'waiting');

export interface SigninWords {
  title: string;
  /** The state, in the chip of the header. */
  chip: string;
  tone: 'wait' | 'ok' | 'bad';
}

/** The words of the card. `program` is "Claude Code", `name` is "Claude". */
export function signinWords(s: Signin, name: string, program: string): SigninWords {
  const title = s.kind === 'install' ? `Install ${program}` : `Sign in to ${name}`;
  switch (s.phase) {
    case 'starting':
      return { title, chip: 'Starting…', tone: 'wait' };
    case 'waiting':
      return {
        title,
        chip: s.kind === 'install' ? 'Installing…' : 'Waiting for your browser',
        tone: 'wait',
      };
    case 'signed':
      return { title, chip: s.kind === 'install' ? 'Installed' : 'Signed in', tone: 'ok' };
    case 'failed':
      return { title, chip: 'Did not finish', tone: 'bad' };
  }
}

/** How long a card that succeeded stays before it closes by itself. */
export const CLOSE_AFTER_MS = 1600;

// ---- the link in the output of the program --------------------------------------------------------

// The terminal writes its colors and links with ESC (27) and BEL (7).
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const END = `(?:${BEL}|${ESC}\\\\)`;
const OSC8 = new RegExp(`${ESC}\\]8;[^;${BEL}${ESC}]*;([^${BEL}${ESC}]+)${END}`, 'g');
const ESCAPES = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*${END}|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[()][A-Za-z0-9]|${ESC}[=>]`,
  'g',
);
const URL_RE = new RegExp(`https?://[^\\s<>"'\`${ESC}${BEL}]+`, 'g');

const trimUrl = (u: string) => u.replace(/[.,;:!?)\]}]+$/, '');

const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u);

/**
 * The address of the sign-in in the output of a program: the first web address that is not on this
 * Mac (a link of the program with a hyperlink mark counts first), else the first one. null: none yet.
 */
export function linkOf(output: string): string | null {
  const marked = [...output.matchAll(OSC8)].map((m) => trimUrl(m[1] ?? ''));
  const plain = (output.replace(OSC8, '').replace(ESCAPES, '').match(URL_RE) ?? []).map(trimUrl);
  const all = [...marked, ...plain].filter((u) => /^https?:\/\/[^/]+/i.test(u));
  return all.find((u) => !isLocal(u)) ?? all[0] ?? null;
}

/** The card reads the first part of the output: the link is in its first lines. */
export const OUTPUT_KEPT = 16_000;

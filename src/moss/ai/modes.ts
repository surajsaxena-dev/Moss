/**
 * The four modes of a session, from careful to on its own: Plan, Ask, Keep and Auto.
 *
 * Moss decides in every mode, never the assistant: the kernel checks each change and each
 * command. A mode only sets how much waits for you. Keep needs the consent "write" of the repo;
 * Auto needs "write" and "shell". Moss asks once, when you switch to one of them.
 */

export const MODES = ['plan', 'ask', 'keep', 'auto'] as const;
export type Mode = (typeof MODES)[number];

/** The mode that each new session, and a copy of a session, starts in. */
export const START_MODE: Mode = 'ask';

export function isMode(value: unknown): value is Mode {
  return (MODES as readonly unknown[]).includes(value);
}

export const modeIndex = (mode: Mode): number => MODES.indexOf(mode);

export interface ModeInfo {
  label: string;
  /** The path of its icon, in a 24 px box. */
  icon: string;
  /** One line, under the track of the chooser. */
  short: string;
  /** The words of the board "The four modes". */
  long: string;
  note: string;
}

export const MODE_INFO: Record<Mode, ModeInfo> = {
  plan: {
    label: 'Plan',
    icon: 'M9 4L4 6v14l5-2 6 2 5-2V4l-5 2-6-2zM9 4v14M15 6v14',
    short: 'Reads the code and writes a plan. Nothing changes and nothing runs until you start it.',
    long: 'Reads the code and writes a plan. It changes nothing and runs nothing.',
    note: 'Then Start this plan, in Ask or in Keep.',
  },
  ask: {
    label: 'Ask',
    icon: 'M5 5h14v10h-8l-4 4v-4H5z',
    short: 'Each change is a card that you keep or skip. Each command asks you first.',
    long: 'Each change comes as a card that you keep or skip. Each command asks you first.',
    note: 'Each new session starts here.',
  },
  keep: {
    label: 'Keep',
    icon: 'M5 19C5 11 11 5 19 5c0 8-6 14-14 14zM9 13l2 2 4-4',
    short: 'Changes are written as they come; undo any of them in Changes. Commands still ask.',
    long: 'Changes are written as they come, and you undo any of them in Changes. Commands still ask.',
    note: 'Needs Allow changes for the repo. Moss asks once.',
  },
  auto: {
    label: 'Auto',
    icon: 'M3 9c3-3 6 3 9 0s6 3 9 0M3 15c3-3 6 3 9 0s6 3 9 0',
    short: 'Changes are written, and read-only commands run on their own. Anything else asks.',
    long: 'Changes are written, and the commands on the read-only list of Moss run on their own: git status, git diff, ls, grep. Anything else asks.',
    note: 'Needs Allow changes and Allow terminals. Each step goes to the audit log.',
  },
};

/** The consents of a repo that a mode needs. */
export type Scope = 'write' | 'shell';

export const MODE_NEEDS: Record<Mode, readonly Scope[]> = {
  plan: [],
  ask: [],
  keep: ['write'],
  auto: ['write', 'shell'],
};

/** What the repo gives now (the store of `kernel/access.ts`), or undefined while it is not read. */
export interface Given {
  write?: boolean;
  shell?: boolean;
}

/** The consents that a switch to this mode still needs, in the order that Moss asks for them. */
export function missingScopes(mode: Mode, given: Given | undefined): Scope[] {
  return MODE_NEEDS[mode].filter((scope) => given?.[scope] !== true);
}

/** The first line of the question of Moss, for a consent that a mode needs. */
export function modeWhy(mode: Mode, scope: Scope): string {
  if (scope === 'write')
    return `${MODE_INFO[mode].label} writes the changes of the assistant as they come.`;
  return `${MODE_INFO[mode].label} runs read-only commands on its own, such as git status and grep.`;
}

/** The title over the track: "MODE · HOW MUCH CLAUDE DOES ON ITS OWN". */
export const modeHeading = (name: string): string =>
  `MODE · HOW MUCH ${name.toUpperCase()} DOES ON ITS OWN`;

/** The note under the chooser when a consent was not given, so the mode did not change. */
export function modeRefused(mode: Mode, scope: Scope): string {
  return scope === 'write'
    ? `${MODE_INFO[mode].label} needs Allow changes for this repo. The mode stays.`
    : `${MODE_INFO[mode].label} needs Allow terminals for this repo. The mode stays.`;
}

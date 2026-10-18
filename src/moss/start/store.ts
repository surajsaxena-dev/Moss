/**
 * The state of the start screen (start/Start.tsx): whether it shows, its
 * mode (the three ways in, or the form of one), the lit project, the forms,
 * what the line says about the action now, and a clone in progress.
 */
import { create } from 'zustand';
import type { Answer, StartAction } from './model.ts';
import type { StartId } from './starts.ts';

/** The first view (the three ways in and the recent projects), or the form of a way in. */
export type StartMode = 'first' | 'clone' | 'new';

/** What the start screen says about the action now. */
export type Say =
  /** Before an action: "Rumi asks you first." */
  | { kind: 'rest' }
  /** The dialog of Rumi is open: "Waiting for your answer in the Rumi dialog". */
  | { kind: 'waiting'; action: StartAction }
  /** Rumi said yes and works (a clone runs). */
  | { kind: 'working'; action: StartAction }
  /** The answer after the action: no, an older Rumi, a stop, an error. */
  | { kind: 'answer'; action: StartAction; answer: Answer };

/** A clone that runs now (or that just ended), with the lines of git. */
export interface CloneRun {
  progressId: string;
  url: string;
  parent: string;
  name: string;
  /** Rumi said yes: the first step of git came. */
  said: boolean;
  phase: string;
  /** The percent of the phase now, or null when git gives none. */
  percent: number | null;
  /** The counts of the phase now, for example [822, 1284]. */
  counts: [number, number] | null;
  lines: string[];
  stopping: boolean;
  done: boolean;
}

export interface StartState {
  /** The start screen shows. Null at the start of Moss, before Moss knows its launch context. */
  open: boolean | null;
  /** A project is open behind the start screen: Esc goes back to it. */
  behind: boolean;
  mode: StartMode;
  /** The lit project of the list (its place in the order), and its id. */
  lit: number;
  litId: string | null;
  /** The form of a clone: the address, the name (from the address until you change it) and its folder. */
  url: string;
  name: string;
  named: boolean;
  /** The folder for a new project or a clone; null: the folder of the most recent project. */
  parent: string | null;
  /** The form of a new project: its name and its start. */
  newName: string;
  /** The next line of the ledger (style Ledger): what you write there before it takes a shape. */
  line: string;
  startId: StartId;
  say: Say;
  clone: CloneRun | null;
  /** The project whose removal waits for the dialog of Rumi, and what its note says. */
  removing: { repoId: string; words: string | null } | null;
  /** The projects removed on this page: their rows fold away. */
  gone: string[];
  /** One more each time a project opens from the start screen: its room fades in. */
  arrive: number;
}

export const REST: Say = { kind: 'rest' };

export const useStart = create<StartState>(() => ({
  open: null,
  behind: false,
  mode: 'first',
  lit: 0,
  litId: null,
  url: '',
  name: '',
  named: false,
  parent: null,
  newName: '',
  line: '',
  startId: 'web',
  say: REST,
  clone: null,
  removing: null,
  gone: [],
  arrive: 0,
}));

/** True while a dialog of Rumi is open or Rumi works: one action at a time. */
export function busy(s: StartState = useStart.getState()): boolean {
  return (
    s.say.kind === 'waiting' || s.say.kind === 'working' || (s.clone !== null && !s.clone.done)
  );
}

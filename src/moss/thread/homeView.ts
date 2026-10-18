/**
 * What Moss Home gives each of its layouts (thread/homeLayouts.tsx): the
 * facts of the repo in words, the rows in groups, and the lit IDE. A layout
 * only arranges them; it reads nothing itself.
 */
import type { IdeId } from '../ides.ts';
import type { ThreadMode } from '../themes.ts';
import type { Lang, Row, RowGroup, Shape, Weeks } from './homeModel.ts';

/** The state of the facts: read, still reading, or a repo with nothing to show. */
export type HomeState = 'ready' | 'reading' | 'missing' | 'empty';

/** The facts of the repo, in words. A fact that Moss does not know is null: it shows nothing. */
export interface HomeFacts {
  /** The main language in large type ("Python", with "54%" when the repo has parts) and the others. */
  language: { big: string; pct: string | null; sub: string } | null;
  langs: readonly Lang[];
  files: number | null;
  /** The folders at the root that Rumi does not read. */
  notRead: number;
  bytes: number | null;
  /** "weights.h5 is 15 MB", "No large files". */
  largest: string | null;
  /** The commits of the branch in the last weeks. */
  commits: {
    /** "23", or "1000+" when there are more than Moss counted. */
    total: string;
    weeks: Weeks;
    /** "The last one 2 days ago". */
    last: string | null;
  } | null;
  branch: string | null;
}

export interface HomeData {
  state: HomeState;
  repoName: string;
  /** The IDE for the whole project, or null while Moss reads the names of the files. */
  best: IdeId | null;
  shape: Shape | null;
  groups: readonly RowGroup[];
  /** The folders at the root that Rumi does not read (node_modules, .venv…). */
  skipped: readonly string[];
  /** The reason for the IDE, in one line. */
  reason: string;
  /** "Why one IDE" or "Why parts". */
  why: { title: string; text: string } | null;
  /** The honest note of each IDE that is not the best fit: "No Java here". */
  notes: Readonly<Record<string, string>>;
  facts: HomeFacts;
  /** The labels of the weeks, the oldest first: "Jul 27" … "This week". */
  weekLabels: readonly string[];
  /** The calm line while Moss reads, or when the repo has nothing to show. */
  calm: string;
}

export interface HomeViewProps {
  data: HomeData;
  mode: ThreadMode;
  /** The lit IDE: the card under the pointer or the focus, or the best fit at rest. */
  lit: IdeId | null;
  /** True while the pointer or the focus is on the lit card: its rows get numbers and a thread. */
  picking: boolean;
  /** The pointer or the focus is on a card (its IDE), or left it (null). */
  onPoint: (id: IdeId | null) => void;
  /** Open a row in an IDE. */
  onOpenRow: (row: Row, ide: IdeId) => void;
}

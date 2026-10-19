/**
 * The pure parts of the conflicts view. A person chooses "mine", "theirs" or
 * "both" for each block. Git names the two sides "ours" and "theirs", and in
 * a rebase it swaps what they mean: the commit that you are moving is
 * "theirs". The view hides that: "mine" is always your own work.
 */
import type { Choice, ConflictBlock, ConflictFile } from './actions.ts';
import type { GitStatusFull } from './model.ts';

export type Pick = 'mine' | 'theirs' | 'both';
export type Operation = NonNullable<GitStatusFull['operation']>;

/** In a rebase, git calls the commit that you move "theirs". */
const swapped = (operation: Operation) => operation === 'rebase';

/** The choice for the kernel. */
export function toChoice(pick: Pick, operation: Operation): Choice {
  if (pick === 'both') return swapped(operation) ? 'both-theirs-first' : 'both';
  if (pick === 'mine') return swapped(operation) ? 'theirs' : 'ours';
  return swapped(operation) ? 'ours' : 'theirs';
}

/** The whole version of a file that has no blocks, in the words of git. */
export function toWhole(pick: 'mine' | 'theirs', operation: Operation): 'ours' | 'theirs' {
  return (pick === 'mine') !== swapped(operation) ? 'ours' : 'theirs';
}

/** The side of git that a person's word stands for. */
export function gitSide(who: 'mine' | 'theirs', operation: Operation): 'ours' | 'theirs' {
  return toWhole(who, operation);
}

export interface Side {
  label: string;
  text: string;
}

/** The two sides of a block in the words of the view. */
export function sidesOf(block: ConflictBlock, operation: Operation): { mine: Side; theirs: Side } {
  const ours = { label: block.oursLabel, text: block.ours };
  const theirs = { label: block.theirsLabel, text: block.theirs };
  return swapped(operation) ? { mine: theirs, theirs: ours } : { mine: ours, theirs };
}

const linesOf = (text: string): string[] => (text === '' ? [] : text.split('\n'));

export interface NumberedLine {
  n: number;
  text: string;
}

/** The lines of a side with the number that each one has in the file with the markers. */
export function sideLines(block: ConflictBlock, side: 'ours' | 'theirs'): NumberedLine[] {
  const ours = linesOf(block.ours);
  const base = block.base === null ? null : linesOf(block.base);
  const oursStart = block.line + 1;
  const theirsStart = oursStart + ours.length + 1 + (base ? base.length + 1 : 0);
  const start = side === 'ours' ? oursStart : theirsStart;
  return linesOf(side === 'ours' ? block.ours : block.theirs).map((text, i) => ({
    n: start + i,
    text,
  }));
}

/** The lines of the result of a pick, numbered from 1. */
export function resultLines(
  block: ConflictBlock,
  pick: Pick,
  operation: Operation,
): NumberedLine[] {
  const { mine, theirs } = sidesOf(block, operation);
  const texts =
    pick === 'mine' ? [mine.text] : pick === 'theirs' ? [theirs.text] : [mine.text, theirs.text];
  return texts.flatMap(linesOf).map((text, i) => ({ n: i + 1, text }));
}

/** What a pick does, in words (for a solved block). */
export function pickWords(pick: Pick): string {
  return pick === 'mine'
    ? 'You kept your version.'
    : pick === 'theirs'
      ? 'You kept their version.'
      : 'You kept both versions.';
}

export interface Choices {
  /** The pick for each block of a file, by path. A missing pick is null. */
  blocks: Record<string, Array<Pick | null>>;
  /** The whole version for a file that has no blocks (not text, or deleted by one side). */
  whole: Record<string, 'mine' | 'theirs' | undefined>;
}

export const NO_CHOICES: Choices = { blocks: {}, whole: {} };

export interface FileProgress {
  path: string;
  total: number;
  solved: number;
  done: boolean;
}

/** How far each file is. A file with no blocks is done when you chose a whole version. */
export function progressOf(files: readonly ConflictFile[], choices: Choices): FileProgress[] {
  return files.map((f) => {
    if (f.blocks.length === 0) {
      const done = choices.whole[f.path] !== undefined;
      return { path: f.path, total: 1, solved: done ? 1 : 0, done };
    }
    const picks = choices.blocks[f.path] ?? [];
    const solved = f.blocks.filter((_, i) => picks[i] != null).length;
    return { path: f.path, total: f.blocks.length, solved, done: solved === f.blocks.length };
  });
}

export function totals(progress: readonly FileProgress[]): {
  total: number;
  solved: number;
  files: number;
  filesDone: number;
} {
  return {
    total: progress.reduce((n, p) => n + p.total, 0),
    solved: progress.reduce((n, p) => n + p.solved, 0),
    files: progress.length,
    filesDone: progress.filter((p) => p.done).length,
  };
}

/** The title and the sub line of the banner. */
export function bannerWords(
  operation: Operation,
  left: number,
  filesLeft: number,
): { title: string; sub: string } {
  const what =
    operation === 'merge'
      ? 'The merge'
      : operation === 'rebase'
        ? 'The move'
        : operation === 'cherry-pick'
          ? 'The copy'
          : 'The undo';
  if (left === 0)
    return {
      title: `${what} is ready.`,
      sub: 'You solved every block. Press Finish to save it.',
    };
  return {
    title: `${what} stopped.`,
    sub: `${filesLeft} ${filesLeft === 1 ? 'file needs' : 'files need'} your choice. ${left} ${left === 1 ? 'block is' : 'blocks are'} left.`,
  };
}

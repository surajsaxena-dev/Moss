/**
 * What the assistant does, as an activity of the orb (src/ui/fx): reading files, thinking, writing a
 * change, or running a command. The orb of a reply follows it.
 */
import type { Activity } from '../../ui/fx/index.ts';
import type { Step, Turn } from './model.ts';

const READS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead']);
const WRITES = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'suggest_change']);

/** The activity of a tool by its name (the prefix "mcp__server__" is not part of it). */
export function stepActivity(tool: string): Activity {
  const name = tool.replace(/^mcp__\w+__/, '');
  if (READS.has(name)) return 'reading';
  if (WRITES.has(name)) return 'writing';
  return 'running';
}

/**
 * The activity of a turn right now: a step that runs gives its own; else words that stream are
 * writing; else the assistant thinks. A turn that is done, or waits for you, has none (the orb rests).
 */
export function turnActivity(
  turn: Pick<Turn, 'state' | 'text' | 'waiting'> & {
    steps: readonly Pick<Step, 'tool' | 'state'>[];
  },
): Activity | null {
  if (turn.state !== 'running' || turn.waiting) return null;
  const step = turn.steps.find((s) => s.state === 'running');
  if (step) return stepActivity(step.tool);
  return turn.text ? 'writing' : 'thinking';
}

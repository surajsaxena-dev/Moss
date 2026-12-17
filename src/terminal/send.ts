/**
 * The keys and the size of a terminal reach Enigma in the order of the page, one terminal at a
 * time (engine/turns.ts). Enigma runs the calls of a page side by side: without the order, keys
 * typed fast or a long paste in parts could arrive mixed, and an older size could come last.
 */
import { kernel, Turns } from '@engine';

const turns = new Turns();

export function termCall(
  name: 'term.input' | 'term.resize',
  repoId: string,
  id: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  return turns.run(`${repoId}\u0000${id}`, () => kernel.call(name, { ...args, repoId, id }));
}

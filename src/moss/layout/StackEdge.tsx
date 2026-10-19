/**
 * The border between the two panes that stand on each other in the column
 * of Atman (variables above, console below). It sits in a place between
 * them: the pane above it is the one that it sizes.
 */
import type { IdeId } from '../ides.ts';
import { Edge, EdgeSlot } from './Edge.tsx';

export function StackEdge({ ide, flush = false }: { ide: IdeId; flush?: boolean }) {
  return (
    <EdgeSlot axis="y">
      <Edge
        ide={ide}
        pane="stack"
        at="end"
        className={flush ? 'is-straddle' : ''}
        measure={(edge) => edge.parentElement?.previousElementSibling as HTMLElement | null}
        partner={(edge) => edge.parentElement?.nextElementSibling as HTMLElement | null}
      />
    </EdgeSlot>
  );
}

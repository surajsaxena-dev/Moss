/**
 * What a drag that makes a pane too small does: it closes the pane in the
 * way that the keys and the buttons of the IDE close it. The note that
 * tells about it has "Open", which does the opposite.
 */
import type { IdeId } from '../ides.ts';
import { useCode } from '../store.ts';
import { setToolsPanel } from '../thread/workbench.ts';

/** The side view. */
export const sideFold = {
  name: 'The side view',
  onFold: () => useCode.setState({ sidebar: false }),
  onUnfold: () => useCode.setState({ sidebar: true }),
};

/** The panel at the foot: Terminal, Problems and Output. */
export const panelFold = {
  name: 'The panel',
  onFold: () => useCode.setState({ panel: false }),
  onUnfold: () => useCode.setState({ panel: true }),
};

/** The panel on the right of Threadwork: Reach and Blueprint. */
export function toolsFold(ide: IdeId) {
  return {
    name: 'The tools',
    onFold: () => setToolsPanel(ide, false),
    onUnfold: () => setToolsPanel(ide, true),
  };
}

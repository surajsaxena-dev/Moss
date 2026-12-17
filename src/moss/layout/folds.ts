/**
 * What a drag that makes a pane too small does: it closes the pane in the
 * way that the keys and the buttons of the IDE close it. The note that
 * tells about it has "Open", which does the opposite.
 */
import { useCode } from '../store.ts';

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

/** The panel at the foot of Soul and Gusto: one click shows a view of it, the same click hides it. */
import { type PanelTab, useCode } from '../store.ts';

/** Show a view of the panel, or hide the panel when that view shows already. */
export function togglePanelTab(tab: PanelTab): void {
  useCode.setState((s) =>
    s.panel && s.panelTab === tab ? { panel: false } : { panel: true, panelTab: tab },
  );
}

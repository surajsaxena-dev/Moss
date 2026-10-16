/**
 * The state of the workbench of Threadwork that the store of the IDEs does
 * not keep: whether the panel on the right (Reach and Blueprint) shows, for
 * each IDE. The choice stays in this browser. The other parts of the layout
 * follow the store of the IDEs (store.ts): the side view, the panel and its
 * view, the split.
 */
import { create } from 'zustand';
import { type PanelTab, useCode } from '../store.ts';

const KEY_TOOLS = 'rumi.moss.thread.tools';

function readHidden(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(KEY_TOOLS);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === 'object' ? (v as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

/** The IDEs whose panel of Reach and Blueprint is hidden. */
export const useToolsPanel = create<{ hidden: Record<string, boolean> }>(() => ({
  hidden: readHidden(),
}));

/** Show or hide the panel of Reach and Blueprint of an IDE. */
export function setToolsPanel(ide: string, open: boolean): void {
  useToolsPanel.setState((s) => {
    const hidden = { ...s.hidden, [ide]: !open };
    try {
      localStorage.setItem(KEY_TOOLS, JSON.stringify(hidden));
    } catch {
      // A private window: the choice stays for this page.
    }
    return { hidden };
  });
}

export function toggleToolsPanel(ide: string): void {
  setToolsPanel(ide, useToolsPanel.getState().hidden[ide] === true);
}

/** True when the panel of Reach and Blueprint of an IDE shows. */
export function useToolsOpen(ide: string): boolean {
  return useToolsPanel((s) => s.hidden[ide] !== true);
}

/** Show a view of the panel, or hide the panel when that view shows already. */
export function togglePanelTab(tab: PanelTab): void {
  useCode.setState((s) =>
    s.panel && s.panelTab === tab ? { panel: false } : { panel: true, panelTab: tab },
  );
}

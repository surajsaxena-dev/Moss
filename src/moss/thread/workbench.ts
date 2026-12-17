/**
 * The state of the workbench of Threadwork that the store of the IDEs does
 * not keep: whether the panel on the right (Reach and Blueprint) shows, for
 * each IDE. The choice stays in this browser. The other parts of the layout
 * follow the store of the IDEs (store.ts): the side view, the panel and its
 * view, the split.
 */
import { create } from 'zustand';
import { fitsAlone, foldedByWindow, opened, setSheet, useWindowFit } from '../layout/fit.ts';
import { placeOf } from '../layout/model.ts';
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
  if (open) opened('tools');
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

/**
 * Show or hide the panel. A panel that the window folds (it is open) shows, in the place of the
 * side view. In a window where the panel does not fit even alone, it shows as a sheet over the
 * editor, and the same button (or Esc) closes it.
 */
export function toggleToolsPanel(ide: string): void {
  const { width, sheet, dock } = useWindowFit.getState();
  // The sheet does not change your choice of the panel: a wider window shows the panel as you left it.
  // A panel at the foot always fits.
  if (placeOf(dock, 'tools') !== 'bottom' && !fitsAlone(width, 'tools')) {
    setSheet(sheet === 'tools' ? null : 'tools');
    return;
  }
  if (foldedByWindow('tools')) opened('tools');
  else setToolsPanel(ide, useToolsPanel.getState().hidden[ide] === true);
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

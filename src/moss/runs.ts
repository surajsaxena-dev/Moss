/**
 * The runs of a console, for the run river of Atman: each run with its
 * cell, its time, its status and the variables after it. The kernel sends
 * the variables with the end of each run (an IPython kernel only), so a
 * run that you pick shows the values as they were then.
 *
 * The functions on data are pure, so the tests check them with no browser.
 */
import { create } from 'zustand';
import type { ConsoleCell, VarRow } from './jupyter.ts';

export type RunKind = 'cell' | 'cell-next' | 'file' | 'selection' | 'console';

/** What Moss knows about a run that it started: the cell of the file, for example. */
export interface RunMeta {
  kind: RunKind;
  /** The title of the cell ("# %% Weekly totals" gives "Weekly totals"), or a short text. */
  title: string;
  path: string | null;
}

export interface RunRecord {
  msgId: string;
  /** The number of the run in the console ("In [9]"), or null. */
  n: number | null;
  code: string;
  title: string;
  kind: RunKind;
  /** A key of the cell: runs of one cell have one color. */
  cellKey: string;
  startedAt: number | null;
  endedAt: number | null;
  status: ConsoleCell['status'];
  vars: VarRow[] | null;
}

export const useRunMeta = create<{ meta: Record<string, RunMeta> }>(() => ({ meta: {} }));

/** Keep what Moss knows about a run that it started. */
export function noteRun(msgId: string, meta: RunMeta): void {
  useRunMeta.setState((s) => {
    const meta2 = { ...s.meta, [msgId]: meta };
    const keys = Object.keys(meta2);
    // Keep the newest 2000.
    for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete meta2[k];
    return { meta: meta2 };
  });
}

const CELL_TITLE = /^\s*#\s*(?:%%|In\[[^\]]*\]:?|<codecell>)\s*(.*)$/;

/** A title for some code: the title of its cell, or its first line of code. */
export function titleOf(code: string): string {
  for (const raw of code.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const cell = CELL_TITLE.exec(raw);
    if (cell) {
      if (cell[1]?.trim()) return cell[1].trim().slice(0, 60);
      continue;
    }
    if (line.startsWith('#')) continue;
    return line.length > 48 ? `${line.slice(0, 47)}…` : line;
  }
  return 'Empty run';
}

/** The runs of the cells of a console, oldest first. */
export function runsOf(
  cells: readonly ConsoleCell[],
  meta: Readonly<Record<string, RunMeta>>,
): RunRecord[] {
  const out: RunRecord[] = [];
  for (const c of cells) {
    if (!c.code.trim()) continue;
    const m = meta[c.msgId];
    const title = m?.title || titleOf(c.code);
    const kind = m?.kind ?? 'console';
    out.push({
      msgId: c.msgId,
      n: c.count,
      code: c.code,
      title,
      kind,
      cellKey: kind === 'console' ? '' : `${m?.path ?? ''}#${title}`,
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      status: c.status,
      vars: c.vars,
    });
  }
  return out;
}

/** The colors of the cells: a key gets the next color the first time that it shows. */
export function cellColors(
  runs: readonly RunRecord[],
  palette: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of runs) {
    if (!r.cellKey || out.has(r.cellKey)) continue;
    out.set(r.cellKey, palette[out.size % palette.length] as string);
  }
  return out;
}

export type ChangeKind = 'new' | 'changed' | 'gone' | 'same';

export interface VarChange {
  name: string;
  kind: ChangeKind;
  before: VarRow | null;
  after: VarRow | null;
  /** A short text of the change, for example "13 → 14" or "5010 → 5230". */
  note: string;
}

const short = (v: string) => (v.length > 18 ? `${v.slice(0, 17)}…` : v);

/** The last number of a short value of a list or a series, for a note such as "last 5010 → 5230". */
function lastNumber(v: string): string | null {
  const m = /(-?\d[\d_.,]*(?:e-?\d+)?)\s*[\])]?\s*(?:…|\.\.\.)?\s*\]?\s*$/i.exec(v.trim());
  return m ? (m[1] ?? null) : null;
}

/** The change of one value between two runs, as a short text. */
export function changeNote(before: VarRow | null, after: VarRow | null): string {
  if (!before && after) return 'new';
  if (before && !after) return 'gone';
  if (!before || !after) return '';
  if (before.type !== after.type) return `${before.type} → ${after.type}`;
  if (before.size !== after.size) return `${before.size} → ${after.size}`;
  if (before.value === after.value) return '';
  const a = lastNumber(before.value);
  const b = lastNumber(after.value);
  if (a && b && a !== b && before.size !== '1') return `last ${a} → ${b}`;
  return `${short(before.value)} → ${short(after.value)}`;
}

/** The changes of the variables between two runs (before may be null: the first run). */
export function diffVars(
  before: readonly VarRow[] | null,
  after: readonly VarRow[] | null,
): VarChange[] {
  const b = new Map((before ?? []).map((v) => [v.name, v]));
  const a = new Map((after ?? []).map((v) => [v.name, v]));
  const names = [...new Set([...a.keys(), ...b.keys()])].sort();
  return names.map((name) => {
    const x = b.get(name) ?? null;
    const y = a.get(name) ?? null;
    const kind: ChangeKind = !x ? 'new' : !y ? 'gone' : changeNote(x, y) ? 'changed' : 'same';
    return { name, kind, before: x, after: y, note: kind === 'same' ? '' : changeNote(x, y) };
  });
}

/** The run before a run that has variables, or null. */
export function previousWithVars(runs: readonly RunRecord[], msgId: string): RunRecord | null {
  const i = runs.findIndex((r) => r.msgId === msgId);
  for (let j = i - 1; j >= 0; j--) if (runs[j]?.vars) return runs[j] as RunRecord;
  return null;
}

/** The run that you picked in the river of each session, and a second run to compare with. */
export const useRiver = create<{
  picked: Record<string, string | null>;
  compare: Record<string, string | null>;
}>(() => ({ picked: {}, compare: {} }));

/** Pick a run of a session (null: back to now). With "compare", it becomes the second run. */
export function pickRun(session: string, msgId: string | null, compare = false): void {
  useRiver.setState((s) => {
    if (msgId === null)
      return {
        picked: { ...s.picked, [session]: null },
        compare: { ...s.compare, [session]: null },
      };
    if (compare && s.picked[session] && s.picked[session] !== msgId)
      return { compare: { ...s.compare, [session]: msgId } };
    return {
      picked: { ...s.picked, [session]: msgId },
      compare: { ...s.compare, [session]: null },
    };
  });
}

/**
 * The places of the runs on the river, from the left: a run comes after the
 * run before it by a step that grows with the time between them (a log
 * scale), so many fast runs and long pauses both fit. A long river scrolls.
 */
export function riverX(runs: readonly RunRecord[], pad = 28): number[] {
  let x = pad;
  return runs.map((r, i) => {
    if (i > 0) {
      const a = runs[i - 1]?.startedAt;
      const b = r.startedAt;
      const dt = a && b ? Math.max(0, b - a) / 1000 : 30;
      x += 22 + Math.min(64, 12 * Math.log2(1 + dt / 5));
    }
    return x;
  });
}

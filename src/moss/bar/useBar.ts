/**
 * The icons of the bottom bar as a view reads them: for each icon, its name and key, whether its
 * pane is open, whether a run or a test goes on (the thread), the count that needs you, and the
 * reason when its IDE has no view for the feature.
 */
import { useMemo } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { useDev } from '../devtools.ts';
import { chipOf } from '../git/model.ts';
import { useRepoGit } from '../git/store.ts';
import { IDES, type IdeDef, isIde } from '../ides.ts';
import type { LookId } from '../looks.ts';
import { lookOf, useMoss } from '../moss.ts';
import { useProblemCount } from '../soul.tsx';
import { type Ctx, isOpen, runItem, useSnap, workingOf } from './items.ts';
import {
  type GroupId,
  ITEMS,
  type ItemDef,
  type ItemId,
  isExtra,
  itemsOf,
  keyOf,
  missingIn,
  tipOf,
} from './model.ts';

/** One icon of the bar, ready to draw. */
export interface Entry {
  def: ItemDef;
  group: GroupId;
  /** The key, or null. */
  key: string | null;
  /** "Name · key": the tooltip. */
  tip: string;
  /** The name for VoiceOver: the name, what needs you, and why it is quiet. */
  label: string;
  open: boolean;
  working: boolean;
  /** A count in a small bead, or 0. */
  count: number;
  tone: 'hue' | 'warn' | 'bad';
  /** The reason that this IDE has no view for the feature, or null. */
  off: string | null;
  extra: boolean;
  /** The test id of the button. */
  testId: string;
  run(): void;
}

const GROUP_ORDER: readonly GroupId[] = ['explore', 'make', 'check', 'connect'];

/** The IDE that the bar is for: the room in front when it is an IDE, else the one used last. */
export function useBarIde(): { def: IdeDef; look: LookId; here: boolean; room: string } {
  const room = useMoss((s) => s.room);
  const last = useMoss((s) => s.last);
  const here = isIde(room);
  const id = here ? room : (last ?? IDES[0]?.id ?? 'soul');
  const def = IDES.find((d) => d.id === id) ?? (IDES[0] as IdeDef);
  const look = useMoss((s) => lookOf(def.id, s));
  return { def, look, here, room };
}

/** The icons of the bar, in their groups. */
export function useBar(repoId: string | null): {
  entries: Entry[];
  def: IdeDef;
  here: boolean;
  room: string;
} {
  const { def, look, here, room } = useBarIde();
  const snap = useSnap(def);
  const problems = useProblemCount();
  const git = useRepoGit(repoId);
  const write = useAccess((s) => (repoId ? s.repos[repoId]?.write === true : false));
  const changes =
    chipOf(git.status, write, git.branches ? git.branches.remote.length : 1)?.changes ?? 0;
  const lanes = useDev((s) => (repoId ? s.lanes[repoId] : undefined));
  const failed = useMemo(
    () =>
      Object.values(lanes ?? {}).filter((l) => {
        const last = l.runs.at(-1)?.state;
        return last === 'failed' || last === 'error';
      }).length,
    [lanes],
  );
  const pulseOnBar = useMoss((s) => s.pulseOnRail);

  const entries = useMemo(() => {
    const c: Ctx = { repoId, room, def, look, here };
    const out: Entry[] = [];
    for (const group of GROUP_ORDER) {
      for (const d of itemsOf(def.id, group)) {
        // Pulse hides from the bar when you chose so in Settings ("Show Pulse in the bottom bar").
        if (d.id === 'pulse' && !pulseOnBar && room !== 'pulse') continue;
        const off = missingIn(d.id, def, look);
        const count =
          d.id === 'problems' ? problems : d.id === 'git' ? changes : d.id === 'tests' ? failed : 0;
        const key = off ? null : keyOf(d.id, def.keymap);
        const spoken = d.spoken ?? d.label;
        out.push({
          def: d,
          group,
          key,
          tip: off ? `${d.label} · ${off}` : tipOf(d.label, key),
          label: [
            spoken,
            count > 0
              ? `${count} ${d.id === 'git' ? 'changed' : d.id === 'tests' ? 'failed' : ''}`.trim()
              : '',
            off ?? '',
          ]
            .filter(Boolean)
            .join(', '),
          open: off ? false : isOpen(d.id, c, snap),
          working: off ? false : workingOf(d.id, snap.tasks, c),
          count: off ? 0 : count,
          tone: d.id === 'problems' ? 'warn' : d.id === 'tests' ? 'bad' : 'hue',
          off,
          extra: isExtra(d.id),
          // Zeal in Threadwork: Run is "Run all", which keeps the test id of the button of before (the
          // other looks of Zeal have the button in their own toolbar).
          testId:
            d.id === 'run' && def.engine === 'notebook' && look === 'threadwork'
              ? 'zeal-run-all'
              : (d.testId ?? `bar-${d.id}`),
          run: () => runItem(d.id),
        });
      }
    }
    return out;
  }, [repoId, room, def, look, here, snap, problems, changes, failed, pulseOnBar]);

  return { entries, def, here, room };
}

/** The entries of a group, in order. */
export function inGroup(entries: readonly Entry[], group: GroupId): Entry[] {
  return entries.filter((e) => e.group === group);
}

/** True when an item id is one of the fifteen (a check for the tests). */
export function isBase(id: ItemId): boolean {
  return ITEMS.some((i) => i.id === id);
}

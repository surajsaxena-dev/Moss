/**
 * Moss Home: the first page of Moss, in the look Threadwork.
 *
 * - The map of the repo: a tile for each top folder, in the hue of the IDE
 *   that fits it, with its files, its commits of the last weeks and its size.
 * - A plate for each IDE: the IDE that fits best has the outline of its hue.
 *   The pointer on a plate lights it and picks its folders on the map; a
 *   thread ties them to the plate. Open opens the IDE, with its own open
 *   files, its own look and its own theme.
 * - The tools of Moss, Your VS Code and the env doctor.
 * - The status line: the branch, the files, the IDEs, the setting "Open each
 *   file in the IDE that fits it", and ⌃⌘M (the compass, Switcher.tsx).
 */
import { kernel } from '@rumi/app-sdk';
import { type CSSProperties, useEffect, useMemo, useState } from 'react';
import { listDir } from '../files/access.ts';
import { useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { useAtmanUi } from './atman.tsx';
import { openFile } from './docs.ts';
import { EnvSheet } from './EnvDoctor.tsx';
import { type RepoFit, repoFit } from './fit.ts';
import { IDES, type IdeId } from './ides.ts';
import { openRoom, useMoss } from './moss.ts';
import { filesOf } from './Palette.tsx';
import { openSwitcher } from './Switcher.tsx';
import { useBranch } from './soul.tsx';
import { useCode } from './store.ts';
import { Icon } from './thread/art.tsx';
import { MapPanel, type MapState } from './thread/HomeMap.tsx';
import {
  AlsoTiles,
  FitSwitch,
  PickThread,
  Plates,
  RepoCrumb,
  ToolsRow,
} from './thread/HomeParts.tsx';
import { type Activity, buildTiles, sizeText, type Tile } from './thread/homeModel.ts';
import { ConsentSwitch, TwFrame } from './thread/Window.tsx';

/** The names of the files of the repo (no content), or null while they load. */
function usePaths(repoId: string): { paths: string[] | null; failed: boolean } {
  const [state, setState] = useState<{ id: string; paths: string[] | null; failed: boolean }>({
    id: repoId,
    paths: null,
    failed: false,
  });
  useEffect(() => {
    let live = true;
    filesOf(repoId).then(
      (paths) => live && setState({ id: repoId, paths, failed: false }),
      () => live && setState({ id: repoId, paths: null, failed: true }),
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  return state.id === repoId ? state : { paths: null, failed: false };
}

/** The commits of each top folder in the last 12 weeks (git.activity), or null when Moss does not know them. */
function useActivity(repoId: string): Activity | null {
  const [state, setState] = useState<{ id: string; activity: Activity | null }>({
    id: repoId,
    activity: null,
  });
  useEffect(() => {
    let live = true;
    let timer = 0;
    const load = () =>
      kernel.call<Activity>('git.activity', { repoId }, 30_000).then(
        (activity) => live && setState({ id: repoId, activity }),
        () => live && setState({ id: repoId, activity: null }),
      );
    void load();
    // A commit changes the bars: read them again, once for a burst of events.
    const off = kernel.onEvent((e) => {
      if (e.event !== 'git.changed' || (e.data as { repoId?: string }).repoId !== repoId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), 600);
    });
    return () => {
      live = false;
      window.clearTimeout(timer);
      off();
    };
  }, [repoId]);
  return state.id === repoId ? state.activity : null;
}

/** The names of the folders at the root of the repo (fs.list), or null while they load. */
function useRootDirs(repoId: string, scannedAt: string | null): string[] | null {
  const [state, setState] = useState<{ id: string; dirs: string[] | null }>({
    id: repoId,
    dirs: null,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new scan lists the root again
  useEffect(() => {
    let live = true;
    listDir(repoId, '').then(
      (l) =>
        live &&
        setState({
          id: repoId,
          dirs: l.entries.filter((e) => e.type === 'dir').map((e) => e.name),
        }),
      () => live && setState({ id: repoId, dirs: [] }),
    );
    return () => {
      live = false;
    };
  }, [repoId, scannedAt]);
  return state.id === repoId ? state.dirs : null;
}

/**
 * Open a folder of the map in the IDE that fits it, with the folder in
 * front: open in the files of the workbench or of Atman, or its first
 * notebook in Zeal (Zeal has no tree of files).
 */
function openTile(repoId: string, tile: Tile, paths: readonly string[] | null): void {
  if (!tile.ide) return;
  if (tile.ide === 'zeal') {
    const prefix = tile.folder === '' ? '' : `${tile.folder}/`;
    const first =
      paths?.find(
        (p) =>
          p.startsWith(prefix) &&
          p.toLowerCase().endsWith('.ipynb') &&
          !p.slice(prefix.length).includes('/'),
      ) ?? paths?.find((p) => p.startsWith(prefix) && p.toLowerCase().endsWith('.ipynb'));
    openRoom('zeal');
    if (first) void openFile(repoId, first);
    return;
  }
  if (tile.folder !== '') {
    const key = `${repoId}:${tile.folder}`;
    useCode.setState((s) => ({
      selected: tile.folder,
      expanded: { ...s.expanded, [key]: true },
      sidebar: true,
      side: 'files',
    }));
    // Atman shows its files in the right column.
    if (tile.ide === 'atman') useAtmanUi.setState({ top: 'files' });
  }
  openRoom(tile.ide);
}

export function MossHome({
  repoId,
  islands,
  fit,
}: {
  repoId: string;
  islands: Array<{ repoId: string; name: string }>;
  fit: RepoFit | null;
}) {
  const island = useWorld((s) => s.islands.find((i) => i.repoId === repoId) ?? null);
  const access = useAccess((s) => s.repos[repoId]);
  const mode = useMoss((s) => s.desktop);
  const branch = useBranch(repoId);
  const { paths, failed } = usePaths(repoId);
  const activity = useActivity(repoId);
  const rootDirs = useRootDirs(repoId, island?.scannedAt ?? null);
  const [hover, setHover] = useState<IdeId | null>(null);
  const repoName = island?.name ?? islands.find((i) => i.repoId === repoId)?.name ?? 'repo';
  // The fit of the repo in front, from the same names as the map (the fit of the app can still
  // be the fit of the repo before, for a moment after a change of the repo).
  const fitNow = useMemo(
    () => (paths ? repoFit(paths) : failed ? fit : null),
    [paths, failed, fit],
  );
  const best = fitNow?.best ?? null;
  // At rest the IDE that fits best is lit; the pointer or the focus on a plate lights another one.
  const lit = hover ?? best;

  const map = useMemo<MapState>(() => {
    if (!island) return { kind: 'reading' };
    if (island.state === 'missing') return { kind: 'missing' };
    if (island.scannedAt === null || (paths === null && !failed)) return { kind: 'reading' };
    if (island.districts.length === 0) return { kind: 'empty' };
    const { groups, skipped } = buildTiles({
      districts: island.districts,
      paths,
      activity,
      rootDirs,
    });
    return { kind: 'ready', groups, skipped };
  }, [island, paths, failed, activity, rootDirs]);

  const picked =
    map.kind === 'ready'
      ? (map.groups.find((g) => g.ide !== null && g.ide === lit)?.tiles ?? [])
      : [];
  const layout = `${map.kind}|${lit}|${picked.map((t) => t.folder).join(',')}`;
  const order = (i: number) => ({ '--i': i }) as CSSProperties;

  return (
    <>
      <TwFrame
        room="home"
        hue="home"
        crumb={[repoName]}
        crumbNode={
          <>
            <RepoCrumb repoId={repoId} islands={islands} />
            {/* An empty part of the top bar: it moves the window, as the rest of the bar does. */}
            <span className="tw-home-grip" aria-hidden />
          </>
        }
        chips={
          <>
            {island?.scannedAt ? (
              <span
                className="tw-chip tw-home-size"
                title={`${repoName}: ${sizeText(island.bytes)} in ${island.files.toLocaleString('en-US')} files, from the last scan`}
              >
                <Icon name="gauge" size={13} />
                <span className="tw-mono">{sizeText(island.bytes)}</span>
              </span>
            ) : null}
            <ConsentSwitch repoId={repoId} access={access} scope="write" />
            <ConsentSwitch repoId={repoId} access={access} scope="shell" />
          </>
        }
        status={
          <>
            {branch ? (
              <span className="tw-home-branch">
                <Icon name="branch" size={12} />
                <b>{branch}</b>
              </span>
            ) : null}
            {island?.scannedAt ? <span>{island.files.toLocaleString('en-US')} files</span> : null}
            <span>{IDES.length} IDEs</span>
          </>
        }
        statusEnd={
          <>
            <FitSwitch />
            <button
              type="button"
              className="tw-home-switch"
              onClick={openSwitcher}
              aria-label="Change the IDE (Control-Command-M)"
              data-testid="moss-home-switch"
            >
              ⌃⌘M switch
            </button>
          </>
        }
        testId="moss-home"
        className="tw-home"
        bodyClassName="tw-home-body tw-cascade"
      >
        <div className="tw-home-mapcell" style={order(0)}>
          <MapPanel
            repoName={repoName}
            state={map}
            lit={lit}
            mode={mode}
            onOpen={(t) => openTile(repoId, t, paths)}
          />
        </div>
        <div className="tw-home-side" style={order(1)}>
          <Plates
            fits={fitNow?.ides ?? null}
            best={best}
            lit={lit}
            mode={mode}
            onLight={setHover}
          />
          <AlsoTiles repoName={repoName} />
        </div>
        <div className="tw-home-toolcell" style={order(2)}>
          <ToolsRow mode={mode} />
        </div>
        <PickThread
          lit={picked.length > 0 ? lit : null}
          count={picked.length}
          mode={mode}
          layout={layout}
        />
      </TwFrame>
      <EnvSheet repoId={repoId} />
    </>
  );
}

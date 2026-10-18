/**
 * Moss Home: the first page of Moss, in the look Threadwork.
 *
 * - One IDE for the whole project: the IDE that fits it best, with the
 *   reason in one line, its way of work, three keys and Open. The other IDEs
 *   are quiet rows with a short honest note. A repo that really mixes
 *   languages (another language with a large share, in its own folders)
 *   gets parts: each part names its folders, its language, its share of the
 *   code and its IDE (thread/homeModel.ts).
 * - The facts of the repo (languages, files, size, the commits of the last
 *   12 weeks, the branch) and its rows: each top folder (and, in a small
 *   repo, each file at the root) with what is in it, its files, its size
 *   and its weeks (thread/homeData.ts reads them).
 * - A layout of your choice shows them (thread/homeLayouts.tsx): Stage,
 *   Stage + woven activity or Weave. The menu in the status line and the
 *   palette change it.
 * - The tools of Moss, Your VS Code and the env doctor; the status line: the
 *   branch, the files, the IDEs, the layout, the setting "Open each file in
 *   the IDE that fits it", and ⌃⌘M (the switcher, Switcher.tsx).
 */
import { useMemo, useState } from 'react';
import { useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { useAtmanUi } from './atman.tsx';
import { openFile } from './docs.ts';
import { EnvSheet } from './EnvDoctor.tsx';
import { type RepoFit, repoFit } from './fit.ts';
import { IDES, type IdeId } from './ides.ts';
import { homeLayoutOf, openRoom, setHomeLayout, useMoss } from './moss.ts';
import { openSwitcher } from './Switcher.tsx';
import { useBranch } from './soul.tsx';
import { useCode } from './store.ts';
import { Icon } from './thread/art.tsx';
import { FitSwitch, LayoutMenu, RepoCrumb } from './thread/HomeParts.tsx';
import {
  useActivity,
  useHistory,
  useLargest,
  usePaths,
  useRoot,
  useRootLogs,
} from './thread/homeData.ts';
import { HOME_LAYOUTS, homeLayoutDef } from './thread/homeLayouts.tsx';
import {
  agoText,
  buildRows,
  commitFacts,
  languageFact,
  largestText,
  quietNote,
  type Row,
  reasonOf,
  rootWeeksOf,
  shapeOf,
  sizeText,
  weekLabels,
  whyOf,
} from './thread/homeModel.ts';
import type { HomeData, HomeState } from './thread/homeView.ts';
import { ConsentSwitch, TwFrame } from './thread/Window.tsx';

/** The number of weeks of Home. */
const WEEKS = 12;

/**
 * Open a row of Home in an IDE, with it in front: a folder opens in the
 * files of the workbench or of Atman, or its first notebook in Zeal (Zeal
 * has no tree of files); a file opens in the IDE.
 */
function openRow(repoId: string, row: Row, ide: IdeId, paths: readonly string[] | null): void {
  if (row.kind === 'file') {
    openRoom(ide);
    void openFile(repoId, row.path);
    return;
  }
  if (ide === 'zeal') {
    const prefix = row.path === '' ? '' : `${row.path}/`;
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
  if (row.kind === 'dir') {
    const key = `${repoId}:${row.path}`;
    useCode.setState((s) => ({
      selected: row.path,
      expanded: { ...s.expanded, [key]: true },
      sidebar: true,
      side: 'files',
    }));
    // Atman shows its files in the right column.
    if (ide === 'atman') useAtmanUi.setState({ top: 'files' });
  }
  openRoom(ide);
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
  const layout = homeLayoutDef(useMoss(homeLayoutOf));
  const branch = useBranch(repoId);
  const { paths, failed } = usePaths(repoId);
  const activity = useActivity(repoId);
  const scanned = island?.scannedAt ?? null;
  const root = useRoot(repoId, scanned);
  const history = useHistory(repoId);
  const districts = scanned ? (island?.districts ?? null) : null;
  const largest = useLargest(repoId, districts, root?.files ?? null);
  const rootNames = useMemo(
    () => (root && root.files.length <= 12 ? root.files.map((f) => f.name) : null),
    [root],
  );
  const rootLogs = useRootLogs(repoId, rootNames, history?.short === true);
  const [pointed, setPointed] = useState<{ repo: string; id: IdeId } | null>(null);
  const [opened] = useState(() => Date.now());
  const repoName = island?.name ?? islands.find((i) => i.repoId === repoId)?.name ?? 'repo';

  // The fit of the repo in front, from the same names as the rows (the fit of the app can still
  // be the fit of the repo before, for a moment after a change of the repo).
  const fitNow = useMemo(
    () => (paths ? repoFit(paths) : failed ? fit : null),
    [paths, failed, fit],
  );
  const best = fitNow?.best ?? null;

  const data = useMemo<HomeData>(() => {
    const state: HomeState = !island
      ? 'reading'
      : island.state === 'missing'
        ? 'missing'
        : island.scannedAt === null || (paths === null && !failed)
          ? 'reading'
          : island.districts.length === 0
            ? 'empty'
            : 'ready';
    // A folder with no git history has no weeks: Moss shows "–", not "not in 12 weeks".
    const weeks = history?.none ? null : activity;
    const n = weeks?.weeks ?? WEEKS;
    const end = weeks?.end ? Date.parse(weeks.end) : opened;
    const shape = paths && best ? shapeOf(paths, best) : null;
    const rootWeeks = rootLogs && rootNames ? rootWeeksOf(rootLogs, rootNames, end, n) : null;
    const built =
      state === 'ready' && best
        ? buildRows({
            districts: island?.districts ?? [],
            paths,
            rootFiles: root?.files ?? null,
            rootDirs: root?.dirs ?? null,
            activity: weeks,
            rootWeeks,
            best,
            parts: shape?.parts ?? [],
          })
        : null;
    const commits =
      history && !history.none ? commitFacts(history.dates, history.full, end, n) : null;
    const calm =
      state === 'missing'
        ? `The folder of ${repoName} is not on this computer now.`
        : state === 'empty'
          ? `${repoName} has no files that Moss can read.`
          : `Moss reads the folders of ${repoName}. Home shows them when the scan ends.`;
    return {
      state,
      repoName,
      best,
      shape,
      groups: built?.groups ?? [],
      skipped: built?.skipped ?? [],
      reason: shape && paths ? reasonOf(shape, paths) : '',
      why: shape && paths && best ? whyOf(shape, paths, best) : null,
      notes: Object.fromEntries(IDES.map((d) => [d.id, shape ? quietNote(d.id, shape) : ''])),
      facts: {
        language: shape ? languageFact(shape) : null,
        langs: shape?.langs ?? [],
        files: scanned ? (island?.files ?? null) : null,
        notRead: built?.skipped.length ?? 0,
        bytes: scanned ? (island?.bytes ?? null) : null,
        largest:
          largest === null ? null : largest === 'none' ? largestText(null) : largestText(largest),
        commits: commits
          ? {
              total: `${commits.total}${commits.more ? '+' : ''}`,
              weeks: commits.weeks,
              last: commits.last ? `The last one ${agoText(commits.last, Date.now())}` : null,
            }
          : null,
        branch,
      },
      weekLabels: weekLabels(end, n),
      calm,
    };
  }, [
    island,
    paths,
    failed,
    best,
    activity,
    root,
    history,
    largest,
    rootLogs,
    rootNames,
    branch,
    scanned,
    repoName,
    opened,
  ]);

  // At rest the IDE that fits best is lit; the pointer or the focus on a card lights another one.
  const point = pointed?.repo === repoId ? pointed.id : null;
  const lit = point ?? best;
  const View = layout.View;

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
            <LayoutMenu layouts={HOME_LAYOUTS} current={layout.id} onChoose={setHomeLayout} />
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
        className={`tw-home is-${layout.id}`}
        bodyClassName={`tw-home-body tw-home-scroll tw-cascade is-${layout.id}`}
      >
        <View
          data={data}
          mode={mode}
          lit={lit}
          picking={point !== null}
          onPoint={(id) => setPointed(id ? { repo: repoId, id } : null)}
          onOpenRow={(row, ide) => openRow(repoId, row, ide, paths)}
        />
      </TwFrame>
      <EnvSheet repoId={repoId} />
    </>
  );
}

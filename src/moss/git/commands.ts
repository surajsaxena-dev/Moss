/**
 * The commands of the palette for Git. They work in every IDE. A command
 * that needs the sheet opens it (with the right part ready); a command that
 * only does one thing does it, and a toast tells the result.
 */
import { GIT_GRAPH_IDS, GIT_GRAPH_NAMES, setGitGraph } from '../moss.ts';
import type { Command } from '../Palette.tsx';
import { fetchAll, pull, push, stageAll, unstageAll } from './actions.ts';
import { closeGit, openGit, useGit } from './store.ts';

export function gitCommands(repoId: string | null): Command[] {
  const list: Command[] = [];
  if (repoId) {
    list.push(
      {
        id: 'git-sheet',
        title: 'Git: Show the Git Sheet',
        keys: '⌃⌘G',
        run: () => (useGit.getState().openFor === repoId ? closeGit() : openGit(repoId)),
      },
      { id: 'git-stage-all', title: 'Git: Stage All Changes', run: () => void stageAll(repoId) },
      { id: 'git-unstage-all', title: 'Git: Unstage All', run: () => void unstageAll(repoId) },
      {
        id: 'git-commit',
        title: 'Git: Write the Commit Message',
        keys: '⌘↩',
        run: () => openGit(repoId, 'message'),
      },
      { id: 'git-push', title: 'Git: Push', run: () => void push(repoId) },
      { id: 'git-pull', title: 'Git: Pull', run: () => void pull(repoId) },
      { id: 'git-fetch', title: 'Git: Fetch', run: () => void fetchAll(repoId) },
      {
        id: 'git-new-branch',
        title: 'Git: New Branch…',
        run: () => openGit(repoId, 'new-branch'),
      },
      {
        id: 'git-switch',
        title: 'Git: Switch to Another Branch…',
        run: () => openGit(repoId, 'branches'),
      },
      {
        id: 'git-merge',
        title: 'Git: Merge a Branch into the Current One…',
        run: () => openGit(repoId, 'merge'),
      },
    );
  }
  for (const id of GIT_GRAPH_IDS)
    list.push({
      id: `git-look-${id}`,
      title: `Git: Graph Look: ${GIT_GRAPH_NAMES[id]}`,
      run: () => setGitGraph(id),
    });
  return list;
}

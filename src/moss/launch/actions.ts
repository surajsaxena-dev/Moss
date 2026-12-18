/**
 * What the assistant buttons do, for a step and for the local cloud: each one
 * opens the assistant pane on the launch session, with the place attached. Nothing is written until you accept it: a change of the assistant
 * waits in its card (Keep or Skip, then Write), and a proposal of Enigma waits
 * in the preview sheet (Save). A command of the assistant asks before it runs.
 *
 * - Explain and Fix ask the assistant, with the command, the tail of the
 *   output and the files that the step names.
 * - Write the launch files and Write the deploy script start from the files
 *   that Enigma proposes (`cloud.files`, `ship.files`). With an assistant,
 *   it tailors them to the repo; with none, the proposal shows in the preview
 *   as it is. A script for a real cloud is only written, never run.
 * - Set it up for me (the local cloud) lets the assistant write the files,
 *   start the local cloud and make the resources that the code expects, with
 *   a review of each change and each command.
 */
import { kernel } from '@engine';
import { toast } from '../../ui/toast.ts';
import { type ActId, namedFiles } from './acts.ts';
import { calledClouds, INIT_PATH, loadCloud, providerDef } from './cloud.ts';
import {
  type CloudId,
  type CloudResource,
  type ProposedFile,
  readFiles,
  readGitignore,
  readResources,
  readSdks,
  type Sdk,
} from './contract.ts';
import { askAbout, askedKey, askHelper, type Place } from './helper.ts';
import type { StepView } from './model.ts';
import { loadPlan } from './plan.ts';
import { openPreview, type Who } from './preview.ts';
import {
  askPrompt,
  autoSetupPrompt,
  contextOf,
  deployPrompt,
  envPrompt,
  examplePrompt,
  explainPrompt,
  fixPrompt,
  launchFilesPrompt,
  resourcesPrompt,
  teachPrompt,
} from './prompts.ts';
import { useGustoView } from './view.ts';

/** The place of the questions of a step in the list of questions (helper.ts). */
export const whereOfStep = (v: StepView) => `step-${v.step.id}`;

/** What the code calls, or nothing when Enigma cannot say. */
/** What the code calls and the resources that it needs (`cloud.detect`); empty when it fails. */
async function detectCloud(repoId: string): Promise<{ sdks: Sdk[]; resources: CloudResource[] }> {
  try {
    const raw = await kernel.call('cloud.detect', { repoId }, 60_000);
    return { sdks: readSdks(raw), resources: readResources(raw) };
  } catch {
    return { sdks: [], resources: [] };
  }
}

async function proposal(
  repoId: string,
  call: 'cloud.files' | 'ship.files',
  sdks: Sdk[],
): Promise<ProposedFile[] | null> {
  // Enigma makes the files of the clouds that the code calls (one to four). With none, there is
  // nothing for it to propose: the assistant, or the local cloud room, goes on from there.
  const providers = calledClouds(sdks);
  if (call === 'cloud.files' && providers.length === 0) return [];
  try {
    const args = call === 'cloud.files' ? { repoId, providers, heavy: false } : { repoId };
    const raw = await kernel.call(call, args, 30_000);
    const gitignore = readGitignore(raw);
    return [...readFiles(raw), ...(gitignore ? [gitignore] : [])];
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Moss could not make the files.', {
      tone: 'error',
    });
    return null;
  }
}

/** Show files in the preview. After a save, the plan and the local cloud are read again. */
export function review(repoId: string, who: Who, files: readonly ProposedFile[]): void {
  void openPreview({
    repoId,
    who,
    files,
    onSaved: () => {
      void loadPlan(repoId, true);
      void loadCloud(repoId);
    },
  }).then((shown) => {
    if (!shown) toast('There is nothing to write.');
  });
}

export interface StepAsk {
  repoId: string;
  repoName: string;
  views: readonly StepView[];
  n: number;
  /** The files of the repo, to find the files that the step names. */
  files: readonly string[];
  /** An assistant can answer. */
  ready: boolean;
}

/** The context of the assistant for the step in front. */
function contextFor(a: StepAsk) {
  const v = a.views[a.n - 1];
  return v ? contextOf(a.repoName, a.views, a.n, namedFiles(v, a.files)) : null;
}

/** The place of a step on the pane ("Step 4 · Test"), with its context around your own words. */
function placeOfStep(a: StepAsk): Place | null {
  const v = a.views[a.n - 1];
  const ctx = contextFor(a);
  if (!v || !ctx) return null;
  return {
    label: `Step ${v.n} · ${v.step.name}`,
    wrap: (q) => ({ text: askPrompt(ctx, q), files: ctx.files }),
  };
}

/** An action of a step. The pane opens on the launch session with the step attached. */
export async function actOnStep(
  a: StepAsk,
  act: ActId,
  from: Element | null = null,
): Promise<void> {
  const v = a.views[a.n - 1];
  const ctx = contextFor(a);
  const place = placeOfStep(a);
  if (!v || !ctx || !place) return;
  const key = askedKey(a.repoId, whereOfStep(v));
  const attach = ctx.files;
  const opts = { place, from };
  switch (act) {
    case 'explain':
      return askHelper(a.repoId, key, 'explain', 'Explain', explainPrompt(ctx), attach, opts);
    case 'fix':
      return askHelper(a.repoId, key, 'fix', 'Fix', fixPrompt(ctx), attach, opts);
    case 'env':
      return askHelper(a.repoId, key, 'write', 'Write .env.local', envPrompt(ctx), attach, opts);
    case 'cloud':
      useGustoView.getState().openCloud();
      return;
    case 'launch': {
      const { sdks } = await detectCloud(a.repoId);
      const files = await proposal(a.repoId, 'cloud.files', sdks);
      if (files === null) return;
      if (!a.ready) {
        if (files.length === 0)
          return void toast(
            'Your code calls no cloud service that Moss knows. Open the local cloud to choose one.',
          );
        return review(a.repoId, 'cloud', files);
      }
      return askHelper(
        a.repoId,
        key,
        'write',
        'Write the launch files',
        launchFilesPrompt(ctx, sdks, files),
        attach,
        opts,
      );
    }
    case 'deploy': {
      const files = await proposal(a.repoId, 'ship.files', []);
      if (files === null) return;
      if (!a.ready) return review(a.repoId, 'ship', files);
      return askHelper(
        a.repoId,
        key,
        'write',
        'Write the deploy script',
        deployPrompt(ctx, files),
        attach,
        opts,
      );
    }
  }
}

/** Ask about a step in your own words: the pane opens with the step attached. */
export function askAboutStep(a: StepAsk, from: Element | null): void {
  const place = placeOfStep(a);
  if (place) void askAbout(a.repoId, place, from);
}

/** Write a script for a real cloud: Moss writes it, you run it with your own sign-in. */
export async function writeShipScript(repoId: string): Promise<void> {
  const files = await proposal(repoId, 'ship.files', []);
  if (files) review(repoId, 'ship', files);
}

export const CLOUD_WHERE = 'cloud';

/** The files that Enigma proposes for one cloud, or none when it cannot say. */
async function cloudProposal(repoId: string, cloud: CloudId): Promise<ProposedFile[]> {
  try {
    const raw = await kernel.call(
      'cloud.files',
      { repoId, providers: [cloud], heavy: false },
      30_000,
    );
    return readFiles(raw);
  } catch {
    return [];
  }
}

/** The local cloud on the pane, with the context of the path around your own words. */
function placeOfCloud(a: StepAsk, cloud: CloudId): Place | null {
  const ctx = contextFor(a);
  if (!ctx) return null;
  const def = providerDef(cloud);
  return {
    label: `Local cloud · ${def.name}`,
    wrap: (q) => ({
      text: askPrompt(ctx, q, `the local cloud of my repo (${def.name}, port ${def.port})`),
      files: ctx.files,
    }),
  };
}

/** An action of the local cloud. The pane opens on the launch session with the local cloud attached. */
export async function actOnCloud(
  a: StepAsk,
  id: string,
  cloud: CloudId,
  from: Element | null = null,
): Promise<void> {
  const ctx = contextFor(a);
  const place = placeOfCloud(a, cloud);
  if (!ctx || !place) return;
  const def = providerDef(cloud);
  const key = askedKey(a.repoId, CLOUD_WHERE);
  if (id === 'auto') {
    const [found, files] = await Promise.all([
      detectCloud(a.repoId),
      cloudProposal(a.repoId, cloud),
    ]);
    return askHelper(
      a.repoId,
      key,
      'write',
      'Set it up for me',
      autoSetupPrompt(
        ctx,
        found.sdks.filter((s) => s.provider === cloud),
        def.name,
        def.port,
        files,
        true,
        found.resources.filter((r) => r.provider === cloud),
      ),
      ctx.files,
      { commands: true, place, from },
    );
  }
  if (id === 'resources') {
    const [found, files] = await Promise.all([
      detectCloud(a.repoId),
      cloudProposal(a.repoId, cloud),
    ]);
    const script = files.find((f) => f.path === INIT_PATH) ?? null;
    return askHelper(
      a.repoId,
      key,
      'write',
      'Check the resources',
      resourcesPrompt(
        ctx,
        found.resources.filter((r) => r.provider === cloud),
        def.name,
        def.port,
        script,
      ),
      ctx.files,
      { commands: true, place, from },
    );
  }
  if (id === 'example')
    return askHelper(
      a.repoId,
      key,
      'explain',
      'Show an example',
      examplePrompt(def.name, a.repoName),
      [],
      { place, from },
    );
  return askHelper(
    a.repoId,
    key,
    'explain',
    `Teach me ${def.name}`,
    teachPrompt(def.name, a.repoName),
    [],
    { place, from },
  );
}

/** Ask about the local cloud in your own words: the pane opens with it attached. */
export function askAboutCloud(a: StepAsk, cloud: CloudId, from: Element | null): void {
  const place = placeOfCloud(a, cloud);
  if (place) void askAbout(a.repoId, place, from);
}

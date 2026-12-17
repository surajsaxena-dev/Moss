/**
 * What the buttons of the assistant card do, for a step and for the local
 * cloud. Each action that writes ends in the preview sheet: nothing is
 * written until you press Save.
 *
 * - Explain and Fix ask the assistant, with the command, the tail of the
 *   output and the files that the step names.
 * - Write the launch files and Write the deploy script start from the files
 *   that Enigma proposes (`cloud.files`, `ship.files`). With an assistant,
 *   it tailors them to the repo; with none, the proposal shows in the preview
 *   as it is. A script for a real cloud is only written, never run.
 */
import { kernel } from '@engine';
import { toast } from '../../ui/toast.ts';
import { type ActId, namedFiles } from './acts.ts';
import { calledClouds, loadCloud, providerDef } from './cloud.ts';
import {
  type CloudId,
  type ProposedFile,
  readFiles,
  readGitignore,
  readSdks,
  type Sdk,
} from './contract.ts';
import { askedKey, askHelper } from './helper.ts';
import type { StepView } from './model.ts';
import { loadPlan } from './plan.ts';
import { openPreview, type Who } from './preview.ts';
import {
  askPrompt,
  contextOf,
  deployPrompt,
  envPrompt,
  examplePrompt,
  explainPrompt,
  fixPrompt,
  launchFilesPrompt,
  setupScriptPrompt,
  teachPrompt,
} from './prompts.ts';
import { useGustoView } from './view.ts';

/** The place of the question of a step in the store of the card. */
export const whereOfStep = (v: StepView) => `step-${v.step.id}`;

/** What the code calls, or nothing when Enigma cannot say. */
async function detectSdks(repoId: string): Promise<Sdk[]> {
  try {
    return readSdks(await kernel.call('cloud.detect', { repoId }, 60_000));
  } catch {
    return [];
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

/** An action of the card of a step. */
export async function actOnStep(a: StepAsk, act: ActId): Promise<void> {
  const v = a.views[a.n - 1];
  const ctx = contextFor(a);
  if (!v || !ctx) return;
  const key = askedKey(a.repoId, whereOfStep(v));
  const attach = ctx.files;
  switch (act) {
    case 'explain':
      return askHelper(a.repoId, key, 'explain', 'Explain', explainPrompt(ctx), attach);
    case 'fix':
      return askHelper(a.repoId, key, 'fix', 'Fix', fixPrompt(ctx), attach);
    case 'env':
      return askHelper(a.repoId, key, 'write', 'Write .env.local', envPrompt(ctx), attach);
    case 'cloud':
      useGustoView.getState().openCloud();
      return;
    case 'launch': {
      const sdks = await detectSdks(a.repoId);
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
      );
    }
  }
}

/** A question of your own about the step in front. */
export async function askStep(a: StepAsk, question: string): Promise<void> {
  const v = a.views[a.n - 1];
  const ctx = contextFor(a);
  if (!v || !ctx) return;
  await askHelper(
    a.repoId,
    askedKey(a.repoId, whereOfStep(v)),
    'explain',
    'Your question',
    askPrompt(ctx, question),
    ctx.files,
  );
}

/** Write a script for a real cloud: Moss writes it, you run it with your own sign-in. */
export async function writeShipScript(repoId: string): Promise<void> {
  const files = await proposal(repoId, 'ship.files', []);
  if (files) review(repoId, 'ship', files);
}

export const CLOUD_WHERE = 'cloud';

/** An action of the card of the local cloud. */
export async function actOnCloud(a: StepAsk, id: string, cloud: CloudId): Promise<void> {
  const ctx = contextFor(a);
  if (!ctx) return;
  const def = providerDef(cloud);
  const key = askedKey(a.repoId, CLOUD_WHERE);
  if (id === 'setup') {
    const sdks = (await detectSdks(a.repoId)).filter((s) => s.provider === cloud);
    return askHelper(
      a.repoId,
      key,
      'write',
      'Write the setup script',
      setupScriptPrompt(ctx, sdks, def.name),
      ctx.files,
    );
  }
  if (id === 'example')
    return askHelper(
      a.repoId,
      key,
      'explain',
      'Show an example',
      examplePrompt(def.name, a.repoName),
    );
  return askHelper(
    a.repoId,
    key,
    'explain',
    `Teach me ${def.name}`,
    teachPrompt(def.name, a.repoName),
  );
}

/** A question of your own about the local cloud. */
export async function askCloud(a: StepAsk, question: string): Promise<void> {
  const ctx = contextFor(a);
  if (!ctx) return;
  await askHelper(
    a.repoId,
    askedKey(a.repoId, CLOUD_WHERE),
    'explain',
    'Your question',
    askPrompt(ctx, question),
    ctx.files,
  );
}

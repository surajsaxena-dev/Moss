/**
 * What the assistant card offers for a step: the actions, and the words
 * before you ask. Pure.
 *
 * - Explain: what the step does, and what its output means.
 * - Fix: the cause of a failure, and a change when a change fixes it.
 * - Write: the files that make the app able to run (the launch files, the
 *   settings, the deploy script). These also have a way with no assistant:
 *   Moss writes its own proposal (`cloud.files`, `ship.files`) in the preview.
 */
import type { StepView } from './model.ts';
import { resolvePath, sourcePlaces } from './model.ts';

export type ActId = 'explain' | 'fix' | 'env' | 'launch' | 'deploy' | 'cloud';

export interface Act {
  id: ActId;
  name: string;
  /** The main action of the card. */
  primary: boolean;
  /** True when the action works with no assistant (Moss has its own way). */
  engine: boolean;
}

/** True when a fact tells that a setting has no value. */
function missingSettings(v: StepView): boolean {
  return v.step.facts.some(
    (f) =>
      f.level !== 'ok' &&
      /\b(settings?|env|variables?)\b.*\b(no value|missing|empty|not set)\b|\bno value\b/i.test(
        f.text,
      ),
  );
}

/** The files of the repo that the facts of a step name, at most twelve. */
export function namedFiles(v: StepView, files: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of v.step.facts)
    for (const p of sourcePlaces(f.source)) {
      const hit = resolvePath(files, p.path);
      if (hit && !out.includes(hit)) out.push(hit);
    }
  return out.slice(0, 12);
}

export function actsFor(v: StepView): Act[] {
  const id = v.step.id;
  const explain: Act = {
    id: 'explain',
    name: id === 'read' ? 'Explain the repo' : 'Explain',
    primary: false,
    engine: false,
  };
  const out: Act[] = [];
  if (id === 'run' && (v.state === 'needs' || !v.step.runnable)) {
    out.push({ id: 'launch', name: 'Write the launch files', primary: true, engine: true });
    out.push({ id: 'cloud', name: 'Set up the local cloud', primary: false, engine: true });
    out.push(explain);
    return out;
  }
  if (id === 'ship' && v.state !== 'pass') {
    out.push({ id: 'deploy', name: 'Write the deploy script', primary: true, engine: true });
    out.push(explain);
    return out;
  }
  if (id === 'prepare' && missingSettings(v)) {
    out.push({ id: 'env', name: 'Write .env.local', primary: true, engine: false });
    out.push({ ...explain, name: 'Explain each setting' });
    return out;
  }
  if (v.state === 'fail') {
    out.push({ id: 'fix', name: 'Fix', primary: true, engine: false });
    out.push(explain);
    return out;
  }
  out.push({ ...explain, primary: true });
  if (id === 'run')
    out.push({ id: 'cloud', name: 'Set up the local cloud', primary: false, engine: true });
  return out;
}

/** The title and the words of the card before you ask. */
export function introFor(v: StepView): { title: string; text: string } {
  const read = 'I read the command, the end of its output and the files that this step names.';
  switch (v.state) {
    case 'fail':
      return {
        title: v.run ? `${v.step.name} failed.` : `${v.step.name} found a problem.`,
        text: `${read} I can find the cause and show the change that fixes it.`,
      };
    case 'needs':
      return v.reason === 'consent'
        ? {
            title: 'This step needs terminals.',
            text: 'Allow terminals for this repo, then run the step. I can explain what it will run.',
          }
        : {
            title: 'This repo cannot start here yet.',
            text: 'I can write the files that start it with everything it talks to: a compose file, its settings and a script that starts them in order.',
          };
    case 'wait':
      return {
        title: v.status.startsWith('Waits')
          ? `Ready when ${v.status.replace('Waits for', 'step')} passes.`
          : 'Ready to run.',
        text: `${read} I can explain what it will do.`,
      };
    case 'running':
      return {
        title: `${v.step.name} runs now.`,
        text: 'I can explain the output while you wait.',
      };
    default:
      return { title: `${v.step.name} passed.`, text: `${read} I can explain what it did.` };
  }
}

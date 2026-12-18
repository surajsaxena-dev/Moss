/**
 * What Gusto says to the assistant, and how it reads the answer. Pure.
 *
 * The assistant reads one step: its command, the tail of its output, and the
 * files that its facts name. It answers in Markdown, in plain words.
 *
 * A question that writes (a fix, the launch files, a setup) lets the assistant
 * work as in the panel: it writes each file with its own tools, and each change
 * waits in the card for Keep or Skip; a command that must run asks first. An
 * assistant with no tool for files gives "File: path" and a fenced block with
 * the whole text instead: the page shows those in the preview. Text from the
 * assistant is data: the views render it as Markdown elements, never as HTML.
 */
import type { Certainty, CloudResource, ProposedFile, Sdk } from './contract.ts';
import { safePath } from './diff.ts';
import type { StepView } from './model.ts';
import { whereOf } from './model.ts';

export type HelpKind = 'explain' | 'fix' | 'write';

/** What the assistant is told about a step. */
export interface StepContext {
  repo: string;
  view: StepView;
  /** The tail of the last output of the step. */
  tail: string;
  /** The other steps in a few words, for the picture of the whole path. */
  path: string[];
  /** The files of the repo that the facts of the step name. */
  files: string[];
}

export function contextOf(
  repo: string,
  views: readonly StepView[],
  n: number,
  files: string[],
): StepContext | null {
  const view = views[n - 1];
  if (!view) return null;
  return {
    repo,
    view,
    tail: (view.run?.tail ?? '').slice(-3500),
    path: views.map((v) => `${v.n}. ${v.step.name}: ${v.status}`),
    files,
  };
}

/** How an answer looks: the card renders Markdown. */
const FORMAT =
  'Format the answer in Markdown: short paragraphs, a numbered list for steps, `code` for names and fenced blocks with their language for code.';

/** A question that writes: the assistant makes the changes with its tools, and each one waits for review. */
const FILE_RULES = [
  'Make the changes with your own tools: write each file in full where it belongs. Each change waits for my review (keep or skip), so write them directly; nothing is saved before I accept it.',
  'If you have no tool for files, give a line "File: <path from the repo root>" and then a fenced block with the complete text of each file instead.',
  'Write a script as a bash file and call it with "bash <path>". Write no secrets: use safe values for this computer. Never touch a real cloud account.',
  'Then say in two or three plain sentences what each file does.',
].join(' ');

/** A question that may run commands: each one asks first. */
const RUN_RULES = [
  'When a command must run, run it with your shell tool: I approve each one before it runs.',
  'Check first (for example `docker info`), stop at the first failure and say in plain words why it failed and what to do.',
].join(' ');

function describe(c: StepContext): string {
  const v = c.view;
  const lines = [
    `Repo: ${c.repo}`,
    `Step ${v.n} of ${c.path.length}: ${v.step.name} (${v.state}: ${v.status})`,
    `What it does: ${v.step.does}`,
  ];
  if (v.step.command) lines.push(`Command: ${v.step.command} (in ${whereOf(v.step)})`);
  if (v.run?.exit !== null && v.run?.exit !== undefined) lines.push(`Exit code: ${v.run.exit}`);
  if (v.step.facts.length > 0)
    lines.push(
      'Facts:',
      ...v.step.facts.map((f) => `- ${f.text}${f.source ? ` (${f.source})` : ''}`),
    );
  lines.push('The path:', ...c.path.map((p) => `- ${p}`));
  if (c.tail.trim()) lines.push('The end of the output:', '```', c.tail.trim(), '```');
  return lines.join('\n');
}

export function explainPrompt(c: StepContext): string {
  return [
    'Explain this step of the launch path of my repo to a person who is new to its tools.',
    'Use short plain English, at most 120 words. Say what the command does, and what the output means when there is one.',
    'Do not change any file and do not run anything.',
    FORMAT,
    '',
    describe(c),
  ].join('\n');
}

/**
 * A question of your own about a step (or about the local cloud), asked in the pane. A follow-up
 * may ask for a change: it goes through the tools and waits for review, as in the panel.
 */
export function askPrompt(
  c: StepContext,
  question: string,
  about = 'this step of the launch path',
): string {
  return [
    `A question about ${about}: ${question.trim().slice(0, 4000)}`,
    'Answer in short plain English. Change a file or run a command only when I ask for it, with your tools: each change waits for my review and each command asks first.',
    FORMAT,
    '',
    describe(c),
  ].join('\n');
}

export function fixPrompt(c: StepContext): string {
  return [
    'This step of the launch path failed or needs a fix. Find the cause from the command, the output and the files that I attached.',
    'Say the cause in two or three plain sentences. If a change to a file fixes it, make the change.',
    FILE_RULES,
    FORMAT,
    '',
    describe(c),
  ].join('\n');
}

/** The launch files for a repo that cannot start here (step 5). */
export function launchFilesPrompt(
  c: StepContext,
  sdks: readonly Sdk[],
  proposal: readonly ProposedFile[],
): string {
  const calls = sdks.length
    ? sdks
        .map((s) => `- ${s.provider}: ${s.services.join(', ') || 'a service'} (${s.file})`)
        .join('\n')
    : '- no cloud service found';
  return [
    'This repo cannot start on this Mac yet. Write the files that start it with everything it talks to:',
    'a compose file named compose.local.yml with the services that it needs (databases in containers, and the local copies of cloud services at a fixed image version, never "latest", with ports bound to 127.0.0.1),',
    'a file .env.local with the addresses of those services and safe values for this computer, and a script scripts/run-local.sh that starts it all in order and then the app.',
    FILE_RULES,
    '',
    'The cloud services that the code calls:',
    calls,
    proposal.length
      ? `A first proposal of Moss, to tailor and not to repeat:\n${proposal.map((f) => `File: ${f.path}\n\`\`\`\n${f.text}\n\`\`\``).join('\n')}`
      : '',
    '',
    describe(c),
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function envPrompt(c: StepContext): string {
  return [
    'Some settings of this repo have no value. Write a file .env.local with a safe value for each setting, for this Mac only:',
    'a local password, a region, names of local resources, and the address of the local cloud when the code calls one. Do not invent real keys.',
    FILE_RULES,
    '',
    describe(c),
  ].join('\n');
}

export function deployPrompt(c: StepContext, proposal: readonly ProposedFile[]): string {
  return [
    'Write the files that ship this repo: a Dockerfile, and a script scripts/deploy.sh with two targets.',
    'The target "local" builds the image, pushes it to the local registry of the local cloud and starts it. The target "real" only prints what a real deploy would run: the script never holds a key of a real cloud account and Moss never runs it.',
    FILE_RULES,
    proposal.length
      ? `A first proposal of Moss, to tailor and not to repeat:\n${proposal.map((f) => `File: ${f.path}\n\`\`\`\n${f.text}\n\`\`\``).join('\n')}`
      : '',
    '',
    describe(c),
  ]
    .filter((l) => l !== '')
    .join('\n');
}

const SURE_WORDS: Record<Certainty, string> = { sure: 'sure', likely: 'likely', guess: 'a guess' };

/** The resources that Moss read in the code, one line each: kind, name, how sure, where. */
function resourceLines(resources: readonly CloudResource[]): string {
  return resources
    .slice(0, 80)
    .map((r) => {
      const where = r.file ? ` at ${r.file}${r.line ? `:${r.line}` : ''}` : '';
      const setting = r.env ? `, setting ${r.env}` : '';
      return `- ${r.service} ${r.kind} ${r.name ?? '(no name found)'}: ${SURE_WORDS[r.sure]}, from ${r.from}${where}${setting}`;
    })
    .join('\n');
}

/**
 * Check the resources that Moss predicted for one cloud: confirm, correct or drop each one, add
 * the missing ones, keep scripts/local-cloud-init.sh and .env.local in step, and make them.
 */
export function resourcesPrompt(
  c: StepContext,
  resources: readonly CloudResource[],
  providerName: string,
  port: number,
  script: ProposedFile | null,
): string {
  return [
    `Check the resources that the code of this repo needs in the local ${providerName} on port ${port}: buckets, queues, topics, tables, secrets.`,
    'Moss read the list below from the infrastructure code, the SDK calls and the settings. For each one, confirm it, correct its name or drop it, and say why in a few words with the file and line. Add each resource that the code needs and the list misses, with its file and line. "(no name found)" is a service in use: find the name in the code or the settings.',
    'Then write scripts/local-cloud-init.sh so that it makes exactly the checked resources against the local endpoint each time it runs, does nothing for a resource that exists, and stays plain POSIX sh, in the style of the script below. Keep .env.local in step: one setting for each resource that the code reads from its settings, with its local name or address.',
    `When the local ${providerName} runs, run \`bash scripts/local-cloud-init.sh\` and say what it made; else say how to run it.`,
    FILE_RULES,
    RUN_RULES,
    FORMAT,
    '',
    resources.length
      ? `The resources that Moss found:\n${resourceLines(resources)}`
      : `Moss found no resource for ${providerName}: look in the code for the ones that it needs.`,
    script
      ? `The script that Moss proposes, to keep or tailor:\nFile: ${script.path}\n\`\`\`sh\n${script.text}\n\`\`\``
      : '',
    '',
    describe(c),
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function teachPrompt(providerName: string, repo: string): string {
  return [
    `Teach me ${providerName} with the local copy that runs on this Mac for the repo ${repo}.`,
    'Use short plain English, at most 150 words: what the main services are for, and how the code talks to the local copy.',
    'Do not change any file and do not run anything.',
    FORMAT,
  ].join('\n');
}

export function examplePrompt(providerName: string, repo: string): string {
  return [
    `Show a short example (about ten lines) in the language of the repo ${repo} that uses ${providerName} through its local copy on this Mac.`,
    'First say in one sentence what it does, then give the code in one fenced block with its language.',
    'Do not change any file and do not run anything.',
    FORMAT,
  ].join('\n');
}

/**
 * Set up the whole local cloud for the repo and start it: the files, the resources that the code
 * expects, the start and a check. Each change waits for review and each command asks first.
 */
export function autoSetupPrompt(
  c: StepContext,
  sdks: readonly Sdk[],
  providerName: string,
  port: number,
  proposal: readonly ProposedFile[],
  canRun: boolean,
  resources: readonly CloudResource[] = [],
): string {
  return [
    `Set up the local ${providerName} for this repo on this Mac and start it, so the app runs against it. Work in this order:`,
    `1. Make sure compose.local.yml has the local ${providerName} at a fixed image version (never "latest") with its port bound to 127.0.0.1:${port}, and .env.local has the addresses that the code reads.`,
    resources.length
      ? '2. Check the resources that Moss found (the list below): confirm, correct or drop each one, add the ones that it misses, and write scripts/local-cloud-init.sh, which makes them against the local endpoint each time it runs and does nothing for a resource that exists.'
      : '2. Find the resources that the code expects (buckets, queues, tables, topics) and write scripts/local-cloud-init.sh, which makes them against the local endpoint each time it runs and does nothing for a resource that exists.',
    canRun
      ? `3. Start it with \`docker compose -f compose.local.yml up -d\`, wait until it answers on port ${port}, then run \`bash scripts/local-cloud-init.sh\`.`
      : '3. Do not run any command: say the two commands that start it and make the resources.',
    '4. End with a short list of what is ready: the address, each resource, and how the app reads them.',
    FILE_RULES,
    canRun ? RUN_RULES : 'Do not run any command.',
    FORMAT,
    '',
    'The cloud services that the code calls:',
    sdks.length
      ? sdks
          .map((s) => `- ${s.provider}: ${s.services.join(', ') || 'a service'} (${s.file})`)
          .join('\n')
      : '- none found: set up a small example resource to learn with',
    resources.length ? `The resources that Moss found:\n${resourceLines(resources)}` : '',
    proposal.length
      ? `The files that Moss proposes, to keep or tailor:\n${proposal.map((f) => `File: ${f.path}\n\`\`\`\n${f.text}\n\`\`\``).join('\n')}`
      : '',
    '',
    describe(c),
  ]
    .filter((l) => l !== '')
    .join('\n');
}

// ---- the answer -----------------------------------------------------------------------------------

const MAX_FILES = 8;
const MAX_FILE = 200_000;

/** A line that names the path of the block under it. */
const NAME_LINE =
  /^\s*(?:#{1,4}\s*)?(?:\*\*)?(?:File|Path)\s*:\s*(?:\*\*)?\s*`?([^`\s*]+)`?\s*(?:\*\*)?\s*$|^\s*(?:#{1,4}\s*)?(?:\*\*)?`([A-Za-z0-9._@+/-]+\.[A-Za-z0-9]+|[A-Za-z0-9._@+/-]*\/[A-Za-z0-9._@+/-]+|Dockerfile|Makefile)`(?:\*\*)?\s*:?\s*$/i;

interface FileBlock {
  /** The first line of the block in the answer: the line with the name, or the opening fence. */
  from: number;
  /** The closing fence. */
  to: number;
  file: ProposedFile;
}

/** The file blocks of an answer: a "File: path" line, then a fenced block. */
function fileBlocks(reply: string): FileBlock[] {
  const lines = reply.split('\n');
  const out: FileBlock[] = [];
  for (let i = 0; i < lines.length && out.length < MAX_FILES; i++) {
    const open = /^(\s*)(`{3,}|~{3,})\s*([^\n]*)$/.exec(lines[i] ?? '');
    if (!open) continue;
    const fence = open[2] ?? '```';
    // The name: a line just before the fence, or a name in its info string ("```bash path=...").
    let name: string | null = null;
    let from = i;
    for (let k = i - 1; k >= Math.max(0, i - 2); k--) {
      const m = NAME_LINE.exec(lines[k] ?? '');
      if (m) {
        name = m[1] ?? m[2] ?? null;
        from = k;
        break;
      }
      if ((lines[k] ?? '').trim() !== '') break;
    }
    name = name ?? /(?:path|file|title)=["']?([^\s"']+)/.exec(open[3] ?? '')?.[1] ?? null;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !(lines[j] ?? '').trim().startsWith(fence))
      body.push(lines[j++] ?? '');
    const to = j;
    i = j;
    const path = name ? safePath(name) : null;
    if (!path) continue;
    const text = `${body.join('\n').replace(/\n+$/, '')}\n`;
    if (text.length > MAX_FILE || out.some((b) => b.file.path === path)) continue;
    out.push({ from, to, file: { path, text, why: '' } });
  }
  return out;
}

export function filesOfReply(reply: string): ProposedFile[] {
  return fileBlocks(reply).map((b) => b.file);
}

/** The words of an answer with its file blocks taken out (the blocks show in the preview). */
export function proseOfReply(reply: string): string {
  const gone = new Set<number>();
  for (const b of fileBlocks(reply)) for (let i = b.from; i <= b.to; i++) gone.add(i);
  return reply
    .split('\n')
    .filter((_, i) => !gone.has(i))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

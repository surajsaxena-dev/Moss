/**
 * What Gusto says to the assistant, and how it reads the answer. Pure.
 *
 * The assistant reads one step: its command, the tail of its output, and the
 * files that its facts name. It answers in plain words. A file that it wants
 * to write comes as "File: path" and a fenced block with the whole text; the
 * page shows these in the preview first. Text from the assistant is data: the
 * views show it as text and never as HTML.
 */
import type { ProposedFile, Sdk } from './contract.ts';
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

const FILE_RULES = [
  'Do not change any file yourself and do not run anything.',
  'For each file that must be written or changed, give a line "File: <path from the repo root>" and then a fenced block with the complete text of the file.',
  'Write a script as a bash file and call it with "bash <path>". Write no secrets: use safe values for this computer.',
  'After the files, say in two or three plain sentences what each file does.',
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
    '',
    describe(c),
  ].join('\n');
}

/** A question of your own about a step. */
export function askPrompt(c: StepContext, question: string): string {
  return [
    `A question about this step of the launch path: ${question.trim().slice(0, 1000)}`,
    'Answer in short plain English. Do not change any file and do not run anything.',
    '',
    describe(c),
  ].join('\n');
}

export function fixPrompt(c: StepContext): string {
  return [
    'This step of the launch path failed or needs a fix. Find the cause from the command, the output and the files that I attached.',
    'Say the cause in two or three plain sentences. If a change to a file fixes it, give the change.',
    FILE_RULES,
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

export function setupScriptPrompt(
  c: StepContext,
  sdks: readonly Sdk[],
  providerName: string,
): string {
  return [
    `The code of this repo calls ${providerName} services. Find the names of the resources that it expects (buckets, queues, tables) in its code.`,
    `Write a short script scripts/local-cloud-init.sh that makes these resources on the local ${providerName} each time it starts. Use the endpoint of the local cloud.`,
    FILE_RULES,
    '',
    sdks.map((s) => `- ${s.provider}: ${s.services.join(', ')} (${s.file})`).join('\n'),
    '',
    describe(c),
  ].join('\n');
}

export function teachPrompt(providerName: string, repo: string): string {
  return [
    `Teach me ${providerName} with the local copy that runs on this Mac for the repo ${repo}.`,
    'Use short plain English, at most 150 words: what the main services are for, and how the code talks to the local copy.',
    'Do not change any file and do not run anything.',
  ].join('\n');
}

export function examplePrompt(providerName: string, repo: string): string {
  return [
    `Show a short example (about ten lines) in the language of the repo ${repo} that uses ${providerName} through its local copy on this Mac.`,
    'Say in one sentence what it does. Do not change any file and do not run anything.',
  ].join('\n');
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

/** The paragraphs of a text, with a fenced block as its own part (shown as code). */
export type Block = { kind: 'p'; text: string } | { kind: 'code'; text: string };

export function blocksOf(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split('\n');
  let para: string[] = [];
  const flush = () => {
    const t = para.join(' ').trim();
    if (t) out.push({ kind: 'p', text: t });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (open) {
      flush();
      const fence = open[1] ?? '```';
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !(lines[j] ?? '').trim().startsWith(fence))
        body.push(lines[j++] ?? '');
      i = j;
      out.push({ kind: 'code', text: body.join('\n') });
    } else if (line.trim() === '') flush();
    else para.push(line.trim());
  }
  flush();
  return out;
}

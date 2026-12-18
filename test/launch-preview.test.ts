/**
 * The preview before anything is written (src/moss/launch/preview.ts and
 * diff.ts), and the words that go to the assistant and come back (prompts.ts).
 * Every file shows first; Save writes with `fs.write`; Cancel writes nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answers,
  argsOf,
  KernelCallError,
  memoryStorage,
  names,
  pause,
  resetKit,
} from './launch-kit.ts';

vi.mock('@engine', async () => (await import('./launch-kit.ts')).engineMock);

(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });

const { answerAsk, useAccess, useAsk } = await import('../src/kernel/access.ts');
const diff = await import('../src/moss/launch/diff.ts');
const preview = await import('../src/moss/launch/preview.ts');
const prompts = await import('../src/moss/launch/prompts.ts');
const { deriveSteps } = await import('../src/moss/launch/model.ts');

const REPO = 'r_abcdefgh';

describe('the lines that a file adds', () => {
  it('counts the lines of a new file', () => {
    const f = diff.previewOf(
      'compose.local.yml',
      'services:\n  db:\n    image: postgres:16.6\n',
      'The services',
      null,
      null,
    );
    expect(f).toMatchObject({ adds: 3, removes: 0, same: false, before: null });
    expect(diff.addsOf(f)).toBe('+3 lines');
    expect(diff.addsOf({ adds: 1, removes: 0, same: false })).toBe('+1 line');
  });

  it('counts what a change adds and takes away, against the file that is there', () => {
    const before = 'a\nb\nc\nd\n';
    const after = 'a\nB\nc\nd\ne\n';
    const f = diff.previewOf('x.txt', after, '', before, 'abc');
    expect(f).toMatchObject({ adds: 2, removes: 1, same: false });
    expect(diff.addsOf(f)).toBe('+2 −1 lines');
    expect(f.lines.map((l) => l.kind + l.text)).toEqual([' a', '-b', '+B', ' c', ' d', '+e']);
  });

  it('knows a file that is there with the same text', () => {
    const f = diff.previewOf('x.txt', 'a\n', '', 'a\n', 'abc');
    expect(f.same).toBe(true);
    expect(diff.addsOf(f)).toBe('No change');
  });

  it('shows the first lines of a new file, and the changed lines with two around them', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const created = diff.previewOf('n.txt', text, '', null, null);
    expect(diff.headOf(created)).toHaveLength(8);
    const changed = diff.previewOf('c.txt', text.replace('line 15', 'LINE 15'), '', text, 'abc');
    const head = diff.headOf(changed);
    expect(head.map((l) => l.text)).toEqual([
      'line 13',
      'line 14',
      'line 15',
      'LINE 15',
      'line 16',
      'line 17',
    ]);
    expect(head.some((l) => l.kind === '-')).toBe(true);
  });

  it('allows a path inside the repo with plain characters only', () => {
    expect(diff.safePath('scripts/run-local.sh')).toBe('scripts/run-local.sh');
    expect(diff.safePath('./.env.local')).toBe('.env.local');
    expect(diff.safePath('../x')).toBeNull();
    expect(diff.safePath('/etc/x')).toBeNull();
    expect(diff.safePath('a/../b')).toBeNull();
    expect(diff.safePath('.git/config')).toBeNull();
    expect(diff.safePath('sub/.GIT/hooks/x')).toBeNull();
    expect(diff.safePath('a b')).toBeNull();
    expect(diff.safePath('dir/')).toBeNull();
  });
});

function setup(files: Record<string, { text: string; sha: string } | 'binary'> = {}) {
  resetKit();
  useAccess.setState({
    repos: { [REPO]: { repoId: REPO, agent: false, write: true, shell: true } },
    asking: {},
  });
  useAsk.setState({ queue: [] });
  preview.cancelPreview();
  answers.set('fs.read', (a) => {
    const f = files[String(a.path)];
    if (!f) throw new KernelCallError('E_NOT_FOUND', 'No such file.');
    if (f === 'binary') return { content: 'AAEC', encoding: 'base64', sha: 'z', truncated: false };
    return { content: f.text, encoding: 'utf8', sha: f.sha, truncated: false };
  });
  answers.set('fs.write', (a) => ({ sha: `sha-of-${String(a.path)}` }));
}

const PROPOSED = [
  {
    path: 'compose.local.yml',
    text: 'services:\n  db:\n    image: postgres:16.6-alpine\n',
    why: 'The services',
  },
  { path: '.env.local', text: 'AWS_REGION=us-east-1\n', why: 'The settings' },
  { path: 'scripts/run-local.sh', text: '#!/bin/bash\nset -e\n', why: 'The start' },
];

describe('a line for .gitignore', () => {
  const line = { text: '.env.local\n', append: true };
  it('goes at the end of the file that is there', () => {
    expect(preview.textFor(line, 'node_modules\ndist')).toBe('node_modules\ndist\n.env.local\n');
    expect(preview.textFor(line, 'node_modules\n')).toBe('node_modules\n.env.local\n');
  });

  it('is not added twice, and makes the file when there is none', () => {
    expect(preview.textFor(line, '.env.local\nbuild\n')).toBe('.env.local\nbuild\n');
    expect(preview.textFor(line, null)).toBe('.env.local\n');
    expect(preview.textFor({ text: 'whole file\n' }, 'old\n')).toBe('whole file\n');
  });
});

describe('the preview sheet', () => {
  beforeEach(() =>
    setup({ '.env.local': { text: 'AWS_REGION=eu-west-1\n', sha: 'a'.repeat(64) } }),
  );

  it('shows every file first and writes nothing', async () => {
    const shown = await preview.openPreview({ repoId: REPO, who: 'assistant', files: PROPOSED });
    expect(shown).toBe(true);
    const s = preview.usePreview.getState();
    expect(s.items.map((f) => [f.path, f.adds, f.removes])).toEqual([
      ['compose.local.yml', 3, 0],
      ['.env.local', 1, 1],
      ['scripts/run-local.sh', 2, 0],
    ]);
    expect(preview.titleOf('assistant', 3)).toBe('The assistant wants to write 3 files');
    expect(preview.titleOf('cloud', 1)).toBe('The local cloud wants to write 1 file');
    expect(preview.titleOf('ship', 2)).toBe('Ship wants to write 2 files');
    expect(names()).not.toContain('fs.write');
  });

  it('Cancel leaves the repo as it was', async () => {
    await preview.openPreview({ repoId: REPO, who: 'cloud', files: PROPOSED });
    preview.cancelPreview();
    expect(preview.usePreview.getState().request).toBeNull();
    expect(names()).not.toContain('fs.write');
  });

  it('Save writes a new file with "create" and a file that is there against its SHA', async () => {
    const saved = vi.fn();
    await preview.openPreview({ repoId: REPO, who: 'assistant', files: PROPOSED, onSaved: saved });
    expect(await preview.savePreview()).toBe(true);
    expect(argsOf('fs.write')).toEqual([
      { repoId: REPO, path: 'compose.local.yml', content: PROPOSED[0]?.text, create: true },
      { repoId: REPO, path: '.env.local', content: PROPOSED[1]?.text, baseSha: 'a'.repeat(64) },
      { repoId: REPO, path: 'scripts/run-local.sh', content: PROPOSED[2]?.text, create: true },
    ]);
    expect(saved).toHaveBeenCalledWith(['compose.local.yml', '.env.local', 'scripts/run-local.sh']);
    expect(preview.usePreview.getState().request).toBeNull();
  });

  it('asks for the consent "write" in the sheet first, and writes nothing when you say no', async () => {
    useAccess.setState({ repos: {}, asking: {} });
    await preview.openPreview({ repoId: REPO, who: 'ship', files: PROPOSED.slice(0, 2) });
    const done = preview.savePreview();
    await pause(10);
    expect(useAsk.getState().queue[0]).toMatchObject({
      scope: 'write',
      why: 'Ship wants to write 2 files.',
    });
    answerAsk(REPO, 'write', false);
    expect(await done).toBe(false);
    expect(names()).not.toContain('fs.write');
    expect(preview.usePreview.getState().error).toBe(
      'Changes are not allowed in this repo. Nothing was written.',
    );
    expect(preview.usePreview.getState().request).not.toBeNull();
  });

  it('stops at the first file that fails, says how far it came, and goes on from there', async () => {
    let n = 0;
    answers.set('fs.write', (a) => {
      if (++n === 2)
        throw new KernelCallError(
          'E_CONFLICT',
          'The file ".env.local" changed on disk after you opened it.',
        );
      return { sha: `s-${String(a.path)}` };
    });
    await preview.openPreview({ repoId: REPO, who: 'assistant', files: PROPOSED });
    expect(await preview.savePreview()).toBe(false);
    const s = preview.usePreview.getState();
    expect(s.error).toContain('Moss wrote 1 of 3 files.');
    expect(s.error).toContain('.env.local');
    expect(s.saved).toEqual(['compose.local.yml']);
    // The second try writes the two that are left.
    expect(await preview.savePreview()).toBe(true);
    expect(argsOf('fs.write').map((a) => a.path)).toEqual([
      'compose.local.yml',
      '.env.local',
      '.env.local',
      'scripts/run-local.sh',
    ]);
  });

  it('leaves out a path outside the repo and a file that is not text', async () => {
    setup({ 'logo.png': 'binary' });
    await preview.openPreview({
      repoId: REPO,
      who: 'assistant',
      files: [
        { path: '../outside.txt', text: 'x', why: '' },
        { path: 'logo.png', text: 'x', why: '' },
        { path: 'ok.txt', text: 'x\n', why: '' },
      ],
    });
    const s = preview.usePreview.getState();
    expect(s.items.map((f) => f.path)).toEqual(['ok.txt']);
    expect(s.skipped.map((x) => x.path)).toEqual(['../outside.txt', 'logo.png']);
  });

  it('does not rewrite a file that is there with the same text', async () => {
    setup({ 'same.txt': { text: 'a\n', sha: 'b'.repeat(64) } });
    await preview.openPreview({
      repoId: REPO,
      who: 'assistant',
      files: [{ path: 'same.txt', text: 'a\n', why: '' }],
    });
    expect(await preview.savePreview()).toBe(true);
    expect(names()).not.toContain('fs.write');
  });

  it('shows nothing when there is nothing to write', async () => {
    expect(await preview.openPreview({ repoId: REPO, who: 'assistant', files: [] })).toBe(false);
  });
});

describe('the words of the assistant', () => {
  const reply = [
    'Your code calls S3 and SQS, so the local cloud needs both.',
    '',
    'File: compose.local.yml',
    '```yaml',
    'services:',
    '  aws:',
    '    image: floci/floci:2.4.0',
    '```',
    '',
    '**File: `scripts/run-local.sh`**',
    '```bash',
    '#!/bin/bash',
    'docker compose -f compose.local.yml up -d',
    '```',
    '',
    'The compose file starts the local AWS. The script starts it all.',
  ].join('\n');

  it('reads each file that the answer gives', () => {
    expect(prompts.filesOfReply(reply)).toEqual([
      {
        path: 'compose.local.yml',
        text: 'services:\n  aws:\n    image: floci/floci:2.4.0\n',
        why: '',
      },
      {
        path: 'scripts/run-local.sh',
        text: '#!/bin/bash\ndocker compose -f compose.local.yml up -d\n',
        why: '',
      },
    ]);
  });

  it('takes a path from the info of a fence, and never one outside the repo', () => {
    const r = [
      '```bash path=scripts/a.sh',
      'echo a',
      '```',
      'File: ../evil.sh',
      '```',
      'x',
      '```',
    ].join('\n');
    expect(prompts.filesOfReply(r).map((f) => f.path)).toEqual(['scripts/a.sh']);
    expect(prompts.filesOfReply('Just words, no file.')).toEqual([]);
    // A block with no name is code to read, not a file to write.
    expect(prompts.filesOfReply('```js\nconsole.log(1)\n```')).toEqual([]);
  });

  it('keeps the words and leaves the files for the preview', () => {
    const words = prompts.proseOfReply(reply);
    expect(words).toBe(
      'Your code calls S3 and SQS, so the local cloud needs both.\n\nThe compose file starts the local AWS. The script starts it all.',
    );
  });

  it('tells the assistant the command, the end of the output and the files of the step', () => {
    const steps = [
      {
        id: 'test',
        name: 'Test',
        does: 'Runs the tests.',
        command: './mvnw test',
        cwd: '',
        needs: ['shell' as const],
        facts: [
          {
            text: 'RefundServiceTest failed',
            source: 'RefundService.java:42',
            level: 'bad' as const,
          },
        ],
        why: 'Why.',
        runnable: true,
        taskId: null,
      },
    ];
    const views = deriveSteps(
      steps,
      [
        {
          id: 'r',
          n: 2,
          stepId: 'test',
          at: 1,
          ms: 38_000,
          state: 'fail',
          exit: 1,
          tail: 'expected: 25.00\nbut was: -25.00',
          parts: [],
          termId: null,
          ports: [],
        },
      ],
      { shell: true, write: true },
    );
    const ctx = prompts.contextOf('orders-service', views, 1, ['src/RefundService.java']);
    if (!ctx) throw new Error('no context');
    const fix = prompts.fixPrompt(ctx);
    expect(fix).toContain('Command: ./mvnw test (in the repo folder)');
    expect(fix).toContain('Exit code: 1');
    expect(fix).toContain('but was: -25.00');
    expect(fix).toContain('RefundService.java:42');
    // The change is made with the tools of the assistant and waits for review: nothing is saved before.
    expect(fix).toContain('Each change waits for my review');
    expect(fix).not.toContain('Do not change any file yourself');
    expect(ctx.files).toEqual(['src/RefundService.java']);
    expect(prompts.explainPrompt(ctx)).toContain('Do not change any file and do not run anything.');
    expect(prompts.askPrompt(ctx, '  why negative?  ')).toContain('why negative?');

    // The check of the resources carries the list of Moss, how sure it is and where each one is.
    const found = [
      {
        provider: 'aws' as const,
        service: 'SQS',
        kind: 'queue',
        name: 'refunds',
        from: 'env',
        file: 'src/main/resources/application.yml',
        line: 7,
        sure: 'guess' as const,
        places: 1,
        env: 'REFUNDS_QUEUE_URL',
        make: true,
      },
      {
        provider: 'aws' as const,
        service: 'S3',
        kind: 'bucket',
        name: null,
        from: 'sdk',
        file: 'pom.xml',
        line: null,
        sure: 'guess' as const,
        places: 1,
        env: null,
        make: false,
      },
    ];
    const script = {
      path: 'scripts/local-cloud-init.sh',
      text: 'create \'SQS queue refunds\' GET "$aws/?Action=CreateQueue&QueueName=refunds"',
      why: 'Makes the resources',
    };
    const check = prompts.resourcesPrompt(ctx, found, 'AWS', 4566, script);
    expect(check).toContain(
      '- SQS queue refunds: a guess, from env at src/main/resources/application.yml:7, setting REFUNDS_QUEUE_URL',
    );
    expect(check).toContain('- S3 bucket (no name found): a guess, from sdk at pom.xml');
    expect(check).toContain('File: scripts/local-cloud-init.sh');
    expect(check).toContain('bash scripts/local-cloud-init.sh');
    expect(check).toContain('Each change waits for my review');
    expect(prompts.resourcesPrompt(ctx, [], 'Azure', 4577, null)).toContain(
      'Moss found no resource for Azure',
    );
    const auto = prompts.autoSetupPrompt(ctx, [], 'AWS', 4566, [], true, found);
    expect(auto).toContain('Check the resources that Moss found');
    expect(auto).toContain('- SQS queue refunds: a guess');
    expect(prompts.autoSetupPrompt(ctx, [], 'AWS', 4566, [], true)).toContain(
      '2. Find the resources that the code expects',
    );
  });
});

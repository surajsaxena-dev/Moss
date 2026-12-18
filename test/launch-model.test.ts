/**
 * The step model of Gusto's launch path (src/moss/launch/model.ts): the plan
 * that Enigma gives, the five states of a step, the words of the main button,
 * the thread, the run strip, and the places that a source names. No browser.
 */
import { describe, expect, it } from 'vitest';
import { actsFor, introFor, namedFiles } from '../src/moss/launch/acts.ts';
import { levelOf, type PlanStep, readPlan } from '../src/moss/launch/contract.ts';
import { helperState } from '../src/moss/launch/helperstate.ts';
import {
  ago,
  deriveSteps,
  failedCount,
  firstOpen,
  lastRunAt,
  links,
  localOnly,
  passed,
  type RunRecord,
  resolvePath,
  runLabel,
  sourcePlaces,
  stateWords,
  stripOf,
  when,
  whereOf,
  wireOf,
} from '../src/moss/launch/model.ts';
import { clean, PhaseTracker, phaseOf, redact, secs, tailOf } from '../src/moss/launch/phases.ts';

const ok = { shell: true, write: true };

function step(id: string, over: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    name: id[0]?.toUpperCase() + id.slice(1),
    does: `Does ${id}.`,
    command: null,
    cwd: '',
    needs: [],
    facts: [],
    why: 'Because.',
    runnable: true,
    taskId: null,
    ...over,
  };
}

/** The six steps of a Java repo, as the engine gives them. */
const PLAN: PlanStep[] = [
  step('read', {
    facts: [
      { text: 'Java 21', source: 'pom.xml', level: 'ok' },
      { text: 'Builds with Maven', source: 'mvnw', level: 'ok' },
    ],
  }),
  step('prepare', {
    facts: [
      { text: 'JDK 21.0.5 found', source: 'java -version', level: 'ok' },
      { text: '3 settings have no value yet: DB_PASSWORD', source: '.env.example', level: 'note' },
    ],
  }),
  step('build', { command: './mvnw -q -DskipTests package', needs: ['shell'] }),
  step('test', { command: './mvnw test', needs: ['shell'] }),
  step('run', { command: null, runnable: false }),
  step('ship', { command: 'scripts/deploy.sh --target local', needs: ['shell'] }),
];

function run(stepId: string, over: Partial<RunRecord> = {}): RunRecord {
  return {
    id: `${stepId}-1`,
    n: 1,
    stepId,
    at: 1_000_000,
    ms: 41_000,
    state: 'pass',
    exit: 0,
    tail: '',
    parts: [],
    termId: null,
    ports: [],
    ...over,
  };
}

describe('the plan that Enigma gives', () => {
  it('reads six steps with their facts, and gives each missing field a safe value', () => {
    const plan = readPlan({
      steps: [
        {
          id: 'build',
          name: 'Build',
          does: 'Builds.',
          command: './mvnw package',
          cwd: '',
          needs: ['shell', 'bogus'],
          facts: [
            { text: 'Makes the jar', source: 'target/app.jar', level: 'good' },
            { text: '', source: 'x', level: 'ok' },
            { text: 'Broken', level: 'error' },
          ],
          why: 'Why.',
          runnable: true,
        },
        { name: 'Odd' },
        { nope: true },
      ],
    });
    expect(plan?.steps.map((s) => s.name)).toEqual(['Build', 'Odd']);
    const build = plan?.steps[0];
    expect(build?.needs).toEqual(['shell']);
    expect(build?.facts).toEqual([
      { text: 'Makes the jar', source: 'target/app.jar', level: 'ok' },
      { text: 'Broken', source: '', level: 'bad' },
    ]);
    const odd = plan?.steps[1];
    expect(odd).toMatchObject({ id: 'step-2', command: null, runnable: true, facts: [] });
  });

  it('gives no plan for an answer with no step', () => {
    expect(readPlan({})).toBeNull();
    expect(readPlan(null)).toBeNull();
    expect(readPlan({ steps: [{ nothing: 1 }] })).toBeNull();
  });

  it('maps the words of a level to the four that the page draws', () => {
    expect(levelOf('warning')).toBe('note');
    expect(levelOf('fail')).toBe('bad');
    expect(levelOf('passed')).toBe('ok');
    expect(levelOf('whatever')).toBe('dim');
    expect(levelOf(7)).toBe('dim');
  });
});

describe('the state of a step', () => {
  it('on a fresh repo: Read and Prepare pass, Build waits ready, the rest wait or need you', () => {
    const v = deriveSteps(PLAN, [], ok);
    expect(v.map((x) => x.state)).toEqual(['pass', 'pass', 'wait', 'wait', 'needs', 'wait']);
    expect(v[0]?.status).toBe('Java 21 · Builds with Maven');
    expect(v[1]?.status).toBe('Tools ready');
    expect(v[2]?.status).toBe('Not run yet');
    expect(v[3]?.status).toBe('Waits for step 3');
    expect(v[4]).toMatchObject({ state: 'needs', status: 'Not set up yet', reason: 'nothing' });
    expect(v[5]?.status).toBe('Waits for step 5');
  });

  it('Prepare that has a command (the packages are not installed) is a step to run, and Build waits for it', () => {
    const plan = PLAN.map((s) =>
      s.id === 'prepare'
        ? { ...s, command: 'npm install', needs: ['shell' as const], taskId: 'install::deps' }
        : s,
    );
    const v = deriveSteps(plan, [], ok);
    expect(v[0]?.state).toBe('pass');
    expect(v[1]).toMatchObject({ state: 'wait', status: 'Not run yet' });
    expect(v[2]).toMatchObject({ state: 'wait', status: 'Waits for step 2' });
    expect(runLabel(v)).toEqual({ label: 'Run from step 2', from: 2 });
  });

  it('a run decides: passed with its time, failed with a count or an exit code', () => {
    const runs = [
      run('test', {
        n: 2,
        state: 'fail',
        exit: 1,
        ms: 38_000,
        tail: 'Tests run: 39, Failures: 1\n1 failed',
      }),
      run('build', { ms: 41_200 }),
    ];
    const v = deriveSteps(PLAN, runs, ok);
    expect(v[2]).toMatchObject({ state: 'pass', status: 'Passed in 41 s' });
    expect(v[3]).toMatchObject({ state: 'fail', status: '1 failed' });
    // A failure with no count says its exit code.
    const plain = deriveSteps(PLAN, [run('build', { state: 'fail', exit: 2, tail: 'boom' })], ok);
    expect(plain[2]?.status).toBe('Failed · exit 2');
    // The step after a failed one waits for it.
    expect(plain[3]?.status).toBe('Waits for step 3');
  });

  it('a step that runs is running, and is up when a port listens', () => {
    const v = deriveSteps(PLAN, [run('build', { state: 'running', ms: null })], ok);
    expect(v[2]).toMatchObject({ state: 'running', status: 'Running', up: false });
    const up = deriveSteps(PLAN, [run('build', { state: 'running', ms: null, ports: [8080] })], ok);
    expect(up[2]).toMatchObject({ state: 'pass', status: 'Running on :8080', up: true });
  });

  it('a step that needs terminals says so when the repo has not allowed them', () => {
    const v = deriveSteps(PLAN, [], { shell: false, write: false });
    expect(v[2]).toMatchObject({ state: 'needs', status: 'Needs terminals', reason: 'consent' });
    // The step after it waits for it, as before.
    expect(v[3]?.state).toBe('wait');
  });

  it('a step that only reads fails when a fact is bad', () => {
    const bad: PlanStep[] = [
      step('read', { facts: [{ text: 'No build file found', source: '', level: 'bad' }] }),
      ...PLAN.slice(1),
    ];
    const v = deriveSteps(bad, [], ok);
    expect(v[0]).toMatchObject({ state: 'fail', status: 'No build file found' });
    expect(v[1]?.state).toBe('pass');
  });

  it('a stopped run is not a pass: the step is ready again', () => {
    const v = deriveSteps(PLAN, [run('build', { state: 'stopped', exit: null })], ok);
    expect(v[2]).toMatchObject({ state: 'wait', status: 'Stopped' });
  });

  it('counts the steps that pass and names the first open one', () => {
    const v = deriveSteps(PLAN, [run('build'), run('test', { n: 2 })], ok);
    expect(passed(v)).toBe(4);
    expect(firstOpen(v)?.step.id).toBe('run');
  });
});

describe('the main button', () => {
  it('says "Run from step N" from the first step that does not pass', () => {
    const v = deriveSteps(PLAN, [run('build')], ok);
    expect(runLabel(v)).toEqual({ label: 'Run from step 4', from: 4 });
  });

  it('says "Run all steps" when the first step is open, or all pass', () => {
    const bad: PlanStep[] = [
      step('read', { facts: [{ text: 'Nothing', source: '', level: 'bad' }] }),
      ...PLAN.slice(1),
    ];
    expect(runLabel(deriveSteps(bad, [], ok))).toEqual({ label: 'Run all steps', from: 1 });
    const all = PLAN.map((s) => step(s.id));
    expect(runLabel(deriveSteps(all, [], ok))).toEqual({ label: 'Run all steps', from: 1 });
  });
});

describe('the thread and the run strip', () => {
  it('joins a step that passes to the next with a solid line, and the rest with a dashed one', () => {
    const v = deriveSteps(PLAN, [run('build')], ok);
    const l = links(v);
    expect(l[0]).toEqual({ left: 'none', right: 'solid' });
    expect(l[2]).toEqual({ left: 'solid', right: 'solid' });
    expect(l[3]).toEqual({ left: 'solid', right: 'dashed' });
    expect(l[5]).toEqual({ left: 'dashed', right: 'none' });
  });

  it('draws the wires of the canvas by state: light into a step that runs, red after a failure', () => {
    const v = deriveSteps(PLAN, [run('build')], ok);
    const [read, prepare, build, test] = v as [
      (typeof v)[0],
      (typeof v)[0],
      (typeof v)[0],
      (typeof v)[0],
    ];
    expect(wireOf(prepare, build)).toBe('pass');
    expect(wireOf(build, test)).toBe('pass');
    expect(wireOf(read, { ...prepare, state: 'running' })).toBe('run');
    expect(wireOf({ ...build, state: 'fail' }, test)).toBe('fail');
    expect(wireOf({ ...build, state: 'wait' }, test)).toBe('wait');
    // A color never says a state alone: each one has its words.
    expect(['pass', 'fail', 'needs', 'wait', 'running'].map((s) => stateWords(s as never))).toEqual(
      ['passed', 'failed', 'needs you', 'waiting', 'running'],
    );
  });

  it('tells where the last launch run stopped', () => {
    const runs = [
      run('test', { n: 12, at: 1_060_000, ms: 38_000, state: 'fail', exit: 1 }),
      run('build', { n: 12, at: 1_000_000, ms: 41_000 }),
      run('build', { n: 11, at: 100, ms: 9000, state: 'fail', exit: 1 }),
    ];
    const strip = stripOf(deriveSteps(PLAN, runs, ok), runs);
    expect(strip?.n).toBe(12);
    expect(strip?.text).toBe('Stopped at step 4 of 6 · 1 min 38 s');
    expect(strip?.segments).toEqual(['none', 'none', 'pass', 'fail', 'none', 'none']);
    expect(strip?.open).toBe(4);
  });

  it('has no strip before the first run, and counts a finished run', () => {
    expect(stripOf(deriveSteps(PLAN, [], ok), [])).toBeNull();
    const runs = PLAN.map((s, i) => run(s.id, { n: 3, at: 1000 + i * 1000, ms: 900 }));
    const text = stripOf(deriveSteps(PLAN, runs, ok), runs)?.text;
    expect(text).toBe('All 6 steps passed · 5.9 s');
  });

  it('knows when the last run ended', () => {
    expect(lastRunAt([])).toBeNull();
    expect(lastRunAt([run('build', { at: 10, ms: 5 }), run('test', { at: 100, ms: 50 })])).toBe(
      150,
    );
  });

  it('says a time in a few words', () => {
    const now = new Date(2026, 5, 10, 12, 0, 0).getTime();
    expect(ago(now, now - 10_000)).toBe('Just now');
    expect(ago(now, now - 2 * 60_000)).toBe('2 min ago');
    expect(ago(now, now - 3 * 3600_000)).toBe('3 h ago');
    expect(when(now, new Date(2026, 5, 10, 9, 41).getTime())).toBe('Today 09:41');
    expect(when(now, new Date(2026, 5, 9, 18, 2).getTime())).toBe('Yesterday 18:02');
    expect(when(now, new Date(2026, 4, 30, 8, 5).getTime())).toBe('30 May 08:05');
    expect(secs(400)).toBe('0.4 s');
    expect(secs(41_200)).toBe('41 s');
    expect(secs(102_000)).toBe('1 min 42 s');
  });
});

describe('where a step runs, and what runs', () => {
  it('names the folder of a step', () => {
    expect(whereOf(step('build'))).toBe('the repo folder');
    expect(whereOf(step('build', { cwd: './' }))).toBe('the repo folder');
    expect(whereOf(step('build', { cwd: 'services/api/' }))).toBe('services/api');
  });

  it('runs Ship on the local cloud only', () => {
    expect(localOnly(step('ship', { command: 'scripts/deploy.sh --target local' }))).toBe(true);
    expect(localOnly(step('ship', { command: 'scripts/deploy.sh --target=local' }))).toBe(true);
    expect(localOnly(step('ship', { command: 'scripts/deploy.sh --target real' }))).toBe(false);
    expect(localOnly(step('ship', { command: 'scripts/deploy.sh --target production' }))).toBe(
      false,
    );
    expect(localOnly(step('ship', { command: 'kubectl apply -f prod.yaml' }))).toBe(false);
    expect(localOnly(step('ship', { command: 'scripts/deploy.sh' }))).toBe(false);
    // Another step is not Ship.
    expect(localOnly(step('build', { command: 'make prod' }))).toBe(true);
  });

  it('counts failures in an output', () => {
    expect(failedCount('Tests: 3 failed, 10 passed')).toBe(3);
    expect(failedCount('Tests run: 39, Failures: 2')).toBe(2);
    expect(failedCount('all fine')).toBeNull();
    expect(failedCount('0 failed')).toBeNull();
  });
});

describe('the places that a source names', () => {
  it('reads a file, a line, and a list of files', () => {
    expect(sourcePlaces('RefundService.java:42')).toEqual([
      { path: 'RefundService.java', line: 42 },
    ]);
    expect(sourcePlaces('application.yml, pom.xml')).toEqual([
      { path: 'application.yml', line: null },
      { path: 'pom.xml', line: null },
    ]);
    expect(sourcePlaces('mvnw')).toEqual([{ path: 'mvnw', line: null }]);
    // A command and a file with a dot between them: the file is a place, the command is not.
    expect(sourcePlaces('node --version · package.json')).toEqual([
      { path: 'package.json', line: null },
    ]);
  });

  it('leaves out a command, a word with spaces and a path outside the repo', () => {
    expect(sourcePlaces('java -version')).toEqual([]);
    expect(sourcePlaces('JUnit 5')).toEqual([]);
    expect(sourcePlaces('../secret.txt')).toEqual([]);
    expect(sourcePlaces('/etc/passwd')).toEqual([]);
  });

  it('finds the file in the repo: the exact path, or the one file that ends with it', () => {
    const files = ['pom.xml', 'src/main/java/app/RefundService.java', 'a/Dup.java', 'b/Dup.java'];
    expect(resolvePath(files, 'pom.xml')).toBe('pom.xml');
    expect(resolvePath(files, 'RefundService.java')).toBe('src/main/java/app/RefundService.java');
    expect(resolvePath(files, 'Dup.java')).toBeNull();
    expect(resolvePath(files, 'nope.txt')).toBeNull();
  });

  it('names the files of a step for the assistant', () => {
    const v = deriveSteps(PLAN, [], ok)[0];
    if (!v) throw new Error('no view');
    expect(namedFiles(v, ['pom.xml', 'mvnw', 'other'])).toEqual(['pom.xml', 'mvnw']);
  });
});

describe('what the assistant card offers', () => {
  const views = deriveSteps(
    PLAN,
    [run('build'), run('test', { n: 2, state: 'fail', exit: 1 })],
    ok,
  );
  const by = (n: number) => {
    const v = views[n - 1];
    if (!v) throw new Error('no view');
    return v;
  };

  it('offers Fix for a failed step, with Explain beside it', () => {
    expect(actsFor(by(4)).map((a) => [a.id, a.primary])).toEqual([
      ['fix', true],
      ['explain', false],
    ]);
    expect(introFor(by(4)).title).toBe('Test failed.');
  });

  it('offers the launch files when the repo cannot start, and they work with no assistant', () => {
    const acts = actsFor(by(5));
    expect(acts[0]).toMatchObject({ id: 'launch', primary: true, engine: true });
    expect(acts.map((a) => a.id)).toContain('cloud');
    expect(introFor(by(5)).title).toBe('This repo cannot start here yet.');
  });

  it('offers a deploy script for Ship, and the settings for Prepare', () => {
    expect(actsFor(by(6))[0]).toMatchObject({ id: 'deploy', engine: true });
    expect(actsFor(by(2))[0]).toMatchObject({ id: 'env', name: 'Write .env.local' });
    expect(actsFor(by(1))[0]).toMatchObject({
      id: 'explain',
      name: 'Explain the repo',
      primary: true,
    });
  });
});

describe('whether an assistant can answer', () => {
  const signed = {
    id: 'claude',
    installed: true,
    profiles: [{ auth: { signedIn: true }, hasKey: false }],
  };
  it('is ready with a provider that is installed and signed in', () => {
    expect(helperState([signed], null, 'claude')).toMatchObject({ kind: 'ready', name: 'Claude' });
  });

  it('says plainly why it is not there', () => {
    expect(helperState(null, null, 'claude')).toEqual({ kind: 'checking' });
    expect(
      helperState(null, { message: 'The kernel of Moss has no assistant panels yet.' }, 'claude'),
    ).toEqual({
      kind: 'unavailable',
      why: 'The kernel of Moss has no assistant panels yet.',
    });
    expect(helperState([{ ...signed, installed: false }], null, 'claude')).toEqual({
      kind: 'unavailable',
      why: 'No assistant program is installed on this Mac.',
    });
    expect(
      helperState(
        [{ ...signed, profiles: [{ auth: { signedIn: false }, hasKey: false }] }],
        null,
        'claude',
      ),
    ).toEqual({ kind: 'unavailable', why: 'No assistant is signed in on this Mac.' });
  });
});

describe('the output of a run', () => {
  it('cleans colors and carriage returns', () => {
    expect(clean('\u001b[32mok\u001b[0m\nprogress 10%\rprogress 100%\n')).toBe(
      'ok\nprogress 100%\n',
    );
  });

  it('cleans the marks that a shell writes, and keeps a long path as it is', () => {
    expect(clean('\u001b]133;A\u0007prompt\u001b]633;E;ls\u001b\\\u001b[?2004h ok\u001b(B')).toBe(
      'prompt ok',
    );
    const path =
      '/private/var/folders/ph/y2jj1tq579s5c4yjf4k1dqcc0000gr/T/moss-e2e-launch-751S7H/orders-node/test/orders.test.js';
    expect(redact(`at ${path}:4:37`)).toBe(`at ${path}:4:37`);
    expect(redact('key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY12')).toBe('key ••••••');
  });

  it('keeps the tail from the start of a line', () => {
    const text = 'one\ntwo\nthree\nfour';
    expect(tailOf(text, 100)).toBe(text);
    expect(tailOf(text, 10)).toBe('four');
  });

  it('takes secrets out before anything is saved', () => {
    const out = redact(
      'DB_PASSWORD=hunter2\nAPI_KEY: abc123\nAuthorization: Bearer abcdefghijklmnop12345\nkey AKIAABCDEFGHIJKLMNOP\nplain=1',
    );
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('abcdefghijklmnop12345');
    expect(out).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(out).toContain('plain=1');
    expect(out).toContain('DB_PASSWORD=••••••');
  });

  it('finds the parts that a build tool and a test runner name', () => {
    expect(
      phaseOf('[INFO] --- maven-compiler-plugin:3.11.0:compile (default-compile) @ app ---'),
    ).toBe('Compile');
    expect(phaseOf('[INFO] --- maven-surefire-plugin:3.1.2:test (default-test) @ app ---')).toBe(
      'Run the tests',
    );
    expect(phaseOf('> Task :compileJava')).toBe('Compile java');
    expect(phaseOf('> orders@1.0.0 build')).toBe('Build');
    expect(phaseOf(' ✓ src/orders.test.ts (12 tests) 15ms')).toBe('orders.test.ts');
    expect(phaseOf('   Compiling serde v1.0')).toBe('Compile');
    expect(phaseOf('just a line')).toBeNull();
  });

  it('turns the output into bars, with the time of each part', () => {
    const t = new PhaseTracker(1000);
    t.feed(
      '[INFO] --- maven-resources-plugin:3.3.1:resources (default-resources) @ app ---\n',
      1000,
    );
    t.feed('[INFO] --- maven-compiler-plugin:3.11.0:compile (default-compile) @ app ---\n', 19_000);
    t.feed(
      '[INFO] --- maven-surefire-plugin:3.1.2:test (default-test) @ app ---\nFAIL RefundServiceTest\n',
      34_000,
    );
    const parts = t.parts(41_000, true, 'Build');
    expect(parts.map((p) => p.name)).toEqual(['Get the files', 'Compile', 'Run the tests']);
    expect(parts.map((p) => p.ok)).toEqual([true, true, false]);
    expect(parts[1]).toMatchObject({ from: 18_000, to: 33_000 });
    expect(t.output()).toContain('FAIL RefundServiceTest');
  });

  it('makes one bar for a run with no parts, named for the step', () => {
    const t = new PhaseTracker(0);
    t.feed('hello\n', 10);
    expect(t.parts(500, false, 'Run the tests')).toEqual([
      { name: 'Run the tests', from: 0, to: 500, ok: true },
    ]);
    expect(t.parts(500, true, 'Run the tests')[0]?.ok).toBe(false);
  });
});

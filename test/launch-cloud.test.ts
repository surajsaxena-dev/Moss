/**
 * The local cloud of Gusto (src/moss/launch/cloud.ts): the four emulators,
 * what the code calls, the files that Moss writes, Start and Stop through
 * docker compose in a task terminal, the console, and the toggle for services
 * that run their own containers (off until you turn it on, asked again at the
 * start). A fake engine answers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answers,
  argsOf,
  emit,
  KernelCallError,
  memoryStorage,
  names,
  openUrl,
  pause,
  resetKit,
} from './launch-kit.ts';

vi.mock('@engine', async () => (await import('./launch-kit.ts')).engineMock);

(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });

const { useAccess } = await import('../src/kernel/access.ts');
const cloud = await import('../src/moss/launch/cloud.ts');
const preview = await import('../src/moss/launch/preview.ts');
const contract = await import('../src/moss/launch/contract.ts');

const REPO = 'r_abcdefgh';

/** What `cloud.detect` gives: each cloud with its SDKs, and its services with the file that shows each. */
const DETECT = {
  providers: [
    {
      provider: 'aws',
      label: 'AWS',
      sdks: [{ name: 'software.amazon.awssdk:s3', file: 'pom.xml' }],
      services: [
        { name: 'S3', file: 'src/main/java/app/ReceiptStore.java' },
        { name: 'SQS', file: 'src/main/java/app/RefundEvents.java' },
      ],
      files: ['pom.xml', 'src/main/java/app/ReceiptStore.java'],
    },
  ],
};

/** What `cloud.status` gives: each emulator, with its console address and whether it runs. */
const STATUS = {
  engine: { kind: 'docker', version: '29.0.1', message: null },
  providers: [
    {
      provider: 'aws',
      port: 4566,
      console: 'http://localhost:4566/_floci/ui',
      hasConsole: true,
      running: true,
      state: 'running',
    },
    {
      provider: 'azure',
      port: 4577,
      console: 'http://localhost:4577/_floci/ui',
      hasConsole: true,
      running: false,
      state: null,
    },
    {
      provider: 'gcp',
      port: 4588,
      console: 'http://localhost:4588/_floci/ui',
      hasConsole: false,
      running: false,
      state: null,
    },
  ],
};

let term = 0;
/** `docker compose` answers: it exits with `exit` after its output. */
function compose(exit: number, out = 'Container aws-1  Started\r\n') {
  answers.set('containers.compose.run', () => {
    const id = `t_${(++term).toString().padStart(8, '0')}`;
    setTimeout(() => {
      emit('term.data', { id, seq: 1, data: out });
      emit('term.exit', { id, repoId: REPO, exitCode: exit, kind: 'task' });
    }, 5);
    return { terminal: { id }, scrollback: '', seq: 0 };
  });
}

function setup(files = [{ path: 'compose.local.yml', services: ['aws'] }]) {
  resetKit();
  cloud.useCloud.setState({ byRepo: {}, front: {}, heavy: {}, asking: {}, deploy: {} });
  useAccess.setState({
    repos: { [REPO]: { repoId: REPO, agent: false, write: true, shell: true } },
    asking: {},
  });
  answers.set('cloud.detect', () => DETECT);
  answers.set('cloud.status', () => STATUS);
  answers.set('containers.compose', () => ({ files, engine: 'docker' }));
  answers.set('cloud.files', (a) => ({
    files: [
      {
        path: 'compose.local.yml',
        text: `services:\n  aws:\n    heavy: ${String(a.heavy)}\n`,
        why: 'The emulators',
        explain: ['services: lists what the container engine starts.'],
        exists: false,
      },
      {
        path: '.env.local',
        text: 'AWS_ENDPOINT_URL=http://localhost:4566\n',
        why: 'The addresses',
        explain: ['AWS_ENDPOINT_URL sends every AWS call of your code to this Mac.'],
        exists: false,
      },
    ],
    gitignore: {
      file: '.gitignore',
      line: '.env.local',
      needed: true,
      why: 'Add .env.local to .gitignore.',
    },
  }));
  answers.set('term.close', () => ({}));
}

const entry = () => cloud.useCloud.getState().byRepo[REPO];

describe('the four clouds', () => {
  it('have the ports, the services and the images of the board', () => {
    expect(cloud.PROVIDERS.map((p) => [p.id, p.name, p.emulator, p.port])).toEqual([
      ['aws', 'AWS', 'Local AWS', 4566],
      ['azure', 'Azure', 'Local Azure', 4577],
      ['gcp', 'Google Cloud', 'Local Google Cloud', 4588],
      ['oci', 'Oracle Cloud', 'Local Oracle Cloud', 4599],
    ]);
    for (const p of cloud.PROVIDERS) {
      // The versions come from the engine: nothing in the table pins an image.
      expect(JSON.stringify(p)).not.toMatch(/image:|floci\//);
      expect(p.learn).toHaveLength(3);
    }
  });

  it('show an example of the compose file only from the image that the engine pins', () => {
    const aws = cloud.providerDef('aws');
    const status = {
      id: 'aws' as const,
      state: 'stopped' as const,
      console: null,
      hasConsole: true,
      port: 4566,
      image: 'floci/floci:2.7.0',
    };
    expect(cloud.sampleCompose(aws, status)).toBe(
      'services:\n  aws:\n    image: floci/floci:2.7.0\n    ports:\n      - "127.0.0.1:4566:4566"',
    );
    expect(cloud.sampleCompose(aws, { ...status, image: null })).toBeNull();
    expect(cloud.sampleCompose(aws, undefined)).toBeNull();
  });

  it('say what the code calls, in the order of the cards', () => {
    const sdks = contract.readSdks(DETECT);
    expect(cloud.callsOf(sdks).map((c) => [c.svc, c.from, c.file])).toEqual([
      ['S3', 'ReceiptStore.java', 'src/main/java/app/ReceiptStore.java'],
      ['SQS', 'RefundEvents.java', 'src/main/java/app/RefundEvents.java'],
    ]);
    expect(cloud.calledClouds(sdks)).toEqual(['aws']);
    expect(cloud.wantedClouds(sdks, 'gcp')).toEqual(['aws', 'gcp']);
    expect(cloud.wantedClouds([], 'aws')).toEqual(['aws']);
  });

  it('know a cloud by the names that an engine may use', () => {
    expect(contract.cloudIdOf('Google Cloud')).toBe('gcp');
    expect(contract.cloudIdOf('oracle')).toBe('oci');
    expect(contract.cloudIdOf('Azure')).toBe('azure');
    expect(contract.cloudIdOf('ibm')).toBeNull();
  });

  it('say the state of a card in a word', () => {
    const run = {
      id: 'aws' as const,
      state: 'running' as const,
      console: null,
      hasConsole: true,
      port: 4566,
      image: null,
    };
    expect(cloud.cardState(run, undefined)).toBe('Running');
    expect(cloud.cardState({ ...run, state: 'stopped' }, undefined)).toBe('Stopped');
    expect(cloud.cardState(run, 'stopping')).toBe('Stopping');
    expect(cloud.cardState(undefined, 'starting')).toBe('Starting');
    expect(cloud.cardState(undefined, undefined)).toBe('Not checked');
  });

  it('say what the toggle of the containers does', () => {
    expect(cloud.heavyWords(false)).toMatch(
      /^Off\. Turning it on gives the local cloud control of Docker/,
    );
    expect(cloud.heavyWords(true)).toMatch(/^On\. .* Moss asks you again before it starts\.$/);
  });
});

describe('what Moss reads and proposes', () => {
  beforeEach(() => setup());

  it('reads what the code calls, the compose files and the state of each emulator', async () => {
    await cloud.loadCloud(REPO);
    const e = entry();
    expect(e?.detect?.map((s) => s.provider)).toEqual(['aws', 'aws']);
    expect(e?.compose).toEqual({
      files: [{ path: 'compose.local.yml', services: ['aws'] }],
      engine: 'docker',
    });
    expect(e?.status.aws).toMatchObject({
      state: 'running',
      console: 'http://localhost:4566/_floci/ui',
    });
    expect(e?.status.azure).toMatchObject({ state: 'stopped' });
    expect(e?.status.gcp).toMatchObject({ state: 'stopped', console: null, hasConsole: false });
    expect(e?.status.aws?.image).toBeNull();
    expect(e?.problem).toBeNull();
    expect(cloud.hasComposeFile(REPO)).toBe(true);
    expect(cloud.frontOf(REPO)).toBe('aws');
  });

  it('asks for the files of the clouds that the code calls and the one in front, with Docker control off', async () => {
    await cloud.loadCloud(REPO);
    cloud.setFront(REPO, 'azure');
    await cloud.loadFiles(REPO);
    expect(argsOf('cloud.files').at(-1)).toEqual({
      repoId: REPO,
      providers: ['aws', 'azure'],
      heavy: false,
    });
    expect(entry()?.files?.map((f) => f.path)).toEqual([
      'compose.local.yml',
      '.env.local',
      '.gitignore',
    ]);
    // The line for .gitignore is added to the file that is there, not written over it.
    expect(entry()?.files?.[2]).toMatchObject({ append: true, text: '.env.local\n' });
    // Each line, in plain words, is the explanation that the engine gives for the files.
    expect(cloud.learnOf(entry()?.files ?? null, 'aws')).toEqual([
      'services: lists what the container engine starts.',
      'AWS_ENDPOINT_URL sends every AWS call of your code to this Mac.',
    ]);
    expect(cloud.learnOf(null, 'gcp')).toEqual(cloud.providerDef('gcp').learn);
  });

  it('asks again with Docker control when you turn it on', async () => {
    await cloud.loadCloud(REPO);
    cloud.setHeavy(REPO, true);
    await pause(10);
    expect(argsOf('cloud.files').at(-1)).toMatchObject({ heavy: true });
    expect(entry()?.files?.[0]?.text).toContain('heavy: true');
  });

  it('takes the state of an emulator from what Docker runs when cloud.status says nothing', async () => {
    answers.set('cloud.status', () => ({ providers: [] }));
    answers.set('containers.compose.ps', () => ({
      services: [
        { name: 'aws', state: 'running' },
        { name: 'db', state: 'running' },
      ],
    }));
    await cloud.loadCloud(REPO);
    await cloud.refreshStatus(REPO);
    expect(argsOf('containers.compose.ps')[0]).toEqual({ repoId: REPO, path: 'compose.local.yml' });
    expect(cloud.statusOf(entry(), 'aws')).toMatchObject({ state: 'running', port: 4566 });
    expect(cloud.statusOf(entry(), 'gcp')).toBeUndefined();
  });

  it('cannot start when Docker is there but does not run, and says what its own message says', async () => {
    answers.set('cloud.status', () => ({
      ...STATUS,
      engine: {
        kind: 'docker',
        version: null,
        message: 'Docker does not run. Start it, then look again.',
      },
    }));
    await cloud.loadCloud(REPO);
    expect(entry()?.engine).toEqual({
      kind: 'docker',
      version: null,
      message: 'Docker does not run. Start it, then look again.',
    });
    expect(cloud.cannotStart(REPO)).toBe('Docker does not run. Start it, then look again.');
  });

  it('says plainly when the engine has no local cloud yet', async () => {
    answers.delete('cloud.detect');
    answers.delete('cloud.status');
    await cloud.loadCloud(REPO);
    expect(entry()).toMatchObject({
      old: true,
      problem: 'This version of Moss has no local cloud yet. Update Moss.',
    });
    expect(cloud.cannotStart(REPO)).toBe('This version of Moss has no local cloud yet.');
  });

  it('cannot start without the compose file, or without Docker', async () => {
    setup([]);
    await cloud.loadCloud(REPO);
    expect(cloud.cannotStart(REPO)).toBe('Write the files first.');
    answers.set('containers.compose', () => ({
      files: [{ path: 'compose.local.yml', services: [] }],
      engine: null,
    }));
    await cloud.loadCloud(REPO);
    expect(cloud.cannotStart(REPO)).toBe('Docker is not installed on this Mac.');
  });
});

describe('Start and Stop', () => {
  beforeEach(async () => {
    setup();
    await cloud.loadCloud(REPO);
  });

  it('start runs "compose up" for the service of the cloud, as a task terminal of the repo', async () => {
    compose(0);
    answers.set('cloud.status', () => ({
      providers: [{ id: 'aws', state: 'running', console: 'http://localhost:4566/c' }],
    }));
    const p = cloud.startCloud(REPO, 'aws');
    await pause(1);
    expect(entry()?.busy.aws).toBe('starting');
    expect(await p).toBe(true);
    expect(argsOf('containers.compose.run')[0]).toEqual({
      repoId: REPO,
      path: 'compose.local.yml',
      action: 'up',
      service: 'aws',
      cols: 120,
      rows: 30,
    });
    expect(entry()?.busy).toEqual({});
    expect(entry()?.status.aws?.state).toBe('running');
    expect(names()).toContain('term.close');
  });

  it('stop runs "compose down"', async () => {
    compose(0);
    expect(await cloud.stopCloud(REPO, 'aws')).toBe(true);
    expect(argsOf('containers.compose.run')[0]).toMatchObject({ action: 'down', service: 'aws' });
  });

  it('tells what Docker said when it fails', async () => {
    compose(1, 'Error response from daemon: port is already allocated\r\n');
    expect(await cloud.startCloud(REPO, 'aws')).toBe(false);
    expect(entry()?.problem).toBe('Docker did not start AWS.');
    expect(entry()?.log).toContain('port is already allocated');
    expect(entry()?.busy).toEqual({});
  });

  it('does not start on its own when the files are not written', async () => {
    setup([]);
    await cloud.loadCloud(REPO);
    compose(0);
    expect(await cloud.startCloud(REPO, 'aws')).toBe(false);
    expect(names()).not.toContain('containers.compose.run');
  });

  it('says so when the engine refuses the compose call', async () => {
    answers.set('containers.compose.run', () => {
      throw new KernelCallError('E_UNAVAILABLE', 'Docker and Podman are not on this computer.');
    });
    expect(await cloud.startCloud(REPO, 'aws')).toBe(false);
    expect(entry()?.problem).toBe('Docker and Podman are not on this computer.');
  });
});

describe('services that run their own containers', () => {
  beforeEach(async () => {
    setup();
    await cloud.loadCloud(REPO);
    compose(0);
  });

  it('are off by default, so a start asks nothing more', async () => {
    expect(cloud.useCloud.getState().heavy[REPO]).toBeUndefined();
    expect(await cloud.startCloud(REPO, 'aws')).toBe(true);
    expect(cloud.useCloud.getState().asking[REPO]).toBeUndefined();
  });

  it('ask again before the start when they are on, and start only after the yes', async () => {
    cloud.setHeavy(REPO, true);
    expect(await cloud.startCloud(REPO, 'aws')).toBe(false);
    expect(cloud.useCloud.getState().asking[REPO]).toBe('aws');
    expect(names()).not.toContain('containers.compose.run');
    expect(await cloud.confirmDocker(REPO)).toBe(true);
    expect(names()).toContain('containers.compose.run');
    expect(cloud.useCloud.getState().asking[REPO]).toBeNull();
  });

  it('start nothing when you say not now', async () => {
    cloud.setHeavy(REPO, true);
    await cloud.startCloud(REPO, 'aws');
    cloud.dropAsking(REPO);
    expect(cloud.useCloud.getState().asking[REPO]).toBeNull();
    expect(await cloud.confirmDocker(REPO)).toBe(false);
    expect(names()).not.toContain('containers.compose.run');
  });
});

describe('the console', () => {
  beforeEach(async () => {
    setup();
    await cloud.loadCloud(REPO);
  });

  it('opens at the address that the engine gives, in the browser', () => {
    expect(cloud.openConsole(REPO, 'aws')).toBe(true);
    expect(openUrl).toHaveBeenCalledWith('http://localhost:4566/_floci/ui');
  });

  it('has nothing to open for a cloud with no console address', () => {
    // Google Cloud and Oracle Cloud have no console page, and an emulator that is not there has none.
    expect(cloud.openConsole(REPO, 'gcp')).toBe(false);
    expect(cloud.openConsole(REPO, 'oci')).toBe(false);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('never takes an address that is not http', () => {
    expect(
      contract.readStatus({
        providers: [{ id: 'aws', state: 'running', console: 'file:///etc/passwd' }],
      }).aws?.console,
    ).toBeNull();
    expect(
      contract.readStatus([
        { provider: 'Oracle Cloud', state: 'Up', consoleUrl: 'https://localhost:4599' },
      ]).oci,
    ).toMatchObject({ state: 'running', console: 'https://localhost:4599' });
  });
});

describe('one press: Deploy locally', () => {
  let written = false;
  let started = false;
  const run = () => cloud.useCloud.getState().deploy[REPO];

  beforeEach(async () => {
    written = false;
    started = false;
    setup([]);
    preview.cancelPreview();
    answers.set('containers.compose', () => ({
      files: written ? [{ path: 'compose.local.yml', services: ['aws'] }] : [],
      engine: 'docker',
    }));
    answers.set('cloud.status', () => ({
      engine: STATUS.engine,
      providers: [
        {
          provider: 'aws',
          port: 4566,
          console: 'http://localhost:4566/_floci/ui',
          hasConsole: true,
          running: started,
          state: started ? 'running' : null,
        },
      ],
    }));
    answers.set('fs.read', () => {
      throw new KernelCallError('E_NOT_FOUND', 'No such file.');
    });
    answers.set('fs.write', () => {
      written = true;
      return { sha: 'abc' };
    });
    answers.set('containers.compose.run', (a) => {
      const id = `t_${(++term).toString().padStart(8, '0')}`;
      setTimeout(() => {
        started = a.action === 'up';
        emit('term.exit', { id, repoId: REPO, exitCode: 0, kind: 'task' });
      }, 5);
      return { terminal: { id }, scrollback: '', seq: 0 };
    });
    await cloud.loadCloud(REPO);
  });

  it('marks what Moss knows before a deploy', () => {
    expect(cloud.marksOf(entry(), 'aws')).toEqual({
      read: 'done',
      files: 'todo',
      docker: 'done',
      start: 'todo',
      ready: 'todo',
      make: 'todo',
    });
  });

  it('reads the code, waits for the review of the files, then starts and waits until it answers', async () => {
    const p = cloud.deployLocal(REPO, 'aws');
    await vi.waitFor(() => expect(preview.usePreview.getState().request?.who).toBe('cloud'));
    expect(run()).toMatchObject({ marks: { read: 'done', files: 'wait' }, busy: true });
    // Nothing is written and nothing starts before Save.
    expect(names()).not.toContain('fs.write');
    expect(names()).not.toContain('containers.compose.run');
    expect(await cloud.deployLocal(REPO, 'aws')).toBe(false);
    expect(await preview.savePreview()).toBe(true);
    expect(await p).toBe(true);
    expect(argsOf('containers.compose.run')).toHaveLength(1);
    expect(argsOf('containers.compose.run')[0]).toMatchObject({ action: 'up', service: 'aws' });
    expect(run()).toEqual({
      marks: {
        read: 'done',
        files: 'done',
        docker: 'done',
        start: 'done',
        ready: 'done',
        make: 'done',
      },
      note: null,
      busy: false,
    });
    // The code names no resource: there is nothing to make.
    expect(names()).not.toContain('cloud.make');
  });

  it('stops at the files when you cancel the review, and writes nothing', async () => {
    const p = cloud.deployLocal(REPO, 'aws');
    await vi.waitFor(() => expect(preview.usePreview.getState().request?.who).toBe('cloud'));
    preview.cancelPreview();
    expect(await p).toBe(false);
    expect(run()).toMatchObject({ marks: { files: 'wait', start: 'todo' }, busy: false });
    expect(run()?.note).toContain('not written yet');
    expect(names()).not.toContain('fs.write');
    expect(names()).not.toContain('containers.compose.run');
  });

  it('stops at Docker with what to do when Docker is not there', async () => {
    answers.set('containers.compose', () => ({
      files: [{ path: 'compose.local.yml', services: ['aws'] }],
      engine: null,
    }));
    await cloud.loadCloud(REPO);
    expect(await cloud.deployLocal(REPO, 'aws')).toBe(false);
    expect(run()).toMatchObject({
      marks: { files: 'done', docker: 'fail', start: 'todo' },
      note: 'Docker is not installed on this Mac.',
      busy: false,
    });
    expect(names()).not.toContain('containers.compose.run');
  });

  it('asks the question about Docker first when it is on, and goes on after the yes', async () => {
    written = true;
    await cloud.loadCloud(REPO);
    cloud.setHeavy(REPO, true);
    expect(await cloud.deployLocal(REPO, 'aws')).toBe(false);
    expect(cloud.useCloud.getState().asking[REPO]).toBe('aws');
    expect(run()?.marks.start).toBe('wait');
    expect(names()).not.toContain('containers.compose.run');
    expect(await cloud.confirmDocker(REPO)).toBe(true);
    expect(run()?.marks.ready).toBe('done');
  });

  it('"Not now" ends the deploy, and the next press asks again', async () => {
    written = true;
    await cloud.loadCloud(REPO);
    cloud.setHeavy(REPO, true);
    await cloud.deployLocal(REPO, 'aws');
    cloud.dropAsking(REPO);
    expect(run()).toMatchObject({
      busy: false,
      note: 'Docker control was not given. Nothing started.',
    });
    expect(await cloud.deployLocal(REPO, 'aws')).toBe(false);
    expect(cloud.useCloud.getState().asking[REPO]).toBe('aws');
  });
});

describe('the resources that the code needs', () => {
  /** What `cloud.detect` adds: the resources, from the files that name them. */
  const RESOURCES = [
    {
      provider: 'aws',
      service: 'S3',
      kind: 'bucket',
      name: 'receipts',
      from: 'terraform',
      file: 'infra/main.tf',
      line: 3,
      sure: 'sure',
      places: 2,
      env: null,
      make: true,
    },
    {
      provider: 'aws',
      service: 'SQS',
      kind: 'queue',
      name: 'refunds',
      from: 'env',
      file: 'src/main/resources/application.yml',
      line: 7,
      sure: 'guess',
      places: 1,
      env: 'REFUNDS_QUEUE_URL',
      make: true,
    },
    {
      provider: 'aws',
      service: 'Lambda',
      kind: 'function',
      name: 'billing-prod-pay',
      from: 'serverless',
      file: 'serverless.yml',
      line: 12,
      sure: 'likely',
      places: 1,
      env: null,
      make: false,
    },
    {
      provider: 'gcp',
      service: 'Cloud Storage',
      kind: 'bucket',
      name: 'media-files',
      from: 'terraform',
      file: 'infra/main.tf',
      line: 9,
      sure: 'sure',
      places: 1,
      env: null,
      make: true,
    },
  ];
  const run = () => cloud.useCloud.getState().deploy[REPO];

  beforeEach(async () => {
    setup();
    answers.set('cloud.detect', () => ({ ...DETECT, resources: RESOURCES }));
    await cloud.loadCloud(REPO);
  });

  it('reads them, with how sure Moss is and where it found each one', () => {
    expect(contract.readResources({ resources: RESOURCES })[1]).toEqual({
      provider: 'aws',
      service: 'SQS',
      kind: 'queue',
      name: 'refunds',
      from: 'env',
      file: 'src/main/resources/application.yml',
      line: 7,
      sure: 'guess',
      places: 1,
      env: 'REFUNDS_QUEUE_URL',
      make: true,
    });
    // An answer that is not a resource is left out; a strange certainty is a guess.
    expect(
      contract.readResources({
        resources: [
          { provider: 'ibm', service: 'S3', kind: 'bucket' },
          { provider: 'aws', service: 'S3', kind: 'bucket', name: '', sure: 'certain', line: -1 },
          'bucket',
        ],
      }),
    ).toEqual([
      {
        provider: 'aws',
        service: 'S3',
        kind: 'bucket',
        name: null,
        from: '',
        file: '',
        line: null,
        sure: 'guess',
        places: 1,
        env: null,
        make: false,
      },
    ]);
    expect(cloud.resourcesOf(entry(), 'aws').map((r) => r.name)).toEqual([
      'receipts',
      'refunds',
      'billing-prod-pay',
    ]);
    expect(cloud.toMake(entry(), 'aws').map((r) => r.name)).toEqual(['receipts', 'refunds']);
    expect(cloud.resourcesOf(entry(), 'gcp').map((r) => r.name)).toEqual(['media-files']);
  });

  it('makes them in the running emulator and keeps what each one became', async () => {
    answers.set('cloud.make', () => ({
      provider: 'aws',
      project: 'moss-local',
      results: [
        { service: 'S3', kind: 'bucket', name: 'receipts', state: 'made', message: '' },
        {
          service: 'SQS',
          kind: 'queue',
          name: 'refunds',
          state: 'failed',
          message: 'HTTP 400: bad name',
        },
      ],
      made: 1,
      there: 0,
      failed: 1,
    }));
    const report = await cloud.makeResources(REPO, 'aws');
    expect(argsOf('cloud.make')).toEqual([{ repoId: REPO, provider: 'aws' }]);
    expect(report).toMatchObject({ made: 1, there: 0, failed: 1 });
    expect(entry()?.made.aws?.results[1]).toEqual({
      service: 'SQS',
      kind: 'queue',
      name: 'refunds',
      state: 'failed',
      message: 'HTTP 400: bad name',
    });
    expect(entry()?.making).toBeNull();
    // One not made: the step is not done.
    expect(cloud.marksOf(entry(), 'aws').make).toBe('todo');
    // A copy that stops loses what it held: what the make did is forgotten.
    compose(0);
    expect(await cloud.stopCloud(REPO, 'aws')).toBe(true);
    expect(entry()?.made.aws).toBeUndefined();
  });

  it('says why when the emulator does not answer', async () => {
    answers.set('cloud.make', () => {
      throw new KernelCallError(
        'E_UNAVAILABLE',
        'AWS does not answer on port 4566. Start it first.',
      );
    });
    expect(await cloud.makeResources(REPO, 'aws')).toBeNull();
    expect(argsOf('cloud.make')).toHaveLength(1);
    expect(entry()?.problem).toBe('AWS does not answer on port 4566. Start it first.');
    expect(entry()?.making).toBeNull();
  });

  it('makes them as the last step of a deploy, after the emulator answers', async () => {
    let calls = 0;
    answers.set('cloud.make', () => {
      // A copy that has just started does not answer at once.
      if (++calls === 1) throw new KernelCallError('E_UNAVAILABLE', 'It does not answer yet.');
      return {
        results: [
          { service: 'S3', kind: 'bucket', name: 'receipts', state: 'made', message: '' },
          { service: 'SQS', kind: 'queue', name: 'refunds', state: 'there', message: '' },
        ],
      };
    });
    expect(await cloud.deployLocal(REPO, 'aws')).toBe(true);
    expect(argsOf('cloud.make')).toHaveLength(2);
    expect(run()).toMatchObject({ marks: { ready: 'done', make: 'done' }, busy: false });
    expect(entry()?.made.aws).toMatchObject({ made: 1, there: 1, failed: 0 });
    expect(entry()?.problem).toBeNull();
  });

  it('stops at the step when some were not made, and says so', async () => {
    answers.set('cloud.make', () => ({
      results: [
        { service: 'S3', kind: 'bucket', name: 'receipts', state: 'made', message: '' },
        { service: 'SQS', kind: 'queue', name: 'refunds', state: 'failed', message: 'HTTP 500' },
      ],
    }));
    expect(await cloud.deployLocal(REPO, 'aws')).toBe(false);
    expect(run()).toMatchObject({
      marks: { ready: 'done', make: 'fail' },
      note: '1 of 2 resources were not made. The list says why.',
      busy: false,
    });
  });
});

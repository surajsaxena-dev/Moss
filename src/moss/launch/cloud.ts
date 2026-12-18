/**
 * The local cloud of step 5: copies of the cloud services that the code
 * calls, running on this Mac in Docker.
 *
 * - AWS on port 4566, Azure on 4577, Google Cloud on 4588 and Oracle Cloud on 4599.
 * - What the code calls, and the resources that it needs (buckets, queues, tables ...), come from
 *   `cloud.detect`; the files that Moss would write from `cloud.files`; the state of each
 *   emulator from `cloud.status`. `cloud.make` makes the resources in a running emulator.
 * - Start and Stop run `docker compose` on `compose.local.yml`
 *   (`containers.compose.run`) as a task terminal of the repo.
 * - Services that run their own containers (Lambda, RDS, Kubernetes ...) need
 *   control of Docker: that is off until you turn it on, and Moss asks again
 *   before it starts.
 * - Nothing here reaches a real cloud: the emulators answer on 127.0.0.1.
 */
import { KernelCallError, kernel, openUrl } from '@engine';
import { create } from 'zustand';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import {
  CLOUD_IDS,
  type CloudId,
  type CloudResource,
  type CloudStatus,
  type ComposeInfo,
  type EngineInfo,
  type MadeReport,
  type ProposedFile,
  readCompose,
  readEngine,
  readFiles,
  readGitignore,
  readMade,
  readPs,
  readResources,
  readSdks,
  readStarted,
  readStatus,
  type Sdk,
} from './contract.ts';
import { clean, tailOf } from './phases.ts';
import { openPreview } from './preview.ts';
import { watchTerms } from './term.ts';

/**
 * An example of the compose file of a cloud, from the image that Enigma pins for it (`cloud.status`).
 * The version is never written here by hand: with no answer of the engine there is no example.
 */
export function sampleCompose(def: ProviderDef, status: CloudStatus | undefined): string | null {
  if (!status?.image) return null;
  return `services:\n  ${def.service}:\n    image: ${status.image}\n    ports:\n      - "127.0.0.1:${def.port}:${def.port}"`;
}

/** The compose file of the local cloud, in the root of the repo. */
export const COMPOSE_PATH = 'compose.local.yml';
/** The script that makes the resources that the code needs (`cloud.files`). */
export const INIT_PATH = 'scripts/local-cloud-init.sh';

export interface ProviderDef {
  id: CloudId;
  name: string;
  emulator: string;
  port: number;
  /** The service of the compose file for this cloud. */
  service: string;
  offers: string;
  copies: string;
  /** The services that run their own containers here. */
  heavy: string;
  /** What Moss writes in .env.local, as an example: the real text comes from `cloud.files`. */
  env: string;
  learn: string[];
  /** What the assistant offers when the code does not call this cloud. */
  teach: { title: string; text: string; action: string };
}

export const PROVIDERS: readonly ProviderDef[] = [
  {
    id: 'aws',
    name: 'AWS',
    emulator: 'Local AWS',
    port: 4566,
    service: 'aws',
    offers: 'S3, SQS, SNS, DynamoDB, Lambda, Secrets Manager and more',
    copies: 'S3 · SQS copies',
    heavy: 'Lambda, RDS, ECS',
    env: 'AWS_ENDPOINT_URL=http://localhost:4566\nAWS_REGION=us-east-1\nAWS_ACCESS_KEY_ID=local\nAWS_SECRET_ACCESS_KEY=local',
    learn: [
      'AWS_ENDPOINT_URL sends every AWS call of your code to this Mac. The AWS SDKs and the AWS CLI read it.',
      'Any key works here: the local cloud does not check it. Your real AWS keys are never read.',
      '127.0.0.1 in the compose file keeps the local cloud closed to other computers on your network.',
    ],
    teach: {
      title: 'Your code does not call AWS.',
      text: 'I can show a short example that writes a file to S3 here, so you can see how it works.',
      action: 'Show an example',
    },
  },
  {
    id: 'azure',
    name: 'Azure',
    emulator: 'Local Azure',
    port: 4577,
    service: 'azure',
    offers: 'Blob, Queue, Table, Service Bus, Cosmos DB, Key Vault and more',
    copies: 'Storage · Service Bus copies',
    heavy: 'Functions',
    env: 'AZURE_STORAGE_CONNECTION_STRING=DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=…;BlobEndpoint=http://localhost:4577/devstoreaccount1;',
    learn: [
      'The standard development connection string points every Azure storage client at this Mac.',
      'Its key is the public development key. It opens nothing real.',
      'Your code does not call Azure. You can still start it to learn how Azure storage works.',
    ],
    teach: {
      title: 'Your code does not call Azure.',
      text: 'I can show a ten-line example that writes a file to Blob storage here, so you can see how it works.',
      action: 'Show an example',
    },
  },
  {
    id: 'gcp',
    name: 'Google Cloud',
    emulator: 'Local Google Cloud',
    port: 4588,
    service: 'gcp',
    offers: 'Cloud Storage, Pub/Sub, Firestore, Secret Manager and more',
    copies: 'Storage · Pub/Sub copies',
    heavy: 'Kafka, PostgreSQL, Kubernetes',
    env: 'STORAGE_EMULATOR_HOST=http://localhost:4588\nPUBSUB_EMULATOR_HOST=localhost:4588\nFIRESTORE_EMULATOR_HOST=localhost:4588',
    learn: [
      'Each Google client library reads its own …_EMULATOR_HOST and then talks to this Mac.',
      'No key is checked here. Your Google account is never used.',
      'Your code does not call Google Cloud. You can still start it to learn.',
    ],
    teach: {
      title: 'Your code does not call Google Cloud.',
      text: 'I can show how a Pub/Sub topic and a subscriber look, with this local copy.',
      action: 'Show an example',
    },
  },
  {
    id: 'oci',
    name: 'Oracle Cloud',
    emulator: 'Local Oracle Cloud',
    port: 4599,
    service: 'oci',
    offers: 'Object Storage, IAM, Kubernetes (OKE) and more',
    copies: 'Object Storage copy',
    heavy: 'Kubernetes',
    env: '# The OCI SDK has no variable for this.\n# Moss shows the one line to add where your client is made:\n# client.setEndpoint("http://localhost:4599")',
    learn: [
      'The OCI SDK takes the address in code, so Moss shows the line instead of writing a variable.',
      'Any key works here: the signature is read, never checked.',
      'Your code does not call Oracle Cloud. You can still start it to learn.',
    ],
    teach: {
      title: 'Your code does not call Oracle Cloud.',
      text: 'I can show how Object Storage works with a small example against this local copy.',
      action: 'Show an example',
    },
  },
];

export function providerDef(id: CloudId): ProviderDef {
  return PROVIDERS.find((p) => p.id === id) ?? (PROVIDERS[0] as ProviderDef);
}

/** What the code calls, as chips: "S3 · ReceiptStore.java". */
export function callsOf(
  sdks: readonly Sdk[],
): Array<{ svc: string; from: string; provider: CloudId; file: string; line: number | null }> {
  const out: ReturnType<typeof callsOf> = [];
  for (const s of sdks) {
    const from = s.file.split('/').pop() ?? s.file;
    const list = s.services.length > 0 ? s.services : [providerDef(s.provider).name];
    for (const svc of list)
      out.push({ svc, from, provider: s.provider, file: s.file, line: s.line });
  }
  return out;
}

/** The clouds that the code calls, in the order of the cards. */
export function calledClouds(sdks: readonly Sdk[]): CloudId[] {
  return CLOUD_IDS.filter((id) => sdks.some((s) => s.provider === id));
}

/** The clouds to write files for: the ones the code calls, and the one in front. */
export function wantedClouds(sdks: readonly Sdk[], front: CloudId): CloudId[] {
  const set = new Set<CloudId>([...calledClouds(sdks), front]);
  return CLOUD_IDS.filter((id) => set.has(id));
}

export type CardState = 'Running' | 'Stopped' | 'Starting' | 'Stopping' | 'Not checked';

export function cardState(
  status: CloudStatus | undefined,
  busy: 'starting' | 'stopping' | undefined,
): CardState {
  if (busy === 'starting') return 'Starting';
  if (busy === 'stopping') return 'Stopping';
  if (!status || status.state === 'unknown') return status ? 'Stopped' : 'Not checked';
  return status.state === 'running'
    ? 'Running'
    : status.state === 'starting'
      ? 'Starting'
      : status.state === 'stopping'
        ? 'Stopping'
        : 'Stopped';
}

/** The words of the toggle for services that run their own containers. */
export function heavyWords(on: boolean): string {
  return on
    ? 'On. The local cloud has control of Docker on this Mac, so it can start containers for these services. Moss asks you again before it starts.'
    : 'Off. Turning it on gives the local cloud control of Docker on this Mac, so it can start containers for these services. Moss asks you again before it starts.';
}

// ---- the store --------------------------------------------------------------------------------

export interface CloudEntry {
  /** What the code calls; null before the first answer. */
  detect: Sdk[] | null;
  /** The resources that the code needs, for every cloud; null before the first answer. */
  resources: CloudResource[] | null;
  /** What the last `cloud.make` of each cloud did. */
  made: Partial<Record<CloudId, MadeReport>>;
  /** The cloud whose resources Moss makes now. */
  making: CloudId | null;
  /** The files that Moss would write for the clouds in front; null before the first answer. */
  files: ProposedFile[] | null;
  filesKey: string;
  status: Partial<Record<CloudId, CloudStatus>>;
  /** The container engine, as `cloud.status` says: its message tells why it does not run. */
  engine: EngineInfo | null;
  /** What Docker runs for the compose file now (`containers.compose.ps`). */
  ps: Array<{ name: string; state: string }>;
  compose: ComposeInfo | null;
  busy: Partial<Record<CloudId, 'starting' | 'stopping'>>;
  /** Said when a call failed or Docker answered with an error. */
  problem: string | null;
  /** True when the engine of this Moss has no local cloud yet. */
  old: boolean;
  /** The last lines of what Docker said, after a start or a stop that failed. */
  log: string;
}

const EMPTY: CloudEntry = {
  detect: null,
  resources: null,
  made: {},
  making: null,
  files: null,
  filesKey: '',
  status: {},
  engine: null,
  ps: [],
  compose: null,
  busy: {},
  problem: null,
  old: false,
  log: '',
};

export const useCloud = create<{
  byRepo: Record<string, CloudEntry>;
  /** The cloud in front, for each repo. */
  front: Record<string, CloudId>;
  /** Services that run their own containers: off, for each repo, until you turn it on. */
  heavy: Record<string, boolean>;
  /** The start that waits for the second question about Docker. */
  asking: Record<string, CloudId | null>;
  /** The deploy of each repo, while it runs or after it stopped at a step. */
  deploy: Record<string, DeployRun | null>;
}>(() => ({ byRepo: {}, front: {}, heavy: {}, asking: {}, deploy: {} }));

function entry(repoId: string): CloudEntry {
  return useCloud.getState().byRepo[repoId] ?? EMPTY;
}

function put(repoId: string, p: Partial<CloudEntry>): void {
  useCloud.setState((s) => ({
    byRepo: { ...s.byRepo, [repoId]: { ...(s.byRepo[repoId] ?? EMPTY), ...p } },
  }));
}

function isOld(error: unknown): boolean {
  return error instanceof KernelCallError && /is not in this build/i.test(error.message);
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

const say = (error: unknown): string =>
  error instanceof Error ? error.message : 'The local cloud did not answer.';

export function setFront(repoId: string, id: CloudId): void {
  useCloud.setState((s) => ({ front: { ...s.front, [repoId]: id } }));
}

export function frontOf(repoId: string): CloudId {
  const s = useCloud.getState();
  return s.front[repoId] ?? calledClouds(s.byRepo[repoId]?.detect ?? [])[0] ?? 'aws';
}

/** Read what the code calls, the compose files and the state of the emulators. */
export async function loadCloud(repoId: string): Promise<void> {
  const [detect, compose, status] = await Promise.allSettled([
    kernel.call<unknown>('cloud.detect', { repoId }, 60_000),
    kernel.call<unknown>('containers.compose', { repoId }, 60_000),
    kernel.call<unknown>('cloud.status', { repoId }, 20_000),
  ]);
  const old = [detect, status].some((r) => r.status === 'rejected' && isOld(r.reason));
  const failed = [detect, status].find((r) => r.status === 'rejected' && !isOld(r.reason));
  put(repoId, {
    ...(detect.status === 'fulfilled'
      ? { detect: readSdks(detect.value), resources: readResources(detect.value) }
      : { detect: entry(repoId).detect ?? [], resources: entry(repoId).resources ?? [] }),
    ...(compose.status === 'fulfilled' ? { compose: readCompose(compose.value) } : {}),
    ...(status.status === 'fulfilled'
      ? { status: readStatus(status.value), engine: readEngine(status.value) }
      : {}),
    old,
    problem: old
      ? 'This version of Moss has no local cloud yet. Update Moss.'
      : failed && failed.status === 'rejected'
        ? say(failed.reason)
        : null,
  });
}

/** Read the state of the emulators again (and the compose files, for a file that was just written). */
export async function refreshStatus(repoId: string, withCompose = false): Promise<void> {
  try {
    const [status, compose] = await Promise.all([
      kernel.call<unknown>('cloud.status', { repoId }, 20_000),
      withCompose
        ? kernel.call<unknown>('containers.compose', { repoId }, 60_000)
        : Promise.resolve(null),
    ]);
    put(repoId, {
      status: readStatus(status),
      ...(compose ? { compose: readCompose(compose) } : {}),
    });
  } catch {
    // The next look tries again.
  }
  if (hasComposeFile(repoId)) put(repoId, { ps: await composePs(repoId) });
}

/** The state of an emulator: from `cloud.status`, or from what Docker runs when that has no answer. */
export function statusOf(e: CloudEntry | undefined, id: CloudId): CloudStatus | undefined {
  const given = e?.status[id];
  if (given) return given;
  const row = e?.ps.find((p) => p.name === providerDef(id).service);
  return row
    ? {
        id,
        state: row.state === 'running' ? 'running' : 'stopped',
        console: null,
        hasConsole: true,
        port: providerDef(id).port,
        image: null,
      }
    : undefined;
}

/** The resources that the code needs in one cloud. */
export function resourcesOf(e: CloudEntry | undefined, id: CloudId): CloudResource[] {
  return (e?.resources ?? []).filter((r) => r.provider === id);
}

/** The resources of one cloud that Moss can make in its emulator. */
export function toMake(e: CloudEntry | undefined, id: CloudId): CloudResource[] {
  return resourcesOf(e, id).filter((r) => r.make);
}

/**
 * Make the resources of a cloud in its running emulator (`cloud.make`). Enigma reads them again
 * from the files of the repo: nothing on the screen chooses what it makes. `tries` waits for an
 * emulator that has just started and does not answer yet. Null when it could not: `problem` says why.
 */
export async function makeResources(
  repoId: string,
  id: CloudId,
  tries = 1,
): Promise<MadeReport | null> {
  if (entry(repoId).making) return null;
  put(repoId, { making: id, problem: null });
  try {
    for (let i = 1; ; i++) {
      try {
        const raw = await kernel.call<unknown>('cloud.make', { repoId, provider: id }, 120_000);
        const report = readMade(raw);
        put(repoId, { made: { ...entry(repoId).made, [id]: report } });
        return report;
      } catch (error) {
        const waiting = error instanceof KernelCallError && error.code === 'E_UNAVAILABLE';
        if (waiting && i < tries) {
          await sleep(1500);
          continue;
        }
        put(repoId, {
          problem: isOld(error)
            ? 'This version of Moss cannot make resources yet. Update Moss.'
            : say(error),
        });
        return null;
      }
    }
  } finally {
    put(repoId, { making: null });
  }
}

/** What Docker runs for the compose file now (`containers.compose.ps`), as a state for each emulator. */
export async function composePs(repoId: string): Promise<Array<{ name: string; state: string }>> {
  try {
    return readPs(
      await kernel.call('containers.compose.ps', { repoId, path: COMPOSE_PATH }, 20_000),
    );
  } catch {
    return [];
  }
}

/** Ask for the files that Moss would write, for the clouds in front. */
export async function loadFiles(repoId: string): Promise<void> {
  const e = entry(repoId);
  const front = frontOf(repoId);
  const providers = wantedClouds(e.detect ?? [], front);
  const heavy = useCloud.getState().heavy[repoId] === true;
  const key = `${providers.join(',')}|${heavy}`;
  try {
    const raw = await kernel.call<unknown>('cloud.files', { repoId, providers, heavy }, 30_000);
    const gitignore = readGitignore(raw);
    put(repoId, { files: [...readFiles(raw), ...(gitignore ? [gitignore] : [])], filesKey: key });
  } catch (error) {
    put(repoId, {
      files: null,
      filesKey: key,
      ...(isOld(error) ? { old: true } : { problem: say(error) }),
    });
  }
}

/** Each line of the files, in plain words: from Enigma when it sent them, else the sample of the cloud. */
export function learnOf(files: readonly ProposedFile[] | null, id: CloudId): string[] {
  const lines = (files ?? [])
    .filter((f) => f.path === COMPOSE_PATH || f.path === '.env.local')
    .flatMap((f) => f.explain ?? []);
  return lines.length > 0 ? [...new Set(lines)] : providerDef(id).learn;
}

export function setHeavy(repoId: string, on: boolean): void {
  useCloud.setState((s) => ({ heavy: { ...s.heavy, [repoId]: on } }));
  void loadFiles(repoId);
}

/** True when the repo has the compose file of the local cloud. */
export function hasComposeFile(repoId: string): boolean {
  return entry(repoId).compose?.files.some((f) => f.path === COMPOSE_PATH) === true;
}

/** Why Start cannot work now, or null. */
export function cannotStart(repoId: string): string | null {
  const e = entry(repoId);
  if (e.old) return 'This version of Moss has no local cloud yet.';
  if (e.compose && e.compose.engine === null) return 'Docker is not installed on this Mac.';
  // Docker is there but does not run: its own words say what to do.
  if (e.engine && e.engine.kind !== null && e.engine.version === null)
    return e.engine.message ?? 'Docker does not run. Start it, then look again.';
  if (!hasComposeFile(repoId)) return 'Write the files first.';
  return null;
}

async function ensureShell(repoId: string, action: 'up' | 'down'): Promise<boolean> {
  if (useAccess.getState().repos[repoId]?.shell === true) return true;
  return allowAccess(
    repoId,
    'shell',
    `${action === 'up' ? 'Start' : 'Stop'} runs docker compose on ${COMPOSE_PATH}.`,
  );
}

/** Start the emulator of a cloud. With Docker control on, Moss asks again first. */
export async function startCloud(repoId: string, id: CloudId, confirmed = false): Promise<boolean> {
  const why = cannotStart(repoId);
  if (why) {
    toast(why, { tone: 'error' });
    return false;
  }
  if (useCloud.getState().heavy[repoId] === true && !confirmed) {
    useCloud.setState((s) => ({ asking: { ...s.asking, [repoId]: id } }));
    return false;
  }
  return composeAction(repoId, id, 'up');
}

export function stopCloud(repoId: string, id: CloudId): Promise<boolean> {
  return composeAction(repoId, id, 'down');
}

export function dropAsking(repoId: string): void {
  useCloud.setState((s) => ({ asking: { ...s.asking, [repoId]: null } }));
  const run = useCloud.getState().deploy[repoId];
  if (run?.marks.start === 'wait')
    putRun(repoId, { ...run, busy: false, note: 'Docker control was not given. Nothing started.' });
}

/** The answer of the second question: start with control of Docker (and go on with the deploy that asked). */
export async function confirmDocker(repoId: string): Promise<boolean> {
  const id = useCloud.getState().asking[repoId];
  const deploying = useCloud.getState().deploy[repoId]?.marks.start === 'wait';
  dropAsking(repoId);
  if (!id) return false;
  return deploying ? deployLocal(repoId, id, true) : startCloud(repoId, id, true);
}

async function composeAction(repoId: string, id: CloudId, action: 'up' | 'down'): Promise<boolean> {
  if (!(await ensureShell(repoId, action))) return false;
  const busy = action === 'up' ? 'starting' : 'stopping';
  // A copy that starts or stops loses what it held: what the last make did no longer holds.
  const { [id]: _gone, ...made } = entry(repoId).made;
  put(repoId, { busy: { ...entry(repoId).busy, [id]: busy }, problem: null, log: '', made });
  const watch = watchTerms();
  try {
    const raw = await kernel.call<unknown>(
      'containers.compose.run',
      { repoId, path: COMPOSE_PATH, action, service: providerDef(id).service, cols: 120, rows: 30 },
      25_000,
    );
    const started = readStarted(raw);
    if (!started) throw new Error('The engine started Docker but gave no terminal.');
    const end = await watch.until(started);
    // The terminal did its work: close it, so it does not use one of the terminals of the repo.
    void kernel.call('term.close', { repoId, id: started.terminalId }).catch(() => {});
    if (end.exit !== 0) {
      const log = tailOf(clean(end.out), 900).trim();
      put(repoId, {
        problem: `Docker did not ${action === 'up' ? 'start' : 'stop'} ${providerDef(id).name}.`,
        log,
      });
      return false;
    }
    await refreshStatus(repoId);
    return true;
  } catch (error) {
    put(repoId, { problem: say(error) });
    return false;
  } finally {
    watch.stop();
    const left = { ...entry(repoId).busy };
    delete left[id];
    put(repoId, { busy: left });
  }
}

/** Open the console of the emulator of a cloud in the browser. */
export function openConsole(repoId: string, id: CloudId): boolean {
  const url = entry(repoId).status[id]?.console;
  if (!url) return false;
  openUrl(url);
  return true;
}

// ---- deploy: one press from the code to a running local cloud ------------------------------------

export type DeployStep = 'read' | 'files' | 'docker' | 'start' | 'ready' | 'make';
export type StepMark = 'todo' | 'doing' | 'done' | 'wait' | 'fail';

export const DEPLOY_STEPS: ReadonlyArray<{ id: DeployStep; name: string; does: string }> = [
  { id: 'read', name: 'Read the code', does: 'The cloud services that your code calls' },
  {
    id: 'files',
    name: 'Write the files',
    does: 'compose.local.yml and .env.local, after you review them',
  },
  { id: 'docker', name: 'Check Docker', does: 'Docker runs on this Mac' },
  { id: 'start', name: 'Start', does: 'The local copy starts in Docker' },
  { id: 'ready', name: 'Ready', does: 'It answers on its port' },
  {
    id: 'make',
    name: 'Make the resources',
    does: 'The buckets, queues and tables that your code needs',
  },
];

export interface DeployRun {
  marks: Record<DeployStep, StepMark>;
  /** What the step that stopped says: what to do next. */
  note: string | null;
  busy: boolean;
}

function putRun(repoId: string, run: DeployRun | null): void {
  useCloud.setState((s) => ({ deploy: { ...s.deploy, [repoId]: run } }));
}

/** True when Docker is missing or does not run, from what the engine said. */
function dockerDown(e: CloudEntry | undefined): boolean {
  return (
    (e?.compose !== null && e?.compose !== undefined && e.compose.engine === null) ||
    (e?.engine != null && e.engine.kind !== null && e.engine.version === null)
  );
}

/** The marks of the steps from what Moss knows now (with no deploy, or after one). Pure. */
export function marksOf(e: CloudEntry | undefined, id: CloudId): Record<DeployStep, StepMark> {
  const running = cardState(statusOf(e, id), e?.busy[id]) === 'Running';
  const compose = e?.compose?.files.some((f) => f.path === COMPOSE_PATH) === true;
  const docker = dockerDown(e)
    ? 'fail'
    : e?.engine?.version || e?.compose?.engine
      ? 'done'
      : 'todo';
  return {
    read: e?.detect ? 'done' : 'todo',
    files: compose ? 'done' : 'todo',
    docker,
    start: running ? 'done' : 'todo',
    ready: running ? 'done' : 'todo',
    make: running && (toMake(e, id).length === 0 || e?.made[id]?.failed === 0) ? 'done' : 'todo',
  };
}

/** The marks to show: those of the deploy that runs, else the ones of now. */
export function shownMarks(repoId: string, id: CloudId): Record<DeployStep, StepMark> {
  const run = useCloud.getState().deploy[repoId];
  return run ? run.marks : marksOf(entry(repoId), id);
}

/** Show the files in the preview and wait: true after Save, false after Cancel. */
function reviewAndWait(repoId: string, files: readonly ProposedFile[]): Promise<boolean> {
  return new Promise((resolve) => {
    void openPreview({
      repoId,
      who: 'cloud',
      files,
      onSaved: () => resolve(true),
      onCancel: () => resolve(false),
    }).then((shown) => {
      // Every file is there as it is: nothing to review.
      if (!shown) resolve(true);
    });
  });
}

/**
 * Deploy the local cloud of a repo in one press: read the code, write the files (you review and
 * save them: nothing is written before Save), check Docker, start the local copy, wait until
 * it answers, and make the resources that the code needs in it. A step that cannot go on stops the deploy with a note that says what to do; press
 * Deploy again and it goes on from there.
 */
export async function deployLocal(
  repoId: string,
  id: CloudId,
  confirmed = false,
): Promise<boolean> {
  const before = useCloud.getState().deploy[repoId];
  if (before?.busy && !confirmed) return false;
  const marks: Record<DeployStep, StepMark> = {
    ...marksOf(entry(repoId), id),
    start: 'todo',
    ready: 'todo',
    make: 'todo',
  };
  const mark = (step: DeployStep, m: StepMark, note: string | null = null, busy = true) => {
    marks[step] = m;
    putRun(repoId, { marks: { ...marks }, note, busy });
  };
  const stopAt = (step: DeployStep, m: 'fail' | 'wait', note: string) => {
    mark(step, m, note, false);
    return false;
  };

  mark('read', 'doing');
  if (entry(repoId).detect === null) await loadCloud(repoId);
  mark('read', 'done');

  mark('files', 'doing');
  if (!hasComposeFile(repoId)) {
    await loadFiles(repoId);
    const files = entry(repoId).files;
    if (!files || files.length === 0)
      return stopAt('files', 'fail', entry(repoId).problem ?? 'Moss could not make the files.');
    mark('files', 'wait', 'Review the files, then press Save. The deploy goes on after the save.');
    if (!(await reviewAndWait(repoId, files)))
      return stopAt(
        'files',
        'wait',
        'The files are not written yet. Press Deploy to review them again.',
      );
    await loadCloud(repoId);
    if (!hasComposeFile(repoId))
      return stopAt('files', 'fail', `${COMPOSE_PATH} is not in the repo after the save.`);
  }
  mark('files', 'done');

  mark('docker', 'doing');
  await refreshStatus(repoId, true);
  const why = cannotStart(repoId);
  if (why) return stopAt('docker', 'fail', why);
  mark('docker', 'done');

  if (statusOf(entry(repoId), id)?.state !== 'running') {
    if (useCloud.getState().heavy[repoId] === true && !confirmed) {
      mark('start', 'wait', 'Answer the question about Docker to go on.', true);
      useCloud.setState((s) => ({ asking: { ...s.asking, [repoId]: id } }));
      return false;
    }
    mark('start', 'doing');
    if (!(await composeAction(repoId, id, 'up')))
      return stopAt(
        'start',
        'fail',
        entry(repoId).problem ?? `Docker did not start ${providerDef(id).name}.`,
      );
  }
  mark('start', 'done');

  mark('ready', 'doing');
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    await refreshStatus(repoId);
    ready = statusOf(entry(repoId), id)?.state === 'running';
    if (!ready) await sleep(1000);
  }
  if (!ready)
    return stopAt(
      'ready',
      'fail',
      'It started, but it does not answer on its port yet. Look at the log of Docker.',
    );
  mark('ready', 'done');

  mark('make', 'doing');
  if (toMake(entry(repoId), id).length > 0) {
    // A copy that has just started can take some seconds to answer.
    const report = await makeResources(repoId, id, 20);
    if (!report)
      return stopAt('make', 'fail', entry(repoId).problem ?? 'Moss could not make the resources.');
    if (report.failed > 0)
      return stopAt(
        'make',
        'fail',
        `${report.failed} of ${report.results.length} resources were not made. The list says why.`,
      );
  }
  mark('make', 'done', null, false);
  return true;
}

/** Forget the marks of the last deploy (they show what Moss knows now again). */
export function clearDeploy(repoId: string): void {
  putRun(repoId, null);
}

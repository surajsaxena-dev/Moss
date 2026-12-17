/**
 * The local cloud of step 5: copies of the cloud services that the code
 * calls, running on this Mac in Docker (the emulators of Floci).
 *
 * - AWS on port 4566, Azure on 4577, Google Cloud on 4588 and Oracle Cloud on 4599.
 * - What the code calls comes from `cloud.detect`; the files that Moss would
 *   write from `cloud.files`; the state of each emulator from `cloud.status`.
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
  type CloudStatus,
  type ComposeInfo,
  type EngineInfo,
  type ProposedFile,
  readCompose,
  readEngine,
  readFiles,
  readGitignore,
  readPs,
  readSdks,
  readStarted,
  readStatus,
  type Sdk,
} from './contract.ts';
import { clean, tailOf } from './phases.ts';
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
    emulator: 'Floci',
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
    emulator: 'Floci AZ',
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
    emulator: 'Floci GCP',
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
    emulator: 'Floci OCI',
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
}>(() => ({ byRepo: {}, front: {}, heavy: {}, asking: {} }));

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
      ? { detect: readSdks(detect.value) }
      : { detect: entry(repoId).detect ?? [] }),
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
}

/** The answer of the second question: start with control of Docker. */
export async function confirmDocker(repoId: string): Promise<boolean> {
  const id = useCloud.getState().asking[repoId];
  dropAsking(repoId);
  return id ? startCloud(repoId, id, true) : false;
}

async function composeAction(repoId: string, id: CloudId, action: 'up' | 'down'): Promise<boolean> {
  if (!(await ensureShell(repoId, action))) return false;
  const busy = action === 'up' ? 'starting' : 'stopping';
  put(repoId, { busy: { ...entry(repoId).busy, [id]: busy }, problem: null, log: '' });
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

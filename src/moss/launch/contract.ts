/**
 * What Gusto asks of Enigma (the crate enigma-run), and how the page reads the answers.
 *
 * - `launch.plan { repoId }` gives the six steps of the launch path.
 * - `run.start { repoId, taskId, cols, rows }` runs a task in a task terminal. Its exit code comes as
 *   the event "term.exit". `run.ports { repoId }` lists the ports that the terminals listen on.
 * - `cloud.detect`, `cloud.files`, `cloud.status` and `ship.files` serve the local cloud and Ship.
 *   `cloud.detect` also gives the resources that the code needs; `cloud.make` makes them.
 * - `containers.compose`, `containers.compose.run` and `containers.compose.ps` start and stop the
 *   local cloud (the shapes are those of the containers calls of Rumi).
 *
 * An answer is data from outside the page: each reader below takes any value and gives a safe
 * shape, so a missing or odd field never breaks a screen.
 */

export type Level = 'ok' | 'bad' | 'note' | 'dim';

/** One fact of a step, with the file or the command that shows it. */
export interface Fact {
  text: string;
  source: string;
  level: Level;
}

/** A consent that a step needs: terminals ("shell") or changes ("write"). */
export type Need = 'shell' | 'write';

export interface PlanStep {
  id: string;
  name: string;
  does: string;
  /** The command that the step runs, or null when the step only reads or has nothing to run. */
  command: string | null;
  /** The folder of the command, relative to the repo ("" for the repo folder). */
  cwd: string;
  needs: Need[];
  facts: Fact[];
  why: string;
  /** False when the step has nothing to run yet (the repo has no way to start here). */
  runnable: boolean;
  /** The id of the task that `run.start` runs for this step, or null when the step has none. */
  taskId: string | null;
}

export interface LaunchPlan {
  steps: PlanStep[];
}

const str = (v: unknown, max = 4000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The level of a fact: the words of the engine are mapped to the four that the page draws. */
export function levelOf(raw: unknown): Level {
  const v = str(raw, 24).toLowerCase();
  if (['ok', 'good', 'pass', 'passed', 'success', 'found', 'allowed'].includes(v)) return 'ok';
  if (['bad', 'fail', 'failed', 'error', 'err', 'missing', 'broken'].includes(v)) return 'bad';
  if (['note', 'warn', 'warning', 'attention', 'needs', 'todo', 'hue'].includes(v)) return 'note';
  return 'dim';
}

export function readFact(raw: unknown): Fact | null {
  const o = obj(raw);
  const text = str(o.text, 400).trim();
  if (!text) return null;
  return { text, source: str(o.source, 200).trim(), level: levelOf(o.level) };
}

export function readStep(raw: unknown, index: number): PlanStep | null {
  const o = obj(raw);
  const name = str(o.name, 60).trim();
  if (!name) return null;
  const command = str(o.command, 1000).trim();
  const needs = list(o.needs).filter((n): n is Need => n === 'shell' || n === 'write');
  return {
    id: str(o.id, 80).trim() || `step-${index + 1}`,
    name,
    does: str(o.does, 1000).trim(),
    command: command || null,
    cwd: str(o.cwd, 400).trim(),
    needs,
    facts: list(o.facts)
      .map(readFact)
      .filter((f): f is Fact => f !== null)
      .slice(0, 24),
    why: str(o.why, 1200).trim(),
    runnable: o.runnable !== false,
    taskId: str(o.taskId, 400).trim() || null,
  };
}

/** The plan of an answer of `launch.plan`. A plan with no step is not a plan. */
export function readPlan(raw: unknown): LaunchPlan | null {
  const o = obj(raw);
  const steps = list(o.steps ?? (Array.isArray(raw) ? raw : []))
    .map(readStep)
    .filter((s): s is PlanStep => s !== null)
    .slice(0, 12);
  return steps.length > 0 ? { steps } : null;
}

// ---- the local cloud ----------------------------------------------------------------------------

export type CloudId = 'aws' | 'azure' | 'gcp' | 'oci';
export const CLOUD_IDS: readonly CloudId[] = ['aws', 'azure', 'gcp', 'oci'];

export function cloudIdOf(raw: unknown): CloudId | null {
  const v = str(raw, 24)
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (v === 'aws' || v === 'amazon') return 'aws';
  if (v === 'azure' || v === 'microsoft') return 'azure';
  if (v === 'gcp' || v === 'google' || v === 'googlecloud') return 'gcp';
  if (v === 'oci' || v === 'oracle' || v === 'oraclecloud') return 'oci';
  return null;
}

/** What the code calls: a provider, its services, and the file that shows it. */
export interface Sdk {
  provider: CloudId;
  services: string[];
  file: string;
  line: number | null;
}

export function readSdks(raw: unknown): Sdk[] {
  const o = obj(raw);
  const rows = Array.isArray(raw)
    ? raw
    : list(o.providers ?? o.clouds ?? o.sdks ?? o.uses ?? o.calls);
  const out: Sdk[] = [];
  for (const r of rows) {
    const row = obj(r);
    const provider = cloudIdOf(row.provider);
    if (!provider) continue;
    const rowFile = str(row.file ?? row.source ?? list(row.files)[0], 300).trim();
    const rowLine = typeof row.line === 'number' && row.line > 0 ? Math.floor(row.line) : null;
    // A service is a name, or a name with the file that shows it.
    for (const s of list(row.services).slice(0, 30)) {
      const sv = typeof s === 'string' ? { name: s, file: '', line: null } : obj(s);
      const name = str(sv.name, 40).trim();
      if (!name) continue;
      const line = typeof sv.line === 'number' && sv.line > 0 ? Math.floor(sv.line) : rowLine;
      out.push({
        provider,
        services: [name],
        file: str(sv.file, 300).trim() || rowFile,
        line,
      });
    }
    // A cloud with an SDK and no service that Moss knows: the cloud itself is what the code calls.
    if (list(row.services).length === 0 && (rowFile || list(row.sdks).length > 0))
      out.push({ provider, services: [], file: rowFile, line: rowLine });
  }
  return out.slice(0, 60);
}

/**
 * How sure Moss is of a resource: a literal name in infrastructure code or in a call of an SDK
 * ('sure'), a value of a setting or a default in the code ('likely'), or a name made from a sign
 * ('guess').
 */
export type Certainty = 'sure' | 'likely' | 'guess';

/** A resource that the code needs in its cloud (`cloud.detect`): a bucket, a queue, a table… */
export interface CloudResource {
  provider: CloudId;
  /** "S3", "Pub/Sub": as the services of `cloud.detect`. */
  service: string;
  /** "bucket", "queue", "topic", "table", "secret"… */
  kind: string;
  /** null when no file names it. */
  name: string | null;
  /** Where Moss found it: "terraform", "cloudformation", "serverless", "cdk", "call", "settings", "env" or "sdk". */
  from: string;
  file: string;
  line: number | null;
  sure: Certainty;
  /** How many places name it. */
  places: number;
  /** The setting that holds it ("ORDERS_QUEUE_URL"). */
  env: string | null;
  /** Moss can make it in the local cloud. */
  make: boolean;
}

export function readResources(raw: unknown): CloudResource[] {
  const out: CloudResource[] = [];
  for (const r of list(obj(raw).resources).slice(0, 200)) {
    const o = obj(r);
    const provider = cloudIdOf(o.provider);
    const service = str(o.service, 40).trim();
    const kind = str(o.kind, 24).trim();
    if (!provider || !service || !kind) continue;
    const line = typeof o.line === 'number' && o.line > 0 ? Math.floor(o.line) : null;
    out.push({
      provider,
      service,
      kind,
      name: str(o.name, 256).trim() || null,
      from: str(o.from, 24).trim(),
      file: str(o.file, 300).trim(),
      line,
      sure: o.sure === 'sure' || o.sure === 'likely' ? o.sure : 'guess',
      places: typeof o.places === 'number' && o.places > 0 ? Math.floor(o.places) : 1,
      env: str(o.env, 128).trim() || null,
      make: o.make === true,
    });
  }
  return out;
}

/** What `cloud.make` did to one resource. */
export interface MadeResource {
  service: string;
  kind: string;
  name: string;
  /** 'made', 'there' (an earlier run made it) or 'failed'. */
  state: 'made' | 'there' | 'failed';
  /** What the local cloud answered, when it failed. */
  message: string;
}

export interface MadeReport {
  results: MadeResource[];
  made: number;
  there: number;
  failed: number;
}

export function readMade(raw: unknown): MadeReport {
  const o = obj(raw);
  const results: MadeResource[] = [];
  for (const r of list(o.results).slice(0, 200)) {
    const m = obj(r);
    const state = m.state === 'made' || m.state === 'there' ? m.state : 'failed';
    results.push({
      service: str(m.service, 40).trim(),
      kind: str(m.kind, 24).trim(),
      name: str(m.name, 256).trim(),
      state,
      message: str(m.message, 400).trim(),
    });
  }
  const count = (s: MadeResource['state']) => results.filter((r) => r.state === s).length;
  return { results, made: count('made'), there: count('there'), failed: count('failed') };
}

/** A file that Moss proposes to write: its path, its text and why. */
export interface ProposedFile {
  path: string;
  text: string;
  why: string;
  /** Each line of the file, in plain words (the local cloud files have it). */
  explain?: string[];
  /** Add the text at the end of the file that is there (a line of .gitignore), not instead of it. */
  append?: boolean;
}

export function readFiles(raw: unknown): ProposedFile[] {
  const o = obj(raw);
  const rows = Array.isArray(raw) ? raw : list(o.files);
  const out: ProposedFile[] = [];
  for (const r of rows) {
    const row = obj(r);
    const path = str(row.path, 300).trim();
    if (!path || typeof row.text !== 'string') continue;
    out.push({
      path,
      text: row.text.slice(0, 400_000),
      why: str(row.why, 400).trim(),
      explain: list(row.explain)
        .map((l) => str(l, 400).trim())
        .filter(Boolean)
        .slice(0, 40),
    });
  }
  return out.slice(0, 12);
}

export type EmulatorState = 'running' | 'stopped' | 'starting' | 'stopping' | 'unknown';

export interface CloudStatus {
  id: CloudId;
  state: EmulatorState;
  /** The address of the console of the emulator, or null (a cloud with no console page has none). */
  console: string | null;
  /** False for an emulator that serves no console page yet (Google Cloud, Oracle Cloud). */
  hasConsole: boolean;
  port: number | null;
  /** The image of the emulator, with its fixed version, as Enigma pins it: "floci/floci:2.7.0". */
  image: string | null;
}

export function readStatus(raw: unknown): Partial<Record<CloudId, CloudStatus>> {
  const o = obj(raw);
  const rows = Array.isArray(raw) ? raw : list(o.providers ?? o.status ?? o.emulators);
  const out: Partial<Record<CloudId, CloudStatus>> = {};
  for (const r of rows) {
    const row = obj(r);
    const id = cloudIdOf(row.id ?? row.provider);
    if (!id) continue;
    const s = str(row.state, 20).toLowerCase();
    // Enigma says `running` (a boolean) and the state of the container ("running", "exited" ...).
    const state: EmulatorState =
      row.running === true || s === 'running' || s === 'up'
        ? 'running'
        : s === 'starting' || s === 'created' || s === 'restarting'
          ? 'starting'
          : s === 'stopping' || s === 'removing'
            ? 'stopping'
            : row.running === false ||
                s === 'stopped' ||
                s === 'down' ||
                s === 'exited' ||
                s === 'absent' ||
                s === ''
              ? 'stopped'
              : 'unknown';
    const url = str(row.console ?? row.consoleUrl ?? row.address, 300);
    out[id] = {
      id,
      state,
      // An emulator with no console page (`hasConsole: false`) has no address to open.
      console: row.hasConsole !== false && /^https?:\/\//i.test(url) ? url : null,
      hasConsole: row.hasConsole !== false,
      port: typeof row.port === 'number' ? row.port : null,
      image: str(row.image, 120).trim() || null,
    };
  }
  return out;
}

/** The container engine of this Mac: Docker or Podman, its version when it runs, and what to say when it does not. */
export interface EngineInfo {
  kind: 'docker' | 'podman' | null;
  version: string | null;
  message: string | null;
}

export function readEngine(raw: unknown): EngineInfo | null {
  const e = obj(obj(raw).engine);
  if (Object.keys(e).length === 0) return null;
  return {
    kind: e.kind === 'docker' || e.kind === 'podman' ? e.kind : null,
    version: str(e.version, 40).trim() || null,
    message: str(e.message, 300).trim() || null,
  };
}

/** The compose files of a repo (containers.compose). */
export interface ComposeInfo {
  files: Array<{ path: string; services: string[] }>;
  engine: 'docker' | 'podman' | null;
}

export function readCompose(raw: unknown): ComposeInfo {
  const o = obj(raw);
  const files = list(o.files).flatMap((f) => {
    const r = obj(f);
    const path = str(r.path, 300);
    return path
      ? [
          {
            path,
            services: list(r.services)
              .map((s) => str(s, 80))
              .filter(Boolean),
          },
        ]
      : [];
  });
  const e = o.engine;
  return { files, engine: e === 'docker' || e === 'podman' ? e : null };
}

/** The services that Docker runs for the compose files of a repo (containers.compose.ps). */
export function readPs(raw: unknown): Array<{ name: string; state: string }> {
  const o = obj(raw);
  const rows = Array.isArray(raw) ? raw : list(o.containers ?? o.services);
  return rows.flatMap((r) => {
    const row = obj(r);
    const name = str(row.service ?? row.name, 80);
    return name ? [{ name, state: str(row.state, 24).toLowerCase() }] : [];
  });
}

/**
 * The line that `cloud.files` asks to add to `.gitignore` (so the settings of this Mac never reach
 * git), as a file to append to, or null when git ignores it already.
 */
export function readGitignore(raw: unknown): ProposedFile | null {
  const g = obj(obj(raw).gitignore);
  const file = str(g.file, 200).trim();
  const line = str(g.line, 200).trim();
  if (g.needed !== true || !file || !line) return null;
  return {
    path: file,
    text: `${line}\n`,
    why: str(g.why, 300).trim() || 'So these settings never reach git.',
    append: true,
  };
}

/** The answer of `run.start` and `containers.compose.run`: the terminal that runs the task. */
export interface Started {
  terminalId: string;
  scrollback: string;
  seq: number;
}

export function readStarted(raw: unknown): Started | null {
  const o = obj(raw);
  const t = obj(o.terminal);
  const id = str(t.id, 40);
  if (!id) return null;
  return { terminalId: id, scrollback: str(o.scrollback, 1_100_000), seq: Number(o.seq) || 0 };
}

export interface Port {
  termId: string;
  port: number;
  address: string;
}

export function readPorts(raw: unknown): Port[] {
  return list(obj(raw).ports).flatMap((p) => {
    const r = obj(p);
    return typeof r.port === 'number' && typeof r.termId === 'string'
      ? [{ termId: r.termId, port: r.port, address: str(r.address, 60) }]
      : [];
  });
}

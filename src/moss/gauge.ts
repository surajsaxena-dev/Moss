/**
 * Gauge in the page: the read of the code, the load estimate, the processes
 * now, and the deploy files (services/gauge.ts in the kernel).
 *
 * - The inputs of the estimate stay in this browser, for each repo.
 * - Each number says where it comes from: measured, from the code, from your
 *   input, or assumed.
 * - The kernel makes the deploy files. The page only shows them and asks
 *   the kernel to write them (with the consent "write").
 */
import { kernel } from '@rumi/app-sdk';
import { create } from 'zustand';
import type {
  Cloud,
  DeployFormat,
  DeployPlan,
  GaugeCode,
  LoadInputs,
  LoadPlan,
  Machine,
  Measured,
  Risk,
} from '../gauge-types.ts';
import { toast } from '../ui/toast.ts';

export type {
  Cloud,
  DeployFormat,
  DeployPlan,
  GaugeCode,
  LoadInputs,
  LoadPlan,
  Machine,
  Measured,
  Risk,
};

export interface NowRow {
  kind: 'terminal' | 'kernel' | 'debug' | 'test';
  label: string;
  name: string;
  pid: number;
  processes: number;
  threads: number | null;
  cpuPercent: number | null;
  rssMb: number | null;
  openFiles: number | null;
  sockets: number | null;
}

export interface RuntimeMetrics {
  loopDelayMs: { p50: number; p99: number; max: number } | null;
  loopUse: number | null;
  gcShare: number | null;
  heapMb: number | null;
  rssMb: number | null;
  threads: number | null;
  requests: number | null;
  cpuMs: number | null;
}

export interface GaugeNow {
  rows: NowRow[];
  runtime: Array<{ id: string; program: string; metrics: RuntimeMetrics }>;
  db: Array<{ engine: string; count: number }>;
  machine: Machine;
  at: number;
}

export interface DeployState {
  key: string;
  plan: DeployPlan;
  existing: Array<{ path: string; state: 'new' | 'same' | 'changed' }>;
}

const KEY_INPUTS = 'rumi.moss.gauge.inputs';

interface GaugeStore {
  code: Record<string, { code: GaugeCode; at: string } | undefined>;
  codeLoading: Record<string, boolean>;
  codeError: Record<string, string | null>;
  inputs: Record<string, LoadInputs>;
  load: Record<string, { plan: LoadPlan; measured: Measured[]; machine: Machine } | undefined>;
  loadLoading: Record<string, boolean>;
  defaults: LoadInputs | null;
  now: Record<string, GaugeNow | undefined>;
  deploy: Record<string, DeployState | undefined>;
  deployLoading: Record<string, boolean>;
  /** The choices of the Deploy view of each repo. */
  format: Record<string, DeployFormat>;
  cloud: Record<string, Cloud>;
}

function readInputs(): Record<string, LoadInputs> {
  try {
    const raw = localStorage.getItem(KEY_INPUTS);
    return raw ? (JSON.parse(raw) as Record<string, LoadInputs>) : {};
  } catch {
    return {};
  }
}

export const useGauge = create<GaugeStore>(() => ({
  code: {},
  codeLoading: {},
  codeError: {},
  inputs: readInputs(),
  load: {},
  loadLoading: {},
  defaults: null,
  now: {},
  deploy: {},
  deployLoading: {},
  format: {},
  cloud: {},
}));

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The default inputs (the same as the kernel), until the kernel sends its own. */
export const FALLBACK_INPUTS: LoadInputs = {
  users: 10_000,
  onlineAtPeak: 0.08,
  requestsPerUserMinute: 5,
  dataPerUserMonthKb: 40,
  growthPerMonth: 0.05,
  headroom: 0.4,
};

export function inputsOf(repoId: string, s = useGauge.getState()): LoadInputs {
  return s.inputs[repoId] ?? s.defaults ?? FALLBACK_INPUTS;
}

export async function loadCode(repoId: string, fresh = false): Promise<void> {
  useGauge.setState((s) => ({ codeLoading: { ...s.codeLoading, [repoId]: true } }));
  try {
    const r = await kernel.call<{ code: GaugeCode; at: string }>(
      'gauge.code',
      { repoId, ...(fresh ? { fresh: true } : {}) },
      125_000,
    );
    useGauge.setState((s) => ({
      code: { ...s.code, [repoId]: r },
      codeError: { ...s.codeError, [repoId]: null },
    }));
  } catch (e) {
    useGauge.setState((s) => ({ codeError: { ...s.codeError, [repoId]: message(e) } }));
  } finally {
    useGauge.setState((s) => ({ codeLoading: { ...s.codeLoading, [repoId]: false } }));
  }
}

let loadSeq = 0;

export async function loadPlan(repoId: string): Promise<void> {
  const seq = ++loadSeq;
  useGauge.setState((s) => ({ loadLoading: { ...s.loadLoading, [repoId]: true } }));
  try {
    const inputs = useGauge.getState().inputs[repoId];
    const r = await kernel.call<{
      plan: LoadPlan;
      measured: Measured[];
      machine: Machine;
      defaults: LoadInputs;
    }>('gauge.load', { repoId, ...(inputs ? { inputs } : {}) }, 125_000);
    // An older answer does not replace a newer one (a drag sends many).
    if (seq !== loadSeq) return;
    useGauge.setState((s) => ({
      load: { ...s.load, [repoId]: { plan: r.plan, measured: r.measured, machine: r.machine } },
      defaults: r.defaults,
    }));
  } catch (e) {
    if (seq === loadSeq) toast(message(e), { tone: 'error' });
  } finally {
    if (seq === loadSeq)
      useGauge.setState((s) => ({ loadLoading: { ...s.loadLoading, [repoId]: false } }));
  }
}

let planTimer = 0;

/** Change one input. The estimate comes again after a short pause (a drag of the slider sends many). */
export function setInput<K extends keyof LoadInputs>(
  repoId: string,
  key: K,
  value: LoadInputs[K],
): void {
  useGauge.setState((s) => {
    const inputs = { ...s.inputs, [repoId]: { ...inputsOf(repoId, s), [key]: value } };
    try {
      localStorage.setItem(KEY_INPUTS, JSON.stringify(inputs));
    } catch {
      // A private window: the inputs stay for this page only.
    }
    return { inputs };
  });
  window.clearTimeout(planTimer);
  planTimer = window.setTimeout(() => {
    void loadPlan(repoId);
    const d = useGauge.getState().deploy[repoId];
    if (d) void loadDeploy(repoId);
  }, 180);
}

export function resetInputs(repoId: string): void {
  useGauge.setState((s) => {
    const inputs = { ...s.inputs };
    delete inputs[repoId];
    try {
      localStorage.setItem(KEY_INPUTS, JSON.stringify(inputs));
    } catch {
      // A private window.
    }
    return { inputs };
  });
  void loadPlan(repoId);
}

export async function loadNow(repoId: string): Promise<void> {
  try {
    const r = await kernel.call<Omit<GaugeNow, 'at'>>('gauge.now', { repoId }, 25_000);
    useGauge.setState((s) => ({ now: { ...s.now, [repoId]: { ...r, at: Date.now() } } }));
  } catch {
    // The numbers stay as they were.
  }
}

export function formatOf(repoId: string, s = useGauge.getState()): DeployFormat {
  return s.format[repoId] ?? 'helm';
}

export function cloudOf(repoId: string, s = useGauge.getState()): Cloud {
  return s.cloud[repoId] ?? 'aws';
}

export function setDeployChoice(
  repoId: string,
  choice: { format?: DeployFormat; cloud?: Cloud },
): void {
  useGauge.setState((s) => ({
    ...(choice.format ? { format: { ...s.format, [repoId]: choice.format } } : {}),
    ...(choice.cloud ? { cloud: { ...s.cloud, [repoId]: choice.cloud } } : {}),
  }));
  void loadDeploy(repoId);
}

/** The name of the app in the deploy files: the name of the repo. */
let appNames: Record<string, string> = {};

export function setAppName(repoId: string, name: string): void {
  appNames = { ...appNames, [repoId]: name };
}

let deploySeq = 0;

export async function loadDeploy(repoId: string): Promise<void> {
  const seq = ++deploySeq;
  const s = useGauge.getState();
  const format = formatOf(repoId, s);
  const cloud = cloudOf(repoId, s);
  const inputs = inputsOf(repoId, s);
  const name = appNames[repoId];
  useGauge.setState((x) => ({ deployLoading: { ...x.deployLoading, [repoId]: true } }));
  try {
    const r = await kernel.call<{ plan: DeployPlan; existing: DeployState['existing'] }>(
      'gauge.deploy',
      { repoId, inputs, format, cloud, ...(name ? { name } : {}) },
      125_000,
    );
    if (seq !== deploySeq) return;
    useGauge.setState((x) => ({
      deploy: {
        ...x.deploy,
        [repoId]: { key: `${format}:${cloud}`, plan: r.plan, existing: r.existing },
      },
    }));
  } catch (e) {
    if (seq === deploySeq) toast(message(e), { tone: 'error' });
  } finally {
    if (seq === deploySeq)
      useGauge.setState((x) => ({ deployLoading: { ...x.deployLoading, [repoId]: false } }));
  }
}

/** Write the deploy files into the repo. The kernel makes them again from the same inputs. */
export async function writeDeploy(repoId: string, paths?: string[]): Promise<boolean> {
  const s = useGauge.getState();
  const name = appNames[repoId];
  try {
    const r = await kernel.call<{ written: string[]; same: string[] }>(
      'gauge.write',
      {
        repoId,
        inputs: inputsOf(repoId, s),
        format: formatOf(repoId, s),
        cloud: cloudOf(repoId, s),
        ...(name ? { name } : {}),
        ...(paths ? { paths } : {}),
      },
      125_000,
    );
    toast(
      r.written.length === 0
        ? 'The files in the repo are the same already.'
        : `Wrote ${r.written.length} ${r.written.length === 1 ? 'file' : 'files'} to deploy/.`,
    );
    void loadDeploy(repoId);
    return true;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return false;
  }
}

/** The risks of one file of the repo, from the last read of the code. */
export function risksOf(repoId: string, path: string, s = useGauge.getState()): Risk[] {
  return s.code[repoId]?.code.risks.filter((r) => r.file === path || r.other?.file === path) ?? [];
}

export {
  count,
  money,
  size,
  sliderToUsers,
  USERS_MAX,
  USERS_MIN,
  users,
  usersToSlider,
} from './gaugewords.ts';

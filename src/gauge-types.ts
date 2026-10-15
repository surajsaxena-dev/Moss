/**
 * The data of Gauge, a tool of Moss in every IDE.
 *
 * Gauge reads the code of a repo with no run ("Code", "Data", "Deploy"), and
 * it estimates what the repo needs for a number of users ("Load"). Each
 * number tells where it comes from: measured, read from the code, from your
 * input, or assumed.
 *
 * All paths are repo paths ("api/server.ts"). Lines are 1-based.
 *
 * These are the types of @rumi/gauge (services/gauge/src/types.ts in Rumi).
 * The kernel makes the data, and Moss only shows it, so Moss keeps a copy of
 * the types only. Keep them in step with the kernel of Rumi.
 */

/** A file of the repo, as the worker read it. Secret files never come here. */
export interface CodeFile {
  path: string;
  text: string;
}

export type CodeLanguage = 'ts' | 'js' | 'python' | 'java' | 'go';

/** Where a number comes from. */
export type Source = 'measured' | 'code' | 'input' | 'assumed';

// ---------------------------------------------------------------------------
// Code: time and space
// ---------------------------------------------------------------------------

/** How the cost grows: "ok" stays flat, "grows" grows with n, "heavy" grows faster than n, or has no limit. */
export type Tone = 'ok' | 'grows' | 'heavy';

export interface Estimate {
  /** The function, method, class or component, for example "totalOf" or "OrderCache". */
  name: string;
  kind: 'function' | 'method' | 'class' | 'component';
  language: CodeLanguage;
  file: string;
  line: number;
  /** Big-O of the time, for example "O(n·m)". For a class: its most costly method. */
  time: string;
  /** Big-O of the extra space, for example "O(1)", or "no limit" for a store that only grows. */
  space: string;
  timeTone: Tone;
  spaceTone: Tone;
  /** The reason, in plain words, with the line: "a search in prices in a loop over items (line 18)". */
  why: string;
  /** A plain fix, when one is clear: "A map of prices makes it O(n)." */
  fix?: string | undefined;
  /** The line that makes the cost (for "Go to the line"). */
  hotLine: number;
}

// ---------------------------------------------------------------------------
// Code: risks under load
// ---------------------------------------------------------------------------

export type RiskKind =
  /** A blocking call in a request handler or an async function (readFileSync, time.sleep in async def). */
  | 'blocks-event-loop'
  /** A blocking call while a lock is held, or a long sleep in a thread of a pool. */
  | 'blocks-thread'
  /** Two places take the same two locks in a different order. */
  | 'lock-order'
  /** A query or a request in a loop. */
  | 'n-plus-one'
  /** A network call with no timeout. */
  | 'no-timeout'
  /** The pools of all replicas need more connections than the database gives. */
  | 'pool-edge'
  /** A queue, a cache or a list that only grows. */
  | 'no-limit'
  /** A thread pool or goroutines with no limit. */
  | 'unbounded-threads'
  /** A whole table read into memory. */
  | 'reads-all-rows';

export interface Risk {
  kind: RiskKind;
  severity: 'high' | 'medium' | 'low';
  language: CodeLanguage;
  file: string;
  line: number;
  /** The second place, for "lock-order": the other order. */
  other?: { file: string; line: number } | undefined;
  /** A short title: "Blocks the event loop". */
  title: string;
  /** The plain detail: "readFileSync in a request handler. Under load, all requests wait for the disk." */
  detail: string;
  /** The code that the risk is about, for example "readFileSync". */
  code?: string | undefined;
  /** A plain fix: "Use await readFile." */
  fix?: string | undefined;
}

// ---------------------------------------------------------------------------
// Code: threads and pools
// ---------------------------------------------------------------------------

export interface Pool {
  kind:
    | 'event-loop'
    | 'libuv'
    | 'thread-pool'
    | 'process-pool'
    | 'db-pool'
    | 'http-agent'
    | 'goroutines'
    | 'workers';
  /** "ThreadPoolExecutor", "pg pool", "event loop". */
  name: string;
  /** The size, or null when the code sets no size (then `defaultSize` tells the runtime default). */
  size: number | null;
  defaultSize?: number | null | undefined;
  unit: 'threads' | 'connections' | 'processes' | 'goroutines';
  file: string | null;
  line: number;
  source: Source;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export type Engine =
  | 'postgres'
  | 'mysql'
  | 'sqlite'
  | 'mongodb'
  | 'redis'
  | 'dynamodb'
  | 'elasticsearch'
  | 'kafka'
  | 'rabbitmq'
  | 'other';

export interface Column {
  name: string;
  /** The type as the schema writes it. */
  type: string;
  /** Estimated bytes of one value. */
  bytes: number;
}

export interface Table {
  name: string;
  columns: Column[];
  /** Estimated bytes of one row, with the overhead of the engine. */
  rowBytes: number;
  /** Where the schema is: a migration, a SQL file, a Prisma schema, an entity class. */
  file: string;
  line: number;
}

export interface DataStore {
  engine: Engine;
  /** The client library and its version: "pg 8.11", "ioredis 5", "psycopg 3". */
  client: string;
  /** The size of its pool, when the code sets one. */
  pool: number | null;
  /** What it stores: "the email queue", or the table names. */
  purpose: string;
  file: string;
  line: number;
  tables: Table[];
}

// ---------------------------------------------------------------------------
// The parts of the repo
// ---------------------------------------------------------------------------

export type PartKind = 'web' | 'api' | 'worker' | 'ios' | 'android' | 'desktop' | 'cli' | 'library';

export interface Part {
  /** A stable id: "api", "worker", "web". */
  id: string;
  kind: PartKind;
  name: string;
  /** "Node 22", "Python 3.12", "Java 21", "Go 1.23", "React", "Swift". */
  runtime: string;
  /** The folder of the part. "" for the root. */
  dir: string;
  entry: string | null;
  port: number | null;
  /** The Dockerfile of the part, when the repo has one. */
  dockerfile: string | null;
  /** The environment variables that the code reads (names only). */
  env: string[];
  /** The names of the env variables that look like secrets (they become secret references). */
  secrets: string[];
  /** The data stores that this part uses (index into `GaugeCode.data`). */
  uses: number[];
  /** A health route, when the code has one ("/healthz"). */
  health: string | null;
}

export interface Platforms {
  web: boolean;
  ios: boolean;
  android: boolean;
  desktop: boolean;
  server: boolean;
}

/** The result of the read of the code. */
export interface GaugeCode {
  files: number;
  /** Files that Gauge did not read: too large, or too many. */
  skipped: number;
  languages: CodeLanguage[];
  estimates: Estimate[];
  risks: Risk[];
  pools: Pool[];
  data: DataStore[];
  parts: Part[];
  platforms: Platforms;
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

export interface LoadInputs {
  /** The number of users that you expect. */
  users: number;
  /** The share of users online at the peak (0..1). */
  onlineAtPeak: number;
  /** Requests of one online user in one minute. */
  requestsPerUserMinute: number;
  /** New data of one user in one month, in KB. */
  dataPerUserMonthKb: number;
  /** Growth of the users in one month (0..1). */
  growthPerMonth: number;
  /** Spare capacity on top of the need (0..1). */
  headroom: number;
}

/** What Moss measured on this computer for one part (from a run with Gauge). */
export interface Measured {
  partId: string;
  /** CPU time for one request, in ms. */
  cpuMsPerRequest: number | null;
  /** Extra memory for one request in flight, in MB. */
  memoryMbPerRequest: number | null;
  /** Memory at rest, in MB. */
  restMb: number | null;
  threads: number | null;
  /** How Moss measured it: "the last run of pnpm dev". */
  how: string;
}

export interface Machine {
  cores: number;
  memoryGb: number;
  /** "this Mac". */
  label: string;
}

export interface PartPlan {
  partId: string;
  kind: PartKind;
  /** Requests a second at the peak (0 for a static web app). */
  rps: number;
  replicas: number;
  /** vCPU of one replica. */
  cpu: number;
  /** Memory of one replica, in MB. */
  memoryMb: number;
  /** Kubernetes requests and limits of one replica. */
  requests: { cpu: string; memory: string };
  limits: { cpu: string; memory: string };
  autoscale: { min: number; max: number; cpuPercent: number } | null;
  /** The share of the capacity in use at the peak (0..1). */
  load: number;
  source: Source;
}

export interface DataPlan {
  engine: Engine;
  /** Read and write requests a second at the peak. */
  rps: number;
  vcpu: number;
  memoryGb: number;
  storageGbYear: number;
  /** Connections at the peak: replicas × pool. */
  connections: number;
  maxConnections: number;
}

export type Cloud = 'aws' | 'gcp' | 'azure';

export interface CloudLine {
  /** "Kubernetes", "Postgres", "Redis", "Web". */
  role: string;
  /** "EKS", "RDS", "ElastiCache", "S3 + CloudFront". */
  service: string;
  /** "m7g.xlarge", "db.r7g.large". */
  type: string;
  count: number;
  /** "4 vCPU · 16 GB each". */
  detail: string;
  /** About a month, in USD, from the price table. Null when the table has no price. */
  monthlyUsd: number | null;
}

export interface CloudPlan {
  cloud: Cloud;
  lines: CloudLine[];
  monthlyUsd: number | null;
}

export interface LoadPlan {
  inputs: LoadInputs;
  peakRps: number;
  vcpu: number;
  memoryGb: number;
  storageGbYear: number;
  parts: PartPlan[];
  data: DataPlan[];
  clouds: Record<Cloud, CloudPlan>;
  local: { users: number; machine: Machine };
  /** Replicas of the busiest part for 1,000 to 1,000,000 users (for "How it grows"). */
  growth: Array<{ users: number; replicas: number }>;
  /** Warnings that come from the code at this load. */
  warnings: string[];
  /** The date of the price table, for example "2026-10". */
  pricesDate: string;
}

// ---------------------------------------------------------------------------
// Deploy
// ---------------------------------------------------------------------------

export type DeployFormat = 'helm' | 'kustomize' | 'terraform';

export interface DeployFile {
  path: string;
  text: string;
}

export interface DeployCheck {
  kind: 'secret' | 'health' | 'dockerfile' | 'port' | 'tls' | 'image' | 'migrations';
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  partId: string | null;
}

export interface DeployPlan {
  format: DeployFormat;
  cloud: Cloud | null;
  /** The files to write, under "deploy/". No file ever holds a secret value. */
  files: DeployFile[];
  checks: DeployCheck[];
}

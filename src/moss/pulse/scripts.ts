/**
 * The scripts of Pulse: a pre-request script sets a request up before it
 * goes (values, headers, a signature), and a post-response script tests the
 * answer, draws it and keeps values for the next requests.
 *
 * - Scripts never run in the page: the app blocks eval, and a script is
 *   code from the repo. Rumi runs them in a sealed worker (net.script): no
 *   files, no network, no timers, one second, 64 MB. They never see a secret.
 * - The order: the pre script of the collection, of the version, of the
 *   request; then the send; then the post script of the request, of the
 *   version, of the collection.
 * - The values that scripts set stay in memory, for the repo ("Values from
 *   scripts" on the Places page shows them, with Clear). A value that a
 *   script saves (pulse.values.save) waits in "Changes to write".
 */
import { kernel } from '@rumi/app-sdk';
import { create } from 'zustand';

export type ScriptLevel = 'collection' | 'version' | 'request';
export type ScriptPhase = 'pre' | 'post';

export interface ScriptSource {
  level: ScriptLevel;
  /** The file of the script (a .js file, or the .http file of an inline block). */
  path: string;
  text: string;
}

export interface ScriptRequest {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
}

export interface ScriptResponse {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body?: string;
  bodyBase64?: string;
  time: number;
  bytes: number;
}

export interface ScriptTest {
  name: string;
  ok: boolean;
  message?: string;
  ms: number;
}

export interface ScriptVisual {
  type: 'table' | 'bar' | 'line';
  rows?: unknown[];
  columns?: string[];
  x?: string;
  y?: string;
}

export interface ScriptSign {
  alg: 'hmac-sha256' | 'hmac-sha512';
  secret: string;
  data: string;
  encoding: 'hex' | 'base64' | 'base64url';
}

export interface ScriptResult {
  values: Record<string, string>;
  request?: ScriptRequest;
  tests: ScriptTest[];
  logs: string[];
  visual?: ScriptVisual;
  saves: Array<{ name: string; value: string }>;
  signs: ScriptSign[];
  error?: { level: string; path: string; line?: number; message: string };
  ms: number;
}

/** Run scripts in the sealed worker of Rumi. */
export async function runScripts(args: {
  repoId: string;
  phase: ScriptPhase;
  sources: ScriptSource[];
  request: ScriptRequest;
  response?: ScriptResponse;
  values: Record<string, string>;
}): Promise<ScriptResult> {
  return kernel.call<ScriptResult>(
    'net.script',
    args as unknown as Record<string, unknown>,
    10_000,
  );
}

// ---- The values of the scripts of a repo, in memory -----------------------------------------------

interface RunValues {
  byRepo: Record<string, Record<string, string>>;
  /** The last results of the scripts of each request ("repoId:path"): the studio and the page show them. */
  last: Record<string, { pre?: ScriptResult; post?: ScriptResult; at: number }>;
}

export const useRunValues = create<RunValues>(() => ({ byRepo: {}, last: {} }));

export function runValuesOf(repoId: string): Map<string, string> {
  return new Map(Object.entries(useRunValues.getState().byRepo[repoId] ?? {}));
}

export function setRunValues(repoId: string, values: Record<string, string>): void {
  useRunValues.setState((s) => ({ byRepo: { ...s.byRepo, [repoId]: { ...values } } }));
}

export function clearRunValues(repoId: string): void {
  useRunValues.setState((s) => {
    const byRepo = { ...s.byRepo };
    delete byRepo[repoId];
    return { byRepo };
  });
}

export function keepScriptResult(
  repoId: string,
  path: string,
  phase: ScriptPhase,
  r: ScriptResult,
): void {
  const key = `${repoId}:${path}`;
  useRunValues.setState((s) => ({
    last: {
      ...s.last,
      [key]: { ...(phase === 'pre' ? {} : s.last[key]), [phase]: r, at: Date.now() },
    },
  }));
}

/** The first line of a script error, in plain words, with its file and line. */
export function scriptErrorText(e: NonNullable<ScriptResult['error']>): string {
  const where = e.line ? `${e.path}, line ${e.line}` : e.path;
  return `The ${e.level} script stopped (${where}): ${e.message}`;
}

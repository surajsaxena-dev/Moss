/**
 * Connect an MCP server to the assistants of a repo: a new entry in `.mcp.json`, the file of the
 * repo that Claude Code reads for the servers of a project and that the kernel lists in
 * `assist.extras` ("from the repo"). A session still turns each server on by itself, and each call
 * of a tool still asks first.
 *
 * Moss writes the file as any file of the repo: under the consent "write", against the version it
 * read, so a change made meanwhile is never lost. The form takes no key: a server that needs one
 * reads it from the environment of your Mac, so no secret lands in the repo.
 */
import * as k from './kernel.ts';

export const MCP_FILE = '.mcp.json';

export type McpSpec =
  | { kind: 'command'; command: string; args: string[] }
  | { kind: 'url'; url: string };

/** A name that the kernel and the programs take as it is (the rule of the kernel, `extra_name_ok`). */
export function mcpNameOk(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name);
}

/** The program and its arguments from one line, with quotes kept together: `npx -y "a b"`. */
export function parseCommandLine(line: string): { command: string; args: string[] } | null {
  const words: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const m of line.matchAll(re))
    words.push(m[1]?.replace(/\\(.)/g, '$1') ?? m[2] ?? m[3] ?? '');
  const [command, ...args] = words;
  return command ? { command, args } : null;
}

/** Why the form cannot connect yet, in words, or null. */
export function mcpProblem(name: string, spec: McpSpec): string | null {
  if (!mcpNameOk(name))
    return 'A name starts with a letter or a digit and has only letters, digits, - and _ (at most 64).';
  if (spec.kind === 'command' && !spec.command.trim()) return 'Type the command that starts it.';
  if (spec.kind === 'url' && !/^https?:\/\/[^/\s]+/i.test(spec.url.trim()))
    return 'Type an address that starts with https:// (or http:// for a server on this Mac).';
  return null;
}

/** The text of `.mcp.json` with one more server. It keeps every other key as it was. */
export function withServer(json: string | null, name: string, spec: McpSpec): string {
  let root: Record<string, unknown> = {};
  if (json?.trim()) {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error(`${MCP_FILE} is not a JSON object. Fix it first.`);
    root = parsed as Record<string, unknown>;
  }
  const servers = root.mcpServers;
  if (
    servers !== undefined &&
    (typeof servers !== 'object' || servers === null || Array.isArray(servers))
  )
    throw new Error(`"mcpServers" in ${MCP_FILE} is not an object. Fix it first.`);
  const list = { ...((servers as Record<string, unknown> | undefined) ?? {}) };
  if (name in list) throw new Error(`A server named ${name} is there already.`);
  list[name] =
    spec.kind === 'command'
      ? { command: spec.command.trim(), args: spec.args }
      : { type: 'http', url: spec.url.trim() };
  return `${JSON.stringify({ ...root, mcpServers: list }, null, 2)}\n`;
}

/** Add a server to `.mcp.json` of the repo. The caller has the consent "write". */
export async function connectMcp(
  repoId: string,
  name: string,
  spec: McpSpec,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const problem = mcpProblem(name, spec);
  if (problem) return { ok: false, message: problem };
  try {
    const now = await k.readText(repoId, MCP_FILE);
    const text = withServer(now?.content ?? null, name, spec);
    await k.writeText(repoId, MCP_FILE, text, now ? now.sha : 'create');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Moss could not write it.',
    };
  }
}

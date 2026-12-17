/**
 * Assistants of your own: the pure part of their form (Settings › Assistants › Your own).
 *
 * - A program: its name on the PATH or its full path, and its arguments on one line. Quotes keep
 *   an argument with spaces together. Moss starts it for each turn and speaks the Agent Client
 *   Protocol with it.
 * - A model: an address with the chat API of OpenAI (https, or http on this Mac only) and the name
 *   of the model. A key is optional: Moss keeps it in the vault and sends it to that address only.
 *
 * The kernel checks all of it again; this gives the words before the call.
 */
import type { OwnSpec, ProfileInfo } from './model.ts';

export interface OwnForm {
  kind: OwnSpec['kind'];
  name: string;
  command: string;
  args: string;
  baseUrl: string;
  model: string;
}

export const EMPTY_FORM: OwnForm = {
  kind: 'agent',
  name: '',
  command: '',
  args: '',
  baseUrl: '',
  model: '',
};

/** `--acp --model "big one"` gives ["--acp", "--model", "big one"]. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(word);
      word = '';
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (started) out.push(word);
  return out;
}

/** The arguments on one line again: an argument with a space or a quote is quoted. */
export function joinArgs(args: readonly string[]): string {
  return args
    .map((a) => (a === '' || /[\s"']/.test(a) ? (a.includes('"') ? `'${a}'` : `"${a}"`) : a))
    .join(' ');
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The host of an address, with its port: "localhost:11434". Null for an address that is not one. */
export function hostOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl.trim()).host || null;
  } catch {
    return null;
  }
}

/** Why an address cannot be used, or null. The same rules as the kernel. */
export function addressProblem(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return 'Type the whole address, with https:// at its start.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    return 'The address starts with https://.';
  if (url.protocol === 'http:' && !LOCAL.has(url.hostname))
    return 'An address without https is only for a model on this Mac (localhost).';
  if (url.username || url.password) return 'Put a key in the key field, not in the address.';
  if (url.search || url.hash) return 'The address has no ? or # part.';
  return null;
}

/** True for a model on this Mac: it needs no key. */
export function isLocal(baseUrl: string): boolean {
  try {
    return LOCAL.has(new URL(baseUrl.trim()).hostname);
  } catch {
    return false;
  }
}

/** What is missing or wrong in the form, in words, or null when it can be sent. */
export function formProblem(form: OwnForm): string | null {
  const name = form.name.trim();
  if (!name) return 'Give it a name.';
  if ([...name].length > 40) return 'A name has at most 40 characters.';
  if (form.kind === 'agent') {
    const command = form.command.trim();
    if (!command) return 'Type the program: its name, or its full path.';
    if (!command.startsWith('/') && /\s/.test(command))
      return 'Put the arguments in their own field.';
    if (splitArgs(form.args).length > 32) return 'A program takes at most 32 arguments.';
    return null;
  }
  const bad = addressProblem(form.baseUrl);
  if (bad) return bad;
  const model = form.model.trim();
  if (!model) return 'Type the name of the model, as the address knows it.';
  if (model.length > 200 || !/^[\x21-\x7e]+$/.test(model))
    return 'The name of a model has no spaces.';
  return null;
}

export function specOf(form: OwnForm): OwnSpec {
  return form.kind === 'agent'
    ? { kind: 'agent', command: form.command.trim(), args: splitArgs(form.args) }
    : { kind: 'model', baseUrl: form.baseUrl.trim().replace(/\/+$/, ''), model: form.model.trim() };
}

export function formOf(profile: ProfileInfo): OwnForm {
  const spec = profile.own;
  if (!spec) return { ...EMPTY_FORM, name: profile.name };
  return spec.kind === 'agent'
    ? {
        ...EMPTY_FORM,
        kind: 'agent',
        name: profile.name,
        command: spec.command,
        args: joinArgs(spec.args),
      }
    : {
        ...EMPTY_FORM,
        kind: 'model',
        name: profile.name,
        baseUrl: spec.baseUrl,
        model: spec.model,
      };
}

/** One line under the name: "Program · gemini --acp" or "Model · qwen3 at localhost:11434". */
export function describeOwn(spec: OwnSpec | undefined): string {
  if (!spec) return 'Your own assistant';
  if (spec.kind === 'agent') {
    const program = spec.command.split('/').pop() ?? spec.command;
    return `Program · ${[program, joinArgs(spec.args)].filter(Boolean).join(' ')}`;
  }
  return `Model · ${spec.model} at ${hostOf(spec.baseUrl) ?? spec.baseUrl}`;
}

/** Can it answer now, and if not, why: its program is missing, or its address wants a key. */
export function ownState(profile: ProfileInfo): 'ready' | 'missing' | 'needs-key' {
  if (profile.installed === false) return 'missing';
  if (!profile.auth.signedIn && !profile.hasKey) return 'needs-key';
  return 'ready';
}

/**
 * The PATH of your login shell.
 *
 * An app that starts from the Finder or the Dock gets only a short PATH from
 * macOS. Your shell adds the folders of your tools (Homebrew, pyenv, nvm and
 * others). The kernel needs them to find git, Python, the language servers
 * and the other tools of the IDEs. So Moss asks your shell for its PATH one
 * time, at the start. When the shell does not answer in a few seconds, Moss
 * uses the PATH that it has.
 */
import { execFile } from 'node:child_process';
import { delimiter, isAbsolute } from 'node:path';

const MARK = '__MOSS_PATH__';

/**
 * The PATH between the two marks in the output of the shell, or null.
 * @param {string} output
 */
export function pathFromOutput(output) {
  const start = output.indexOf(MARK);
  const end = output.indexOf(MARK, start + MARK.length);
  if (start < 0 || end < 0) return null;
  const path = output.slice(start + MARK.length, end).trim();
  return path.includes('/') ? path : null;
}

/**
 * Join two PATH values: the first one first, with no folder twice. Only
 * absolute folders stay: a relative folder (".", "bin" or an empty part)
 * would find a tool in the current folder of a command, for example in a repo.
 * @param {string | null | undefined} first
 * @param {string | null | undefined} second
 */
export function joinPaths(first, second) {
  const out = [];
  for (const dir of `${first ?? ''}${delimiter}${second ?? ''}`.split(delimiter)) {
    if (isAbsolute(dir) && !out.includes(dir)) out.push(dir);
  }
  return out.join(delimiter);
}

/**
 * Ask the login shell for its PATH. Resolves with null when the shell fails.
 * @param {{ shell?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<string | null>}
 */
export function loginPath(options = {}) {
  const shell = options.shell ?? process.env.SHELL ?? '/bin/zsh';
  if (!shell.startsWith('/')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = execFile(
      shell,
      ['-ilc', `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`],
      {
        timeout: options.timeoutMs ?? 5000,
        maxBuffer: 1024 * 1024,
        // A shell setup can check this to do less work for Moss.
        env: { ...(options.env ?? process.env), MOSS_RESOLVING_ENVIRONMENT: '1' },
      },
      (_error, stdout) => resolve(pathFromOutput(String(stdout ?? ''))),
    );
    // No input: a setup that asks a question gets the end of the input at once.
    child.stdin?.end();
  });
}

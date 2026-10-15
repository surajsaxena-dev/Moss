/**
 * Let Node run the TypeScript files of the Rumi packages (@rumi/app-sdk and
 * @rumi/design).
 *
 * These packages ship TypeScript. Node strips the types of a .ts file by
 * itself, but not under node_modules. This hook strips the types of the
 * files of the @rumi packages only. Load it first, for example:
 *
 *   node --import ./scripts/strip-types.ts node_modules/@rumi/app-sdk/bin/rumi-app.ts key <file>
 *
 * The Vite config imports it too: the Rumi design plugin reads @rumi/design.
 */
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

const RUMI_PACKAGE = /\/node_modules\/@rumi\/(app-sdk|design)\/.+\.ts$/;

const marker = Symbol.for('moss.strip-types');
const state = globalThis as { [marker]?: boolean };

if (!state[marker]) {
  state[marker] = true;

  // stripTypeScriptTypes is still marked experimental: keep its notice out of the output.
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes('stripTypeScriptTypes')) return;
    (emitWarning as (w: string | Error, ...r: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;

  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && RUMI_PACKAGE.test(url)) {
        const source = readFileSync(fileURLToPath(url), 'utf8');
        return { format: 'module', source: stripTypeScriptTypes(source), shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

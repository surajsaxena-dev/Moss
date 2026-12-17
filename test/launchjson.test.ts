import { afterEach, describe, expect, it } from 'vitest';
import { runName } from '../src/moss/debug.ts';
import { targetKey } from '../src/moss/debugkeys.ts';
import { useExtensions } from '../src/moss/extensions/installed.ts';
import type { Installed } from '../src/moss/extensions/model.ts';
import { configFor, hasDebugger, type Launch, launchTarget } from '../src/moss/launchjson.ts';

const lines = { type: 'lines', label: 'Lines', languages: ['lua'] };
const have = (more: Partial<Installed>) =>
  useExtensions.setState({
    list: [
      {
        id: 'acme.lines',
        enabled: true,
        codeAllowed: true,
        parts: { debuggers: [lines] },
        ...more,
      },
    ] as unknown as Installed[],
  });

afterEach(() => useExtensions.setState({ list: [] }));

describe('the debuggers of extensions', () => {
  it('give breakpoints to the files of their languages, while the extension may run', () => {
    expect(hasDebugger('api/main.py')).toBe(true);
    expect(hasDebugger('main.lua')).toBe(false);
    have({});
    expect(hasDebugger('main.lua')).toBe(true);
    expect(hasDebugger('README.md')).toBe(false);
    have({ enabled: false });
    expect(hasDebugger('main.lua')).toBe(false);
    have({ codeAllowed: false });
    expect(hasDebugger('main.lua')).toBe(false);
  });

  it('start the first configuration that can run for a file that Moss does not run itself', () => {
    const c = { request: 'launch', by: 'Lines', own: false, why: null };
    const launch: Launch = {
      file: true,
      error: null,
      debuggers: [{ ...lines, ext: 'Lines' }],
      configs: [
        { ...c, name: 'Web', type: 'node', own: true, why: 'Moss debugs Node itself.' },
        { ...c, name: 'Odd', type: 'lines', why: 'no' },
        { ...c, name: 'Shop/all', type: 'lines' },
      ],
    };
    expect(configFor('main.lua', launch)?.name).toBe('Shop/all');
    expect(configFor('main.ts', launch)).toBeNull();
    expect(configFor('main.rs', launch)).toBeNull();
    expect(configFor('main.lua', undefined)).toBeNull();
    const target = launchTarget({ name: 'Shop/all', type: 'lines' });
    expect(targetKey(target)).toBe('extension:Shop/all');
    expect(runName(target)).toBe('Shop/all');
    expect(runName({ language: 'node', program: 'api/main.ts' })).toBe('main.ts');
  });
});

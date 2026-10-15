/**
 * The debugger of Moss: the pure parts of its views. The tests check the
 * words of a run and the values that changed. They check the lines of
 * breakpoints after an edit and the values in the code. They check the
 * layout of the flame view and the keys of each IDE.
 */
import { ChangeSet, Text } from '@codemirror/state';
import { describe, expect, it, vi } from 'vitest';

// The views import parts of the desktop that read the window when they load (the theme of the desktop).
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    location: { search: '', hash: '', pathname: '/', host: 'localhost', protocol: 'http:' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    devicePixelRatio: 1,
  };
});

import { DebugPanel, riverXs } from '../src/moss/DebugPanel.tsx';
import {
  breakpointText,
  changedSince,
  changedValues,
  type DebugInfo,
  type DebugVariable,
  deadlockText,
  type FlameNode,
  foldFrames,
  keyedBy,
  mergeScopeValues,
  msText,
  openScopes,
  type PageFrame,
  type PauseRecord,
  pauseLabel,
  placeText,
  resultsByLine,
  runsOfRepo,
  stateWords,
  valueKind,
} from '../src/moss/debug.ts';
import { fileTarget, keyAction, keyLabel, targetKey } from '../src/moss/debugkeys.ts';
import {
  type BpEntry,
  inlineSpots,
  isParam,
  moveLines,
  movesOf,
  setsName,
} from '../src/moss/devmarks.ts';
import {
  amountText,
  flameFill,
  flameHit,
  flameLayout,
  flamePath,
  lightOf,
  mixColor,
  shareText,
} from '../src/moss/Flame.tsx';

const run = (patch: Partial<DebugInfo> = {}): DebugInfo => ({
  id: 'dbg_aaaaaaaa',
  repoId: 'r_1',
  language: 'node',
  mode: 'debug',
  program: 'api/server.ts',
  state: 'running',
  pid: 10,
  startedAt: '2026-10-13T10:00:00.000Z',
  endedAt: null,
  exitCode: null,
  message: null,
  pausedThread: null,
  ...patch,
});

const v = (name: string, value: string, type: string | null = null): DebugVariable => ({
  name,
  value,
  type,
  ref: 0,
});

const frame = (name: string, file: string | null, line = 1, internal = false): PageFrame => ({
  id: Math.floor(Math.random() * 1e6),
  name,
  file,
  line,
  column: 1,
  internal,
});

const pause = (seq: number, patch: Partial<PauseRecord> = {}): PauseRecord => ({
  seq,
  at: 0,
  reason: 'breakpoint',
  threadId: 1,
  text: null,
  file: 'api/server.ts',
  line: 14,
  frames: [frame('checkout', 'api/server.ts', 14)],
  values: [],
  deadlock: null,
  ...patch,
});

describe('the words of a run', () => {
  it('says what the run does, with the place of a pause', () => {
    expect(stateWords(run({ state: 'building' }), null)).toBe('Building…');
    expect(stateWords(run({ state: 'running' }), null)).toBe('Running');
    expect(stateWords(run({ state: 'running', mode: 'watch' }), null)).toBe('Running with a watch');
    expect(stateWords(run({ state: 'running', mode: 'profile' }), null)).toBe(
      'Running with a profile',
    );
    expect(stateWords(run({ state: 'paused' }), pause(1))).toBe(
      'Paused at a breakpoint · server.ts:14',
    );
    expect(stateWords(run({ state: 'paused' }), pause(2, { reason: 'exception' }))).toBe(
      'Paused at an exception · server.ts:14',
    );
    expect(stateWords(run({ state: 'paused' }), pause(3, { reason: 'step', file: null }))).toBe(
      'Paused after a step',
    );
    expect(stateWords(run({ state: 'ended', exitCode: 2 }), null)).toBe('Ended with exit code 2');
    expect(stateWords(run({ state: 'ended', message: 'You stopped the run.' }), null)).toBe(
      'You stopped the run.',
    );
  });

  it('labels the points of the river, and names places and times', () => {
    expect(pauseLabel(pause(1))).toBe('line 14');
    expect(pauseLabel(pause(1, { reason: 'exception' }))).toBe('error');
    expect(pauseLabel(pause(1, { reason: 'deadlock' }))).toBe('deadlock');
    expect(placeText('api/server.ts', 14)).toBe('server.ts:14');
    expect(placeText(null, 0, 'node')).toBe('node:internal');
    expect(placeText(null, 0, 'python')).toBe('outside the repo');
    expect(msText(1200)).toBe('1.2 s');
    expect(msText(840)).toBe('840 ms');
    expect(breakpointText({ line: 1 })).toBe('always');
    expect(breakpointText({ line: 1, condition: '!session' })).toBe('if !session');
    expect(breakpointText({ line: 1, logMessage: 'order {id}' })).toBe('log: order {id}');
  });

  it('puts the river points at a calm step, with the live end after the last one', () => {
    expect(riverXs(0)).toEqual({ xs: [], end: 52 });
    const { xs, end } = riverXs(3);
    expect(xs).toEqual([52, 138, 224]);
    expect(end).toBe(310);
    expect(typeof DebugPanel).toBe('function');
  });

  it('sorts the runs of a repo, the newest first', () => {
    const a = run({ id: 'dbg_a1', startedAt: '2026-10-13T10:00:00.000Z' });
    const b = run({ id: 'dbg_b2', startedAt: '2026-10-13T11:00:00.000Z' });
    const c = run({ id: 'dbg_c3', repoId: 'r_2' });
    expect(runsOfRepo({ a, b, c }, 'r_1').map((r) => r.id)).toEqual(['dbg_b2', 'dbg_a1']);
  });
});

describe('values that changed', () => {
  it('compares two pauses value by value', () => {
    const a = pause(1, {
      values: [v('items', '[3]'), v('receipt', 'undefined'), v('card', '4242')],
    });
    const b = pause(2, {
      values: [
        v('items', '[]'),
        v('receipt', 'Error: CardDeclined'),
        v('card', '4242'),
        v('n', '1'),
      ],
    });
    expect(changedValues(a, b)).toEqual([
      ['items', '[3]', '[]'],
      ['receipt', 'undefined', 'Error: CardDeclined'],
      ['n', null, '1'],
    ]);
  });

  it('marks a value that changed since the pause before, only in the same function', () => {
    const list = [
      pause(1, { values: [v('sum', '0'), v('n', '3')] }),
      pause(2, { values: [v('sum', '30'), v('n', '3')] }),
      pause(3, {
        frames: [frame('total', 'api/orders.ts', 4)],
        values: [v('sum', '50')],
      }),
    ];
    expect([...changedSince(list, 2)]).toEqual([['sum', '0']]);
    // Another function: its names are other names.
    expect(changedSince(list, 3).size).toBe(0);
    expect(changedSince(list, 1).size).toBe(0);
  });

  it('uses the values of the whole function when the store has them for both pauses', () => {
    const list = [pause(1, { values: [] }), pause(2, { values: [] })];
    const top = {
      seq: 2,
      values: [v('order', '{ id: "A-18" }'), v('count', '1')],
      before: { seq: 1, values: [v('order', '{ id: "A-17" }'), v('count', '1')] },
    };
    expect([...changedSince(list, 2, top)]).toEqual([['order', '{ id: "A-17" }']]);
    expect(changedSince(list, 2, { ...top, before: { seq: 7, values: [] } }).size).toBe(0);
  });

  it('knows the kind of a value text, for its color', () => {
    expect(valueKind('"A-17"')).toBe('string');
    expect(valueKind("'Mon'")).toBe('string');
    expect(valueKind('42')).toBe('number');
    expect(valueKind('-0.5')).toBe('number');
    expect(valueKind('12n')).toBe('number');
    expect(valueKind('true')).toBe('boolean');
    expect(valueKind('undefined')).toBe('empty');
    expect(valueKind('None')).toBe('empty');
    expect(valueKind('ƒ checkout(body)')).toBe('function');
    expect(valueKind('<function weekly at 0x10>')).toBe('function');
    expect(valueKind('{ orderId, card }')).toBe('object');
    expect(valueKind('Array(4)')).toBe('object');
  });
});

describe('the call stack and the scopes', () => {
  it('folds two or more frames of the runtime into one row, never the top frame', () => {
    const frames = [
      frame('top', null, 0, true),
      frame('checkout', 'api/server.ts', 14),
      frame('a', null, 0, true),
      frame('b', null, 0, true),
      frame('handler', 'api/server.ts', 32),
      frame('c', null, 0, true),
    ];
    const items = foldFrames(frames);
    expect(
      items.map((it) => (it.kind === 'fold' ? `fold ${it.frames.length}` : it.frame.name)),
    ).toEqual(['top', 'checkout', 'fold 2', 'handler', 'c']);
    expect(items[2]?.index).toBe(2);
  });

  it('opens the scopes of the function of a frame, not the closures and the globals', () => {
    const s = (name: string, expensive = false) => ({ name, ref: 1, expensive });
    expect(
      openScopes([s('Block'), s('Local'), s('Closure'), s('Global', true)]).map((x) => x.name),
    ).toEqual(['Block', 'Local']);
    expect(openScopes([s('Block'), s('Module'), s('Global', true)]).map((x) => x.name)).toEqual([
      'Block',
      'Module',
    ]);
    expect(openScopes([s('Locals'), s('Globals', true)]).map((x) => x.name)).toEqual(['Locals']);
    expect(openScopes([s('Closure'), s('Global', true)]).map((x) => x.name)).toEqual(['Closure']);
    expect(
      mergeScopeValues([[v('value', '20')], [v('order', '{}'), v('value', '40')]]).map(
        (x) => x.value,
      ),
    ).toEqual(['20', '{}']);
  });

  it('gives unique keys to items with the same name', () => {
    expect(keyedBy(['Block', 'Block', 'Local'], (x) => x).map((x) => x.key)).toEqual([
      'Block',
      'Block#2',
      'Local',
    ]);
  });

  it('writes a deadlock as words', () => {
    const d = {
      cycle: [
        {
          threadId: 1,
          thread: 'worker-1',
          waitsFor: 'lock b',
          heldBy: 2,
          file: 'ledger.py',
          line: 12,
        },
        {
          threadId: 2,
          thread: 'worker-2',
          waitsFor: 'lock a',
          heldBy: 1,
          file: 'ledger.py',
          line: 12,
        },
      ],
    };
    expect(deadlockText(d)).toBe(
      'worker-1 waits for lock b, held by worker-2; worker-2 waits for lock a, held by worker-1',
    );
  });
});

describe('breakpoints', () => {
  it('takes the answers of the debugger by the lines of the list', () => {
    expect(
      resultsByLine(
        [{ line: 3 }, { line: 9 }, { line: 20 }],
        [
          { line: 4, verified: true },
          { line: 9, verified: false, message: 'Node has not loaded the file yet.' },
        ],
      ),
    ).toEqual([
      { line: 3, verified: true, at: 4 },
      { line: 9, verified: false, message: 'Node has not loaded the file yet.' },
      { line: 20, verified: false },
    ]);
  });

  const doc = Text.of(['a', 'b', 'bp line', 'c', 'd']);
  const at = (entries: BpEntry[], spec: Parameters<typeof ChangeSet.of>[0]) => {
    const changes = ChangeSet.of(spec, doc.length);
    return moveLines(entries, changes, doc, changes.apply(doc));
  };
  const line = (n: number) => doc.line(n);
  const one: BpEntry[] = [{ store: 3, line: 3 }];

  it('move with the text of their line', () => {
    // Two new lines above.
    expect(at(one, { from: 0, insert: 'x\ny\n' })).toEqual([{ store: 3, line: 5 }]);
    // A new line at the start of the line: the text goes down.
    expect(at(one, { from: line(3).from, insert: '\n' })).toEqual([{ store: 3, line: 4 }]);
    // Text typed in the line: the line stays.
    expect(at(one, { from: line(3).from + 2, insert: 'more' })).toEqual([{ store: 3, line: 3 }]);
    // The line before goes away.
    expect(at(one, { from: line(2).from, to: line(3).from })).toEqual([{ store: 3, line: 2 }]);
    // A join with the line before (Backspace at its start).
    expect(at(one, { from: line(3).from - 1, to: line(3).from })).toEqual([{ store: 3, line: 2 }]);
  });

  it('go away with their line, and keep their lines when the whole text changes', () => {
    // The line and its line break go away.
    expect(at(one, { from: line(3).from, to: line(4).from })).toEqual([{ store: 3, line: 0 }]);
    expect(at(one, { from: line(2).to, to: line(3).to })).toEqual([{ store: 3, line: 0 }]);
    // A reload from disk replaces all the text: the line numbers stay.
    expect(at(one, { from: 0, to: doc.length, insert: 'one\ntwo\nthree\nfour' })).toEqual([
      { store: 3, line: 3 },
    ]);
    expect(at([{ store: 5, line: 5 }], { from: 0, to: doc.length, insert: 'one' })).toEqual([
      { store: 5, line: 1 },
    ]);
  });

  it('give the moves for the store', () => {
    expect([
      ...movesOf([
        { store: 3, line: 5 },
        { store: 7, line: 7 },
        { store: 9, line: 0 },
      ]),
    ]).toEqual([
      [3, 5],
      [9, 0],
    ]);
  });
});

describe('values in the code', () => {
  const code = [
    "import { createServer } from 'node:http';",
    '',
    'async function checkout(body: { orderId: string; card: string }) {',
    '  const order = await createOrder(body);',
    '  const receipt = await chargeCard(order.id, body.card);',
    '  return { order, receipt };',
    '}',
  ];
  const get = (n: number) => code[n - 1] ?? '';

  it('shows each value after the line that set it, or after the function line for a parameter', () => {
    const spots = inlineSpots(get, code.length, 5, [
      v('body', '{ orderId: "A-17", card: "…" }'),
      v('order', '{ id: "A-17", items: [3] }'),
      v('receipt', 'undefined'),
      v('this', 'undefined'),
      v('checkout', 'ƒ checkout(body)'),
    ]);
    expect(spots).toEqual([
      { line: 3, items: [{ name: 'body', value: '{ orderId: "A-17", card: "…" }' }] },
      { line: 4, items: [{ name: 'order', value: '{ id: "A-17", items: [3] }' }] },
    ]);
  });

  it('cuts long values and stops at the limit', () => {
    const long = 'x'.repeat(80);
    const spots = inlineSpots(get, code.length, 5, [v('order', long)]);
    expect(spots[0]?.items[0]?.value).toHaveLength(40);
    expect(spots[0]?.items[0]?.value.endsWith('…')).toBe(true);
    const many = Array.from({ length: 12 }, (_, i) => `let a${i} = ${i};`);
    const list = Array.from({ length: 12 }, (_, i) => v(`a${i}`, String(i)));
    const all = inlineSpots((n) => many[n - 1] ?? 'stop();', 13, 13, list);
    expect(all.reduce((n, s) => n + s.items.length, 0)).toBe(8);
  });

  it('knows the lines that set a name, in each language', () => {
    expect(setsName('  total += day["sales"]', 'total')).toBe(true);
    expect(setsName('    for day in days:', 'day')).toBe(true);
    expect(setsName('for (const n of order.items) sum += n * 10;', 'n')).toBe(true);
    expect(setsName('for (int n : items) {', 'n')).toBe(true);
    expect(setsName('  value := compute()', 'value')).toBe(true);
    expect(setsName('const { orderId, card } = body;', 'card')).toBe(true);
    expect(setsName('with open(p) as f:', 'f')).toBe(true);
    expect(setsName('if (value === 0) return;', 'value')).toBe(false);
    expect(setsName('receipt.paid = 1;', 'paid')).toBe(false);
    expect(setsName('const twice = (x) => x * 2;', 'x')).toBe(false);
    expect(setsName('a >= b', 'a')).toBe(false);
    expect(isParam('def weekly(days):', 'days')).toBe(true);
    expect(isParam('static int total(int[] items) {', 'items')).toBe(true);
    expect(isParam('const twice = x => x * 2;', 'x')).toBe(true);
    expect(isParam('def weekly(days):', 'day')).toBe(false);
  });
});

describe('the flame view', () => {
  const node = (
    name: string,
    total: number,
    children: FlameNode[] = [],
    file: string | null = 'app.js',
  ): FlameNode => ({
    name,
    file,
    line: 1,
    self: total - children.reduce((n, c) => n + c.total, 0),
    total,
    children,
  });
  const root = node(
    '(root)',
    1000,
    [node('main', 700, [node('primes', 600), node('tiny', 1)]), node('gc', 299, [], null)],
    null,
  );

  it('gives each frame its share of the width, the root on top', () => {
    const rects = flameLayout(root, 1000);
    const by = (name: string) => rects.find((r) => r.node.name === name);
    expect(by('(root)')).toMatchObject({ x: 0, w: 1000, depth: 0, parent: -1 });
    expect(by('main')).toMatchObject({ x: 0, w: 700, depth: 1 });
    expect(by('gc')).toMatchObject({ x: 700, w: 299, depth: 1 });
    expect(by('primes')).toMatchObject({ x: 0, w: 600, depth: 2 });
    // "tiny" is 1 sample of 1000 in 1000 px: it shows at 1 px.
    expect(by('tiny')?.w).toBe(1);
  });

  it('skips a frame under 1 px, and all under it', () => {
    const rects = flameLayout(root, 500);
    expect(rects.some((r) => r.node.name === 'tiny')).toBe(false);
    expect(flameLayout(root, 0)).toEqual([]);
    expect(flameLayout(node('(root)', 0), 400)).toEqual([]);
    expect(flameLayout(root, 1000, 1).map((r) => r.node.name)).toEqual(['(root)', 'main', 'gc']);
  });

  it('finds the frame under the pointer and its path from the root', () => {
    const rects = flameLayout(root, 1000);
    const i = flameHit(rects, 100, 45);
    expect(rects[i]?.node.name).toBe('primes');
    expect(flameHit(rects, 900, 45)).toBe(-1);
    expect(flamePath(rects, i).map((n) => n.name)).toEqual(['main', 'primes']);
  });

  it('colors the frames of the repo with the accent, and the runtime grey', () => {
    const p = { accent: '#5EDB9C', surface: '#0F1312', grey: '#7F8B85' };
    expect(flameFill(node('f', 1, [], 'a.js'), p)).toMatch(/^rgb\(/);
    expect(flameFill(node('f', 1, [], 'a.js'), p)).toBe(flameFill(node('g', 9, [], 'a.js'), p));
    expect(mixColor('#000000', '#ffffff', 0.5)).toBe('rgb(128, 128, 128)');
    expect(mixColor('#5EDB9C', '#0F1312', 0)).toBe('rgb(94, 219, 156)');
    expect(lightOf('#ffffff')).toBeCloseTo(1);
    expect(lightOf('rgb(0, 0, 0)')).toBe(0);
    expect(amountText(12.34, 'ms')).toBe('12 ms');
    expect(amountText(1500, 'ms')).toBe('1.50 s');
    expect(amountText(1, 'samples')).toBe('1 sample');
    expect(shareText(0.342)).toBe('34%');
    expect(shareText(0.046)).toBe('4.6%');
  });
});

describe('the keys of the debugger', () => {
  const key = (
    k: string,
    mods: Partial<Record<'meta' | 'ctrl' | 'alt' | 'shift', boolean>> = {},
    code?: string,
  ) => ({
    key: k,
    ...(code ? { code } : {}),
    metaKey: !!mods.meta,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
  });

  it('follows VS Code in Soul', () => {
    expect(keyAction(key('F5'), 'vscode')).toBe('start');
    expect(keyAction(key('F5', { shift: true }), 'vscode')).toBe('stop');
    expect(keyAction(key('F5', { shift: true, meta: true }), 'vscode')).toBe('restart');
    expect(keyAction(key('F10'), 'vscode')).toBe('step-over');
    expect(keyAction(key('F11'), 'vscode')).toBe('step-into');
    expect(keyAction(key('F11', { shift: true }), 'vscode')).toBe('step-out');
    expect(keyAction(key('F9'), 'vscode')).toBe('toggle-breakpoint');
    expect(keyAction(key('D', { shift: true, meta: true }, 'KeyD'), 'vscode')).toBe('show-side');
    // Other modifiers: not a key of the debugger.
    expect(keyAction(key('F10', { meta: true }), 'vscode')).toBeNull();
    expect(keyAction(key('F12'), 'vscode')).toBeNull();
  });

  it('follows IntelliJ IDEA in Gusto', () => {
    expect(keyAction(key('d', { ctrl: true }), 'intellij')).toBe('debug');
    expect(keyAction(key('r', { ctrl: true }), 'intellij')).toBe('run-watch');
    expect(keyAction(key('F8'), 'intellij')).toBe('step-over');
    expect(keyAction(key('F7'), 'intellij')).toBe('step-into');
    expect(keyAction(key('F8', { shift: true }), 'intellij')).toBe('step-out');
    // Option changes the character on a Mac: the code of the key counts.
    expect(keyAction(key('®', { alt: true, meta: true }, 'KeyR'), 'intellij')).toBe('continue');
    expect(keyAction(key('F2', { meta: true }), 'intellij')).toBe('stop');
    expect(keyAction(key('F8', { meta: true }), 'intellij')).toBe('toggle-breakpoint');
    expect(keyAction(key('5', { meta: true }), 'intellij')).toBe('show-side');
    expect(keyAction(key('F5'), 'intellij')).toBeNull();
  });

  it('follows Spyder in Atman, where F12 sets a breakpoint', () => {
    expect(keyAction(key('F5', { meta: true }), 'spyder')).toBe('debug');
    expect(keyAction(key('F12', { meta: true }), 'spyder')).toBe('continue');
    expect(keyAction(key('F10', { meta: true }), 'spyder')).toBe('step-over');
    expect(keyAction(key('F11', { meta: true }), 'spyder')).toBe('step-into');
    expect(keyAction(key('F11', { shift: true, meta: true }), 'spyder')).toBe('step-out');
    expect(keyAction(key('F12', { shift: true, meta: true }), 'spyder')).toBe('stop');
    expect(keyAction(key('F12'), 'spyder')).toBe('toggle-breakpoint');
    // F5 and F9 stay the run keys of Atman.
    expect(keyAction(key('F5'), 'spyder')).toBeNull();
    expect(keyAction(key('F9'), 'spyder')).toBeNull();
    expect(keyAction(key('F5'), 'jupyter')).toBeNull();
  });

  it('labels the keys for the hints and the commands', () => {
    expect(keyLabel('vscode', 'step-over')).toBe('F10');
    expect(keyLabel('vscode', 'continue')).toBe('F5');
    expect(keyLabel('intellij', 'continue')).toBe('⌥⌘R');
    expect(keyLabel('spyder', 'step-out')).toBe('⇧⌘F11');
    expect(keyLabel('spyder', 'restart')).toBeNull();
  });

  it('knows the program of a file', () => {
    const java = {
      language: 'java' as const,
      program: 'com.shop.App',
      label: 'java/src/com/shop/App.java',
      project: '',
    };
    expect(fileTarget('tools/demo.js', [])).toEqual({
      language: 'node',
      program: 'tools/demo.js',
      label: 'tools/demo.js',
    });
    expect(fileTarget('tools/hello/main.go', [])?.program).toBe('tools/hello');
    expect(fileTarget('main.go', [])?.program).toBe('.');
    expect(fileTarget('java/src/com/shop/App.java', [java])).toBe(java);
    expect(fileTarget('java/src/com/shop/Other.java', [java])).toBeNull();
    expect(fileTarget('README.md', [java])).toBeNull();
    expect(targetKey(java)).toBe('java:com.shop.App');
    expect(targetKey({ ...java, project: 'shop' })).toBe('java:shop|com.shop.App');
  });
});

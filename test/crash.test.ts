/**
 * Crash links: the places in the code that an output names (stack traces,
 * compiler errors and failed tests), and the files of the repo for them.
 */
import { describe, expect, it } from 'vitest';
import {
  type CodeLocation,
  findLocations,
  makeResolver,
  resolveLocation,
} from '../src/moss/crash.ts';

/** The one location of a text, with the part of the text to underline. */
function one(text: string): CodeLocation & { under: string } {
  const locs = findLocations(text);
  expect(locs, text).toHaveLength(1);
  const loc = locs[0] as CodeLocation;
  return { ...loc, under: text.slice(loc.start, loc.end) };
}

const at = (file: string, line: number, column: number, under: string) => ({
  file,
  line,
  column,
  under,
});

describe('findLocations', () => {
  it('reads the frames of Node', () => {
    expect(one('    at transfer (/srv/shop/src/ledger.ts:12:5)')).toMatchObject(
      at('/srv/shop/src/ledger.ts', 12, 5, '/srv/shop/src/ledger.ts:12:5'),
    );
    expect(one('    at /srv/shop/file.js:3:1')).toMatchObject(
      at('/srv/shop/file.js', 3, 1, '/srv/shop/file.js:3:1'),
    );
    expect(one('    at async file:///srv/shop/x.mjs:3:1')).toMatchObject(
      at('/srv/shop/x.mjs', 3, 1, 'file:///srv/shop/x.mjs:3:1'),
    );
    expect(one('    at main (file:///srv/My%20Shop/a.mjs:7:9)')).toMatchObject(
      at('/srv/My Shop/a.mjs', 7, 9, 'file:///srv/My%20Shop/a.mjs:7:9'),
    );
    // A path with spaces in parentheses.
    expect(one('    at run (/srv/My Shop/src/a.ts:4:2)')).toMatchObject(
      at('/srv/My Shop/src/a.ts', 4, 2, '/srv/My Shop/src/a.ts:4:2'),
    );
    expect(one('    at Object.<anonymous> (src/a.test.ts:8:3)')).toMatchObject(
      at('src/a.test.ts', 8, 3, 'src/a.test.ts:8:3'),
    );
    expect(one('    at run (C:\\shop\\src\\a.ts:4:2)')).toMatchObject(
      at('C:\\shop\\src\\a.ts', 4, 2, 'C:\\shop\\src\\a.ts:4:2'),
    );
    // The first line of an uncaught error names the file and the line.
    expect(one("/srv/shop/main.js:3\n    throw new Error('no');\n    ^")).toMatchObject(
      at('/srv/shop/main.js', 3, 1, '/srv/shop/main.js:3'),
    );
    expect(
      findLocations('    at Module._compile (node:internal/modules/cjs/loader:1256:14)'),
    ).toEqual([]);
    expect(findLocations('    at async Promise.all (index 0)')).toEqual([]);
  });

  it('reads the errors of TypeScript', () => {
    const text = "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";
    expect(one(text)).toMatchObject(at('src/a.ts', 12, 5, 'src/a.ts(12,5)'));
    expect(one('src/a.ts:12:5 - error TS2322: Type mismatch.')).toMatchObject(
      at('src/a.ts', 12, 5, 'src/a.ts:12:5'),
    );
    // The colors of the pretty output stay in the text: the offsets are offsets in it.
    const colored =
      '\u001b[96msrc/a.ts\u001b[0m:\u001b[93m12\u001b[0m:\u001b[93m5\u001b[0m - \u001b[91merror\u001b[0m TS2322';
    const loc = one(colored);
    expect(loc).toMatchObject({ file: 'src/a.ts', line: 12, column: 5 });
    expect(loc.start).toBe(5);
    expect(loc.under).toBe('src/a.ts\u001b[0m:\u001b[93m12\u001b[0m:\u001b[93m5');
    // Other tools with the same form.
    expect(one('Program.cs(12,5): error CS1002: ; expected')).toMatchObject(
      at('Program.cs', 12, 5, 'Program.cs(12,5)'),
    );
    expect(one('e: /srv/Ledger.kt: (12, 5): Unresolved reference: foo')).toMatchObject(
      at('/srv/Ledger.kt', 12, 5, '/srv/Ledger.kt: (12, 5)'),
    );
  });

  it('reads the failures of test runners, and skips a file with no line', () => {
    expect(one(' ❯ src/a.test.ts:12:5')).toMatchObject(
      at('src/a.test.ts', 12, 5, 'src/a.test.ts:12:5'),
    );
    expect(findLocations(' FAIL  src/a.test.ts > ledger > adds the totals')).toEqual([]);
    expect(findLocations('FAIL src/a.test.ts')).toEqual([]);
    expect(findLocations('FAILED tests/test_a.py::test_total - AssertionError')).toEqual([]);
  });

  it('reads the tracebacks of Python', () => {
    expect(one('  File "/srv/shop/ledger.py", line 30, in transfer')).toMatchObject(
      at('/srv/shop/ledger.py', 30, 1, '"/srv/shop/ledger.py", line 30'),
    );
    expect(one('  File "/srv/My Shop/x.py", line 3')).toMatchObject({ file: '/srv/My Shop/x.py' });
    expect(findLocations('  File "<stdin>", line 1, in <module>')).toEqual([]);
    expect(findLocations('  File "<frozen runpy>", line 198, in _run_module_as_main')).toEqual([]);
    expect(one('tests/test_a.py:12: AssertionError')).toMatchObject(
      at('tests/test_a.py', 12, 1, 'tests/test_a.py:12'),
    );
    // A traceback of a notebook kernel, with its colors.
    const kernel =
      'File \u001b[0;32m~/shop/lib.py:3\u001b[0m, in \u001b[0;36mtotal\u001b[0;34m(rows)\u001b[0m';
    expect(one(kernel)).toMatchObject(at('~/shop/lib.py', 3, 1, '~/shop/lib.py:3'));
    expect(findLocations('Cell \u001b[0;32mIn[5], line 1\u001b[0m')).toEqual([]);
  });

  it('reads the frames of Java and Kotlin, with the class', () => {
    expect(one('\tat com.shop.Ledger.transfer(Ledger.java:30)')).toMatchObject({
      ...at('Ledger.java', 30, 1, 'Ledger.java:30'),
      classHint: 'com/shop/Ledger',
    });
    expect(one('\tat app//com.shop.Ledger$Audit.check(Ledger.java:88)')).toMatchObject({
      file: 'Ledger.java',
      line: 88,
      classHint: 'com/shop/Ledger$Audit',
    });
    expect(one('\tat java.base/java.util.ArrayList.get(ArrayList.java:427)').classHint).toBe(
      'java/util/ArrayList',
    );
    expect(one('\tat com.shop.Ledger.<init>(Ledger.java:12)').classHint).toBe('com/shop/Ledger');
    expect(one('\tat com.shop.LedgerKt.main(Ledger.kt:12)')).toMatchObject({
      ...at('Ledger.kt', 12, 1, 'Ledger.kt:12'),
      classHint: 'com/shop/LedgerKt',
    });
    expect(one('\tat com.shop.LedgerTest.adds the totals(LedgerTest.kt:20)').classHint).toBe(
      'com/shop/LedgerTest',
    );
    expect(findLocations('\tat jdk.internal.reflect.Method.invoke0(Native Method)')).toEqual([]);
    expect(
      one('e: file:///srv/shop/src/main/kotlin/Ledger.kt:12:5 Unresolved reference'),
    ).toMatchObject(
      at(
        '/srv/shop/src/main/kotlin/Ledger.kt',
        12,
        5,
        'file:///srv/shop/src/main/kotlin/Ledger.kt:12:5',
      ),
    );
  });

  it('reads the errors of Go and Rust', () => {
    expect(one('\t/srv/shop/main.go:12 +0x1d')).toMatchObject(
      at('/srv/shop/main.go', 12, 1, '/srv/shop/main.go:12'),
    );
    expect(one('./main.go:12:5: undefined: total')).toMatchObject(
      at('./main.go', 12, 5, './main.go:12:5'),
    );
    expect(one('main.go:12:5: undefined: total')).toMatchObject(
      at('main.go', 12, 5, 'main.go:12:5'),
    );
    expect(one('    ledger_test.go:30: got 0, want 1')).toMatchObject(
      at('ledger_test.go', 30, 1, 'ledger_test.go:30'),
    );
    expect(one('  --> src/main.rs:3:5')).toMatchObject(at('src/main.rs', 3, 5, 'src/main.rs:3:5'));
    expect(one("thread 'main' panicked at src/main.rs:3:5:")).toMatchObject({
      file: 'src/main.rs',
    });
  });

  it('reads path:line of each code extension, and no other file', () => {
    const exts =
      'ts tsx js jsx mjs cjs py java kt go rs rb php cs swift c cc cpp h hpp scala sql vue svelte';
    for (const ext of exts.split(' ')) {
      expect(one(`see lib/x.${ext}:7:2 here`)).toMatchObject(
        at(`lib/x.${ext}`, 7, 2, `lib/x.${ext}:7:2`),
      );
    }
    expect(findLocations('config.json:3:1 and notes.md:4 and x.pyc:3')).toEqual([]);
    expect(findLocations('at 12:30:45 the job ended')).toEqual([]);
  });

  it('does not take a port for a line', () => {
    expect(findLocations('Listening on http://127.0.0.1:8080/')).toEqual([]);
    expect(findLocations('GET http://localhost:5173/src/main.ts:12:5 200')).toEqual([]);
    expect(findLocations('see https://shop.example/docs/a.py:3 for help')).toEqual([]);
    expect(findLocations('http://my.app.rs:8080/x')).toEqual([]);
    // A location after a URL still counts.
    expect(one('http://localhost:3000/ failed at src/a.ts:4:1')).toMatchObject({
      file: 'src/a.ts',
    });
  });

  it('gives the locations in the order of the text', () => {
    const trace = [
      'Error: no money',
      '    at transfer (/srv/shop/src/ledger.ts:12:5)',
      '    at main (/srv/shop/src/main.ts:4:1)',
      '    at node:internal/main/run_main_module:28:49',
    ].join('\n');
    const locs = findLocations(trace);
    expect(locs.map((l) => [l.file, l.line])).toEqual([
      ['/srv/shop/src/ledger.ts', 12],
      ['/srv/shop/src/main.ts', 4],
    ]);
    expect(trace.slice(locs[1]?.start, locs[1]?.end)).toBe('/srv/shop/src/main.ts:4:1');
  });

  it('stops at 500 locations, and reads a long text fast', () => {
    const many = Array.from({ length: 600 }, (_, i) => `f${i}.py:1`).join('\n');
    const locs = findLocations(many);
    expect(locs).toHaveLength(500);
    expect(locs[499]?.file).toBe('f499.py');
    const t0 = performance.now();
    const long = `${'a/b.'.repeat(150_000)} ${'x'.repeat(100_000)} ${'a.b.c'.repeat(20_000)}`;
    expect(findLocations(`${long} at src/a.ts:3`).map((l) => l.file)).toEqual(['src/a.ts']);
    expect(performance.now() - t0).toBeLessThan(2_000);
    // Only the first megabyte counts.
    expect(findLocations(`${' '.repeat(999_000)}a.ts:1`)).toHaveLength(1);
    expect(findLocations(`${' '.repeat(1_000_000)}a.ts:1`)).toEqual([]);
  });
});

describe('the files of the repo', () => {
  const REPO = [
    'src/a.ts',
    'src/ledger.ts',
    'src/index.ts',
    'lib/a.ts',
    'shell/src/main.ts',
    'kernel/src/main.ts',
    'main.go',
    'tests/test_a.py',
    'app/src/main/java/com/shop/Ledger.java',
    'app/src/main/kotlin/com/shop/Ledger.kt',
    'lib/src/main/java/com/other/Ledger.java',
    'tools/Report.java',
  ];
  const resolve = makeResolver(REPO);
  const loc = (file: string, classHint?: string): CodeLocation => ({
    start: 0,
    end: 0,
    file,
    line: 1,
    column: 1,
    ...(classHint ? { classHint } : {}),
  });

  it('finds a path of the repo, with or without ./', () => {
    expect(resolve(loc('src/a.ts'))).toBe('src/a.ts');
    expect(resolve(loc('./main.go'))).toBe('main.go');
    expect(resolve(loc('.\\src\\ledger.ts'))).toBe('src/ledger.ts');
    expect(resolve(loc('src/../src/a.ts'))).toBe('src/a.ts');
    expect(resolve(loc('src/none.ts'))).toBeNull();
  });

  it('finds the longest end of an absolute path', () => {
    expect(resolve(loc('/srv/ci/build/shop/src/ledger.ts'))).toBe('src/ledger.ts');
    expect(resolve(loc('/srv/shop/shell/src/main.ts'))).toBe('shell/src/main.ts');
    expect(resolve(loc('~/shop/tests/test_a.py'))).toBe('tests/test_a.py');
    expect(resolve(loc('C:\\shop\\src\\a.ts'))).toBe('src/a.ts');
    expect(resolve(loc('/srv/other/a.ts'))).toBeNull();
    // A file of an installed package is not the file of the repo with the same end.
    expect(resolve(loc('/srv/shop/node_modules/store/src/index.ts'))).toBeNull();
    expect(resolve(loc('/usr/lib/python3/site-packages/tests/test_a.py'))).toBeNull();
  });

  it('finds a short path that is the end of one repo file, and gives null on a tie', () => {
    expect(resolve(loc('ledger.ts'))).toBe('src/ledger.ts');
    expect(resolve(loc('a.ts'))).toBeNull();
    expect(resolve(loc('src/main.ts'))).toBeNull();
    expect(resolve(loc('../shell/src/main.ts'))).toBe('shell/src/main.ts');
  });

  it('finds the file of a Java or Kotlin class', () => {
    expect(resolve(loc('Ledger.java', 'com/shop/Ledger'))).toBe(
      'app/src/main/java/com/shop/Ledger.java',
    );
    expect(resolve(loc('Ledger.java', 'com/shop/Ledger$Audit$1'))).toBe(
      'app/src/main/java/com/shop/Ledger.java',
    );
    expect(resolve(loc('Ledger.java', 'com/other/Ledger'))).toBe(
      'lib/src/main/java/com/other/Ledger.java',
    );
    // A Kotlin file Ledger.kt holds the class LedgerKt.
    expect(resolve(loc('Ledger.kt', 'com/shop/LedgerKt'))).toBe(
      'app/src/main/kotlin/com/shop/Ledger.kt',
    );
    // Else a unique file with the name, or null.
    expect(resolve(loc('Report.java', 'org/tools/Report'))).toBe('tools/Report.java');
    expect(resolve(loc('Ledger.java', 'com/elsewhere/Ledger'))).toBeNull();
  });

  it('builds the index one time for a big repo', () => {
    const files = Array.from(
      { length: 10_000 },
      (_, i) => `pkg${i % 50}/src/mod${i}/file${i % 400}.ts`,
    );
    const t0 = performance.now();
    const big = makeResolver(files);
    for (let i = 0; i < 2_000; i++) {
      expect(big(loc(`/srv/build/pkg${i % 50}/src/mod${i}/file${i % 400}.ts`))).toBe(
        `pkg${i % 50}/src/mod${i}/file${i % 400}.ts`,
      );
    }
    expect(big(loc('file7.ts'))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(resolveLocation(loc('./main.go'), REPO)).toBe('main.go');
  });

  it('links a stack trace to the files of the repo', () => {
    const trace =
      '    at transfer (/home/dev/shop/src/ledger.ts:12:5)\n    at x (/opt/vendor/lib.js:1:1)';
    expect(findLocations(trace).map((l) => resolve(l))).toEqual(['src/ledger.ts', null]);
  });
});

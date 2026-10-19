/**
 * The model of the file actions (src/moss/files/model.ts): names that never
 * clash, moves, the plan of a drop from Finder, and the selection of several
 * files.
 */
import { describe, expect, it } from 'vitest';
import {
  badName,
  copyName,
  dropFolder,
  isInside,
  keepBothName,
  MAX_UPLOAD,
  megabytes,
  movedPath,
  moveProblem,
  pickOne,
  pickRange,
  pickToggle,
  planDrop,
  planWords,
  remap,
  resolveDrop,
  secretName,
  shareDone,
  splitName,
  tidy,
} from '../src/moss/files/model.ts';

const set = (...p: string[]) => new Set(p);

describe('names', () => {
  it('splits a name at its last dot, and keeps a dot file whole', () => {
    expect(splitName('logo.png')).toEqual({ stem: 'logo', ext: '.png' });
    expect(splitName('a.test.ts')).toEqual({ stem: 'a.test', ext: '.ts' });
    expect(splitName('.gitignore')).toEqual({ stem: '.gitignore', ext: '' });
    expect(splitName('Dockerfile')).toEqual({ stem: 'Dockerfile', ext: '' });
  });

  it('refuses names that cannot work', () => {
    expect(badName('')).not.toBeNull();
    expect(badName('   ')).not.toBeNull();
    expect(badName('..')).not.toBeNull();
    expect(badName('a/b')).not.toBeNull();
    expect(badName('a\\b')).not.toBeNull();
    expect(badName('x'.repeat(256))).not.toBeNull();
    expect(badName('notes 2.md')).toBeNull();
  });

  it('gives "Keep both" the next free number', () => {
    expect(keepBothName('src/logo.png', set('src/logo.png'))).toBe('src/logo 2.png');
    expect(keepBothName('src/logo.png', set('src/logo.png', 'src/logo 2.png'))).toBe(
      'src/logo 3.png',
    );
    expect(keepBothName('Dockerfile', set('Dockerfile'))).toBe('Dockerfile 2');
  });

  it('names a duplicate "copy", then "copy 2"', () => {
    expect(copyName('src/Header.tsx', set('src/Header.tsx'))).toBe('src/Header copy.tsx');
    expect(copyName('src/Header.tsx', set('src/Header copy.tsx'))).toBe('src/Header copy 2.tsx');
    expect(copyName('src', set('src'))).toBe('src copy');
  });
});

describe('moves', () => {
  it('finds a path inside a folder', () => {
    expect(isInside('a/b/c.ts', 'a/b')).toBe(true);
    expect(isInside('a/b', 'a/b')).toBe(true);
    expect(isInside('a/bc/c.ts', 'a/b')).toBe(false);
    expect(isInside('a/b', '')).toBe(true);
  });

  it('refuses a move to the same folder and a folder into itself', () => {
    expect(moveProblem('src/a.ts', 'src')).not.toBeNull();
    expect(moveProblem('src', 'src/ui')).not.toBeNull();
    expect(moveProblem('src', 'src')).not.toBeNull();
    expect(moveProblem('src/a.ts', 'lib')).toBeNull();
    expect(moveProblem('src/a.ts', '')).toBeNull();
    expect(movedPath('src/a.ts', 'lib')).toBe('lib/a.ts');
    expect(movedPath('src/a.ts', '')).toBe('a.ts');
  });

  it('remaps the paths under a moved folder', () => {
    expect(remap('src/ui/a.ts', 'src/ui', 'lib/ui')).toBe('lib/ui/a.ts');
    expect(remap('src/ui', 'src/ui', 'lib/ui')).toBe('lib/ui');
    expect(remap('src/uix/a.ts', 'src/ui', 'lib/ui')).toBe('src/uix/a.ts');
  });

  it('drops next to the file in view', () => {
    expect(dropFolder('src/ui/Header.tsx')).toBe('src/ui');
    expect(dropFolder('README.md')).toBe('');
    expect(dropFolder(null)).toBe('');
  });
});

describe('secret names', () => {
  it('names the files that Rumi refuses', () => {
    for (const n of [
      '.env',
      '.env.local',
      'id_rsa',
      'site.pem',
      'a.KEY',
      'secrets.json',
      'credentials.json',
    ])
      expect(secretName(n), n).not.toBeNull();
  });

  it('lets templates and plain files through', () => {
    for (const n of ['.env.example', 'README.md', 'monkey.ts', 'keyboard.png', 'logo.png'])
      expect(secretName(n), n).toBeNull();
  });
});

describe('the plan of a drop', () => {
  const taken = set('src/ui/Button.tsx', 'src/ui/logo.png');

  it('marks new files, clashes and skipped files', () => {
    const plan = planDrop(
      'src/ui',
      [
        { name: 'hero.png', size: 214_000 },
        { name: 'Button.tsx', size: 2100 },
        { name: '.env.local', size: 40 },
        { name: 'demo.mov', size: MAX_UPLOAD + 1 },
        { name: 'a/b', size: 1 },
      ],
      taken,
    );
    expect(plan.map((p) => p.status)).toEqual(['new', 'clash', 'skip', 'skip', 'skip']);
    expect(plan[1]?.path).toBe('src/ui/Button.tsx');
    expect(plan[2]?.reason).toMatch(/secrets/);
    expect(plan[3]?.reason).toMatch(/over the limit/);
    expect(planWords(plan)).toBe('2 files, 3 skipped');
  });

  it('skips a folder from Finder', () => {
    const [p] = planDrop('', [{ name: 'assets', size: 0, dir: true }], set());
    expect(p?.status).toBe('skip');
    expect(p?.reason).toMatch(/Folders/);
  });

  it('accepts a file of exactly the limit', () => {
    const [p] = planDrop('', [{ name: 'big.bin', size: MAX_UPLOAD }], set());
    expect(p?.status).toBe('new');
  });

  it('skips the second file with the same name', () => {
    const plan = planDrop(
      '',
      [
        { name: 'a.txt', size: 1 },
        { name: 'a.txt', size: 2 },
      ],
      set(),
    );
    expect(plan.map((p) => p.status)).toEqual(['new', 'skip']);
  });

  it('keeps both: the clash gets a new name', () => {
    const plan = planDrop(
      'src/ui',
      [
        { name: 'Button.tsx', size: 1 },
        { name: 'hero.png', size: 1 },
      ],
      taken,
    );
    const jobs = resolveDrop(plan, 'keep', taken);
    expect(jobs).toEqual([
      { index: 0, path: 'src/ui/Button 2.tsx', overwrite: false },
      { index: 1, path: 'src/ui/hero.png', overwrite: false },
    ]);
  });

  it('replaces: the clash keeps its path and overwrites', () => {
    const plan = planDrop('src/ui', [{ name: 'Button.tsx', size: 1 }], taken);
    expect(resolveDrop(plan, 'replace', taken)).toEqual([
      { index: 0, path: 'src/ui/Button.tsx', overwrite: true },
    ]);
  });

  it('does not upload a skipped file', () => {
    const plan = planDrop('', [{ name: '.env', size: 1 }], set());
    expect(resolveDrop(plan, 'keep', set())).toEqual([]);
  });
});

describe('words and progress', () => {
  it('writes sizes in plain units', () => {
    expect(megabytes(512)).toBe('512 B');
    expect(megabytes(38 * 1024)).toBe('38 KB');
    expect(megabytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
    expect(megabytes(120 * 1024 * 1024)).toBe('120 MB');
  });

  it('counts the share of the bytes that are sent', () => {
    expect(shareDone([])).toBe(1);
    expect(
      shareDone([
        { sent: 50, size: 100 },
        { sent: 0, size: 100 },
      ]),
    ).toBe(0.25);
    expect(shareDone([{ sent: 500, size: 100 }])).toBe(1);
    expect(shareDone([{ sent: 0, size: 0 }])).toBe(0);
  });
});

describe('selecting several files', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];

  it('⌘-click adds and removes, and keeps the last one', () => {
    let s = pickOne('b');
    s = pickToggle(s, 'd');
    expect(s.paths).toEqual(['b', 'd']);
    s = pickToggle(s, 'b');
    expect(s.paths).toEqual(['d']);
    expect(pickToggle(s, 'd').paths).toEqual(['d']);
  });

  it('⇧-click picks the range from the anchor, in either direction', () => {
    const start = pickOne('b');
    expect(pickRange(start, 'd', order).paths).toEqual(['b', 'c', 'd']);
    expect(pickRange(pickOne('d'), 'a', order).paths).toEqual(['a', 'b', 'c', 'd']);
    expect(pickRange(start, 'd', order).anchor).toBe('b');
  });

  it('a range with an unknown path falls back to one file', () => {
    expect(pickRange({ paths: ['x'], anchor: 'x' }, 'c', order)).toEqual({
      paths: ['c'],
      anchor: 'c',
    });
  });

  it('puts a selection back in the order of the tree and drops what is gone', () => {
    expect(tidy(['d', 'a', 'zz', 'a'], order)).toEqual(['a', 'd']);
  });
});

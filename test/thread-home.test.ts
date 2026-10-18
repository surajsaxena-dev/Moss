/**
 * Moss Home in Threadwork: the pure parts. The shape of a
 * repo (one IDE, or parts), what is in a folder in words, the rows of Home,
 * the weeks and the commits, the words of Home, the largest file, the path
 * of a thread, and the layouts of Home.
 */
import { describe, expect, it } from 'vitest';
import { kindOf } from '../src/moss/fit.ts';
import { HOME_LAYOUT_IDS, homeLayoutOf, setHomeLayout, useMoss } from '../src/moss/moss.ts';
import { HOME_LAYOUTS, homeLayoutDef } from '../src/moss/thread/homeLayouts.tsx';
import {
  agoText,
  buildRows,
  commitFacts,
  groupFiles,
  groupLabel,
  headDates,
  LARGE,
  languageFact,
  largeFolders,
  largestText,
  lastChange,
  listWords,
  partWords,
  quietNote,
  reasonOf,
  rootOneByOne,
  rootWeeksOf,
  roundedPath,
  shapeOf,
  sizeText,
  sizeWords,
  sumWeeks,
  threadPath,
  topOf,
  WEEK_MS,
  weekLabels,
  weeksOf,
  whatOf,
  whyOf,
} from '../src/moss/thread/homeModel.ts';

const TS = '#5AA9FF';

/** The files of the shop repo of the preview: TypeScript, with Java billing and Python analysis. */
const SHOP = [
  '.gitignore',
  'README.md',
  'package.json',
  'analysis/clean.py',
  'analysis/weekly.py',
  'api/auth.ts',
  'api/cart.ts',
  'api/jwt.ts',
  'api/orders.ts',
  'api/payments.ts',
  'api/server.ts',
  'api/session.ts',
  'billing/build.gradle',
  'billing/src/main/java/shop/billing/Invoice.java',
  'billing/src/main/java/shop/billing/InvoiceService.java',
  'billing/src/main/java/shop/billing/Ledger.java',
  'billing/src/main/java/shop/billing/TaxTable.java',
  'db/migrations/001_payments.sql',
  'db/migrations/002_status.sql',
  'db/orders-repo.ts',
  'db/schema.sql',
  'deploy/main.tf',
  'deploy/values.yaml',
  'docs/architecture.md',
  'docs/billing.md',
  'etl/load.py',
  'models/features.py',
  'models/forecast.py',
  'notebooks/forecast.ipynb',
  'notebooks/ledger.ipynb',
  'payments/src/main/java/shop/payments/Refunds.java',
  'scripts/seed.sh',
  'tests/cart.test.ts',
  'tests/session.test.ts',
  'web/src/api.ts',
  'web/src/cart.tsx',
  'web/src/session.ts',
  'worker/emails.ts',
  'worker/queue.ts',
];

/** A small Python repo: a notebook, model weights and a small web app. */
const PY = [
  '.gitignore',
  'README.md',
  'app.py',
  'detect.py',
  'model.py',
  'requirements.txt',
  'train.ipynb',
  'utils.py',
  'weights.h5',
  'static/css/style.css',
  'static/img/example-1.jpg',
  'static/img/example-2.jpg',
  'static/img/icon.svg',
  'static/img/logo.png',
  'static/js/upload.js',
  'templates/index.html',
];

describe('the kinds of the files', () => {
  it('knows the languages of code and the kinds of text', () => {
    expect(kindOf('api/auth.ts')).toEqual({ lang: 'TypeScript', color: TS, code: true });
    expect(kindOf('docs/a.md')).toMatchObject({ lang: 'Markdown', code: false });
    expect(kindOf('deploy/values.yaml')).toMatchObject({ lang: 'YAML', code: false });
    expect(kindOf('Makefile')).toBeNull();
  });

  it('finds the top folder of a path', () => {
    expect(topOf('api/auth.ts')).toBe('api');
    expect(topOf('README.md')).toBe('');
    expect(topOf('a/b/c.ts')).toBe('a');
  });

  it('says what is in a folder: code first, then text, then other kinds; one file by its kind', () => {
    expect(whatOf(PY.filter((p) => p.startsWith('static/')))).toBe('JavaScript, CSS, images');
    expect(whatOf(SHOP.filter((p) => p.startsWith('billing/')))).toBe('Java, Gradle');
    expect(whatOf(SHOP.filter((p) => p.startsWith('db/')))).toBe('SQL, TypeScript');
    expect(whatOf(SHOP.filter((p) => p.startsWith('notebooks/')))).toBe('Notebooks');
    expect(whatOf(['train.ipynb'])).toBe('Notebook');
    expect(whatOf(['weights.h5'])).toBe('Model weights');
    expect(whatOf(['requirements.txt'])).toBe('Text');
    expect(whatOf(['.gitignore'])).toBe('Settings');
    expect(whatOf(['LICENSE'])).toBe('License');
    expect(whatOf(['x/a.ts', 'x/b.ts', 'x/c.css', 'x/d.json', 'x/e.md'])).toBe(
      'TypeScript, CSS, JSON',
    );
    expect(whatOf([])).toBe('');
  });
});

describe('the shape of a repo', () => {
  it('gives a repo that mixes languages in their own folders a part for each, at most two', () => {
    const s = shapeOf(SHOP, 'soul');
    expect(s.code).toBe(30);
    expect(s.main).toEqual({ family: 'web', lang: 'TypeScript', files: 15 });
    expect(s.langs.map((l) => [l.lang, l.files])).toEqual([
      ['TypeScript', 15],
      ['Java', 5],
      ['Python', 5],
      ['SQL', 3],
      ['Notebooks', 2],
    ]);
    expect(s.parts.map((p) => [p.ide, p.lang, p.folders, p.code, p.build])).toEqual([
      ['gusto', 'Java', ['billing', 'payments'], 5, 'Gradle'],
      ['atman', 'Python', ['analysis', 'models', 'etl'], 5, null],
    ]);
    expect(Math.round((s.parts[0]?.share ?? 0) * 100)).toBe(17);
    // SQL is a small share, and a folder of notebooks is data: no part for them.
    expect(s.alsoFits).toEqual([]);
    expect(s.notebooks).toEqual(['notebooks/forecast.ipynb', 'notebooks/ledger.ipynb']);
  });

  it('gives a repo of one language one IDE: web files and a notebook are not a second language', () => {
    const s = shapeOf(PY, 'atman');
    expect(s.main).toEqual({ family: 'python', lang: 'Python', files: 5 });
    expect(s.parts).toEqual([]);
    expect(s.mixed).toEqual([]);
    expect(s.code).toBe(6);
  });

  it('makes no part of notebooks, of a small share, or of a language that the IDE of the project fits', () => {
    const notebooks = [
      ...Array.from({ length: 8 }, (_, i) => `src/m${i}.ts`),
      ...Array.from({ length: 6 }, (_, i) => `notebooks/n${i}.ipynb`),
    ];
    expect(shapeOf(notebooks, 'soul').parts).toEqual([]);
    const small = [
      ...Array.from({ length: 20 }, (_, i) => `src/m${i}.ts`),
      'tools/a.py',
      'tools/b.py',
    ];
    expect(shapeOf(small, 'soul').parts).toEqual([]);
    const goToo = [
      ...Array.from({ length: 10 }, (_, i) => `web/m${i}.ts`),
      ...Array.from({ length: 6 }, (_, i) => `svc/m${i}.go`),
    ];
    const s = shapeOf(goToo, 'soul');
    expect(s.parts).toEqual([]);
    expect(s.alsoFits.map((p) => [p.lang, p.ide, p.folders])).toEqual([['Go', 'soul', ['svc']]]);
    expect(whyOf(s, goToo, 'soul').text).toBe(
      'TypeScript is the language of 10 of the 16 code files. Go in svc/ opens in Soul too.',
    );
  });

  it('keeps one IDE when two languages share their folders', () => {
    const paths = [
      ...Array.from({ length: 6 }, (_, i) => `src/m${i}.ts`),
      ...Array.from({ length: 4 }, (_, i) => `src/p${i}.py`),
    ];
    const s = shapeOf(paths, 'soul');
    expect(s.parts).toEqual([]);
    expect(s.mixed).toEqual(['Python']);
    expect(whyOf(s, paths, 'soul').text).toBe(
      'TypeScript is the language of 6 of the 10 code files. Python shares the folders of TypeScript, so one IDE fits the code.',
    );
  });

  it('joins two languages of one IDE into one part', () => {
    const paths = [
      ...Array.from({ length: 10 }, (_, i) => `ml/m${i}.py`),
      ...Array.from({ length: 4 }, (_, i) => `svc/m${i}.go`),
      ...Array.from({ length: 4 }, (_, i) => `core/m${i}.rs`),
    ];
    const s = shapeOf(paths, 'atman');
    expect(s.parts.map((p) => [p.ide, p.lang, p.folders])).toEqual([
      ['soul', 'Go and Rust', ['svc', 'core']],
    ]);
  });
});

describe('the words of Home', () => {
  it('gives the reason for the IDE in one line', () => {
    expect(reasonOf(shapeOf(PY, 'atman'), PY)).toBe('Python with a notebook and a small web app.');
    expect(reasonOf(shapeOf(SHOP, 'soul'), SHOP)).toBe(
      'A TypeScript project with Java and Python parts.',
    );
    const one = [
      ...Array.from({ length: 10 }, (_, i) => `src/m${i}.ts`),
      'analysis/a.py',
      'analysis/b.py',
      'analysis/c.py',
    ];
    expect(reasonOf(shapeOf(one, 'soul'), one)).toBe('A TypeScript project with a Python part.');
    const ts = ['src/a.ts', 'src/b.ts', 'test/a.test.ts'];
    expect(reasonOf(shapeOf(ts, 'soul'), ts)).toBe('TypeScript with tests.');
    const java = ['build.gradle', 'src/A.java', 'src/B.java'];
    expect(reasonOf(shapeOf(java, 'gusto'), java)).toBe('Java with a Gradle build.');
    expect(reasonOf(shapeOf(['a.go', 'b.go'], 'soul'), ['a.go', 'b.go'])).toBe(
      'Go, in 2 code files.',
    );
    expect(reasonOf(shapeOf(['a.md'], 'soul'), ['a.md'])).toBe(
      'No code that Moss knows: text, data and settings.',
    );
  });

  it('says why one IDE, or why parts, in one plain line', () => {
    expect(whyOf(shapeOf(PY, 'atman'), PY, 'atman')).toEqual({
      title: 'Why one IDE',
      text: 'Python is the language of 5 of the 6 code files (the notebook is Python too). HTML, CSS, images and a little JavaScript do not make a second language.',
    });
    expect(whyOf(shapeOf(SHOP, 'soul'), SHOP, 'soul')).toEqual({
      title: 'Why parts',
      text: 'Java and Python are large shares of the code, each in its own folders, so each gets the IDE that fits it. Soul stays the IDE for the project.',
    });
  });

  it('gives the languages as a fact: counts for one language, shares for parts', () => {
    expect(languageFact(shapeOf(PY, 'atman'))).toEqual({
      big: 'Python',
      pct: null,
      sub: '4 files and a notebook · 1 JavaScript file',
    });
    expect(languageFact(shapeOf(SHOP, 'soul'))).toEqual({
      big: 'TypeScript',
      pct: '50%',
      sub: 'Java 17% · Python 17% · SQL 10% · notebooks 7%',
    });
  });

  it('gives the other IDEs a short honest note', () => {
    const py = shapeOf(PY, 'atman');
    expect(quietNote('zeal', py)).toBe('train.ipynb opens here');
    expect(quietNote('gusto', py)).toBe('No Java here');
    expect(quietNote('soul', py)).toBe('');
    const shop = shapeOf(SHOP, 'soul');
    expect(quietNote('zeal', shop)).toBe('The 2 notebooks open here');
    expect(quietNote('atman', shop)).toBe('5 Python files run here');
    expect(quietNote('zeal', shapeOf(['a.ts'], 'soul'))).toBe('No notebooks here');
  });

  it('names a part and a group of rows', () => {
    const part = shapeOf(SHOP, 'soul').parts[0];
    if (!part) throw new Error('no part');
    expect(partWords(part, 6)).toBe('Java, with a Gradle build, 6 files');
    const group = { ide: 'gusto', part, rows: [] };
    expect(groupLabel(group, true)).toBe('Java · Gusto · 0');
    expect(groupLabel({ ide: 'atman', part: null, rows: [] }, false)).toBe(
      'The whole project · Atman · 0',
    );
    expect(groupLabel({ ide: 'soul', part: null, rows: [] }, true)).toBe('The project · Soul · 0');
    expect(listWords(['a'])).toBe('a');
    expect(listWords(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('the rows of Home', () => {
  const pyDistricts = [
    { name: '', files: 9, bytes: 15_800_000 },
    { name: 'static', files: 6, bytes: 330_000 },
    { name: 'templates', files: 1, bytes: 11_000 },
  ];
  const pyRoot = PY.filter((p) => !p.includes('/')).map((name) => ({
    name,
    size: name === 'weights.h5' ? 15 * 1024 * 1024 : 400,
  }));

  it('shows the files at the root one by one in a small repo, code first, then the folders', () => {
    const { groups, skipped, oneByOne } = buildRows({
      districts: pyDistricts,
      paths: PY,
      rootFiles: pyRoot,
      rootDirs: ['static', 'templates', '__pycache__'],
      activity: { weeks: 3, folders: [{ name: 'static', counts: [1, 0, 2] }] },
      rootWeeks: { each: new Map([['app.py', [0, 1, 0]]]), all: null },
      best: 'atman',
      parts: [],
    });
    expect(oneByOne).toBe(true);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.ide).toBe('atman');
    expect(groups[0]?.rows.map((r) => r.name)).toEqual([
      'app.py',
      'detect.py',
      'model.py',
      'utils.py',
      'train.ipynb',
      'README.md',
      'requirements.txt',
      'weights.h5',
      '.gitignore',
      'static/',
      'templates/',
    ]);
    const row = (name: string) => groups[0]?.rows.find((r) => r.name === name);
    expect(row('weights.h5')).toMatchObject({ kind: 'file', what: 'Model weights', files: 1 });
    expect(row('static/')).toMatchObject({ what: 'JavaScript, CSS, images', weeks: [1, 0, 2] });
    // No commits in the weeks: zeros. The log of a file that Moss did not read: not known.
    expect(row('templates/')?.weeks).toEqual([0, 0, 0]);
    expect(row('app.py')?.weeks).toEqual([0, 1, 0]);
    expect(row('model.py')?.weeks).toBeNull();
    expect(skipped).toEqual(['__pycache__']);
  });

  it('puts the files at the root in one row in a larger repo, and the folders of each part in its group', () => {
    const shape = shapeOf(SHOP, 'soul');
    const districts = [
      ...[
        'api',
        'web',
        'worker',
        'tests',
        'db',
        'docs',
        'deploy',
        'scripts',
        'notebooks',
        'billing',
        'payments',
        'analysis',
        'models',
        'etl',
      ].map((name) => ({
        name,
        files: SHOP.filter((p) => p.startsWith(`${name}/`)).length,
        bytes: 1000,
      })),
      { name: '', files: 3, bytes: 368 },
    ];
    const { groups, oneByOne } = buildRows({
      districts,
      paths: SHOP,
      rootFiles: [
        { name: '.gitignore', size: 41 },
        { name: 'README.md', size: 176 },
        { name: 'package.json', size: 151 },
      ],
      rootDirs: ['api', 'node_modules', '.venv', 'build'],
      activity: null,
      rootWeeks: null,
      best: 'soul',
      parts: shape.parts,
    });
    expect(oneByOne).toBe(false);
    expect(groups.map((g) => [g.ide, g.rows.map((r) => r.path)])).toEqual([
      [
        'soul',
        ['api', 'db', 'web', 'deploy', 'docs', 'notebooks', 'tests', 'worker', 'scripts', ''],
      ],
      ['gusto', ['billing', 'payments']],
      ['atman', ['analysis', 'models', 'etl']],
    ]);
    const root = groups[0]?.rows.at(-1);
    expect(root).toMatchObject({
      kind: 'root',
      name: 'Files at the root',
      what: 'JSON, Markdown, settings',
      files: 3,
      weeks: null,
    });
    expect(groupFiles(groups[1] as (typeof groups)[number])).toBe(6);
  });

  it('shows the files at the root one by one only in a small repo', () => {
    expect(rootOneByOne(9, true, 2)).toBe(true);
    expect(rootOneByOne(3, false, 14)).toBe(false);
    expect(rootOneByOne(3, false, 2)).toBe(true);
    expect(rootOneByOne(13, true, 1)).toBe(false);
    expect(rootOneByOne(0, false, 1)).toBe(false);
  });
});

describe('the weeks and the commits', () => {
  // The end of the last week: noon on Saturday 17 October 2026, in the time of this computer.
  const end = new Date(2026, 9, 17, 12).getTime();
  const at = (weeksBack: number, days = 1) =>
    new Date(end - weeksBack * WEEK_MS - days * 24 * 3600_000).toISOString();

  it('counts the commits of each week, the oldest first', () => {
    expect(weeksOf([at(0), at(0, 2), at(2), at(5)], end, 4, true)).toEqual([0, 1, 0, 2]);
    // A list that stopped at its limit: the weeks up to its oldest commit are not known.
    expect(weeksOf([at(0), at(1), at(2)], end, 4, false)).toEqual([null, null, 1, 1]);
    // A list that reaches past the weeks knows them all.
    expect(weeksOf([at(0), at(6)], end, 4, false)).toEqual([0, 0, 0, 1]);
    expect(sumWeeks([1, null, 2])).toEqual({ total: 3, partial: true });
  });

  it('labels the weeks by the day each one starts, and the last one "This week"', () => {
    expect(weekLabels(end, 3)).toEqual(['Sep 26', 'Oct 3', 'This week']);
  });

  it('says the last change from the weeks, and nothing when a week is not known', () => {
    expect(lastChange([0, 1, 0, 3])).toBe('this week');
    expect(lastChange([0, 1, 0, 0])).toBe('2 weeks ago');
    expect(lastChange([2, 0, 1, 0])).toBe('last week');
    expect(lastChange([0, 0, 0, 0])).toBe('not in 4 weeks');
    expect(lastChange([null, 0, 0])).toBeNull();
    expect(lastChange(null)).toBeNull();
  });

  it('says how long ago a time was', () => {
    const now = new Date(2026, 9, 17, 9).getTime();
    expect(agoText(new Date(2026, 9, 17, 1).getTime(), now)).toBe('today');
    expect(agoText(new Date(2026, 9, 16, 23).getTime(), now)).toBe('yesterday');
    expect(agoText(new Date(2026, 9, 15, 9).getTime(), now)).toBe('2 days ago');
    expect(agoText(new Date(2026, 8, 26).getTime(), now)).toBe('3 weeks ago');
    expect(agoText(new Date(2026, 4, 17).getTime(), now)).toBe('5 months ago');
    expect(agoText(new Date(2024, 9, 1).getTime(), now)).toBe('2 years ago');
  });

  it('follows the branch in front from HEAD, not the other branches', () => {
    const c = (hash: string, parents: string[], weeksBack: number, refs: string[] = []) => ({
      hash,
      parents,
      date: at(weeksBack),
      refs,
    });
    const graph = [
      c('f1', ['m2'], 0, ['feature']),
      c('m3', ['m2'], 0, ['HEAD -> main', 'origin/main']),
      c('m2', ['m1'], 1),
      c('m1', [], 3),
    ];
    const dates = headDates(graph);
    expect(dates).toEqual([at(0), at(1), at(3)]);
    expect(headDates([c('a', [], 0, ['main'])])).toBeNull();
    const facts = commitFacts(dates ?? [], true, end, 4);
    expect(facts).toMatchObject({ total: 3, more: false, weeks: [1, 0, 1, 1] });
    expect(facts.last).toBe(Date.parse(at(0)));
    expect(commitFacts([at(0), at(1)], false, end, 4)).toMatchObject({
      total: 2,
      more: true,
      weeks: [null, null, null, 1],
    });
  });

  it('counts a commit of two files at the root once for all of them', () => {
    const logs = new Map([
      [
        'a.py',
        {
          commits: [
            { hash: 'x', date: at(0) },
            { hash: 'y', date: at(2) },
          ],
          full: true,
        },
      ],
      ['b.py', { commits: [{ hash: 'x', date: at(0) }], full: true }],
    ]);
    expect(rootWeeksOf(logs, ['a.py', 'b.py'], end, 3)).toEqual({
      each: new Map([
        ['a.py', [1, 0, 1]],
        ['b.py', [0, 0, 1]],
      ]),
      all: [1, 0, 1],
    });
    // A file whose log Moss did not read: the row of all the files does not know its weeks.
    expect(rootWeeksOf(logs, ['a.py', 'c.py'], end, 3).all).toBeNull();
  });
});

describe('the size and the largest file', () => {
  it('uses bytes, then kilobytes of 1024 bytes, then megabytes', () => {
    expect(sizeWords(0)).toEqual({ value: '0', unit: 'B' });
    expect(sizeWords(860)).toEqual({ value: '860', unit: 'B' });
    expect(sizeWords(1024)).toEqual({ value: '1', unit: 'KB' });
    expect(sizeWords(1536)).toEqual({ value: '1.5', unit: 'KB' });
    expect(sizeWords(1.2 * 1024 * 1024)).toEqual({ value: '1.2', unit: 'MB' });
    expect(sizeWords(1023.7 * 1024)).toEqual({ value: '1', unit: 'MB' });
    expect(sizeWords(Number.NaN)).toEqual({ value: '0', unit: 'B' });
    expect(sizeText(1536)).toBe('1.5 KB');
  });

  it('looks for a large file only in the folders that can hold one', () => {
    expect(
      largeFolders([
        { name: '', files: 3, bytes: 20 * LARGE },
        { name: 'a', files: 9, bytes: 2 * LARGE },
        { name: 'b', files: 9, bytes: LARGE - 1 },
        { name: 'c', files: 2, bytes: 5 * LARGE },
      ]).map((d) => d.name),
    ).toEqual(['c', 'a']);
    expect(largestText({ name: 'weights.h5', bytes: 15 * LARGE })).toBe('weights.h5 is 15 MB');
    expect(largestText({ name: 'models/net.onnx', bytes: 2 * LARGE })).toBe('net.onnx is 2 MB');
    expect(largestText({ name: 'a.ts', bytes: 900 })).toBe('No large files');
    expect(largestText(null)).toBe('No large files');
  });
});

describe('the path of a thread', () => {
  it('draws round corners', () => {
    expect(
      roundedPath(
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
        ],
        2,
      ),
    ).toBe('M2,0 L8,0 Q10,0 10,2 L10,8 Q10,10 8,10 L2,10 Q0,10 0,8 L0,2 Q0,0 2,0 Z');
    expect(
      roundedPath(
        [
          [0, 0],
          [10, 0],
          [10, 10],
        ],
        2,
        false,
      ),
    ).toBe('M0,0 L8,0 Q10,0 10,2 L10,10');
  });

  it('runs the thread along to a gutter, down the gutter and into the card', () => {
    expect(threadPath({ x: 0, y: 0 }, 20, { x: 40, y: 0 })).toBe('M0,0 L40,0');
    expect(threadPath({ x: 0, y: 0 }, 20, { x: 40, y: 30 }, 8)).toBe(
      'M0,0 L12,0 Q20,0 20,8 L20,22 Q20,30 28,30 L40,30',
    );
    // From the rows on the right to a card on the left.
    expect(threadPath({ x: 60, y: 40 }, 40, { x: 20, y: 10 }, 8)).toBe(
      'M60,40 L48,40 Q40,40 40,32 L40,18 Q40,10 32,10 L20,10',
    );
  });
});

describe('the layouts of Home', () => {
  it('has Stage first, for a new person, and one entry for each layout', () => {
    expect(HOME_LAYOUTS.map((l) => [l.id, l.name])).toEqual([
      ['stage', 'Stage'],
      ['stage-woven', 'Stage + woven activity'],
      ['weave', 'Weave'],
      ['margin', 'Margin'],
    ]);
    expect(HOME_LAYOUTS.map((l) => l.id)).toEqual([...HOME_LAYOUT_IDS]);
    expect(homeLayoutDef('margin').name).toBe('Margin');
  });

  it('keeps the choice in the store of Moss: Stage for a new person, an unknown id changes nothing', () => {
    expect(useMoss.getState().homeLayout).toBeNull();
    expect(homeLayoutOf()).toBe('stage');
    setHomeLayout('weave');
    expect(homeLayoutOf()).toBe('weave');
    setHomeLayout('gone');
    expect(homeLayoutOf()).toBe('weave');
    setHomeLayout('margin');
    expect(homeLayoutOf()).toBe('margin');
    setHomeLayout('stage');
    expect(homeLayoutOf()).toBe('stage');
  });
});

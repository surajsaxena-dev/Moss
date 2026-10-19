/**
 * The collections of Pulse (src/moss/pulse/collections.ts): the layout on
 * disk (collections, versions, loose sets, the _snapshots folders), the next
 * version and its plan, the layers of the values, and the snapshots (the
 * name, the file, what changed since and the plan of a restore).
 */
import { describe, expect, it } from 'vitest';
import {
  type Collection,
  collectionsOf,
  compareSnapshot,
  isPulseMetaPath,
  isSnapshotPath,
  makeSnapshot,
  newVersionPlan,
  nextVersion,
  parseCollectionMeta,
  parseSnapshot,
  parseVersionMeta,
  resolveValues,
  restorePlan,
  setKeys,
  setsExcludingSnapshots,
  snapshotFiles,
  snapshotName,
  type Version,
  versionNameProblem,
  versionOf,
} from '../src/moss/pulse/collections.ts';

const PATHS = [
  'api/payments/collection.pulse',
  'api/payments/collection.pre.js',
  'api/payments/local.values',
  'api/payments/staging.values',
  'api/payments/v1/version.pulse',
  'api/payments/v1/create-payment.http',
  'api/payments/v1/_snapshots/2026-10-01-first.pulsesnap',
  'api/payments/v1/_snapshots/2026-10-18-before-launch.pulsesnap',
  'api/payments/v2/version.pulse',
  'api/payments/v2/version.post.js',
  'api/payments/v2/list-payments.http',
  'api/payments/v2/create-payment.http',
  'api/payments/v2/refunds/refund.http',
  'api/payments/v10/version.pulse',
  'api/payments/v10/create-payment.http',
  'api/payments/notes/readme.md',
  'api/payments/_snapshots/version.pulse',
  'api/payments/_snapshots/odd.http',
  'requests/orders/get-one.http',
  'requests/orders/list.http',
  'requests/_snapshots/collection.pulse',
];

const TEXTS = new Map([
  [
    'api/payments/collection.pulse',
    '# The payments API\nname = Payments\ndescription = Take and refund payments\nplace = staging\nowner = team-pay\n',
  ],
  ['api/payments/v1/version.pulse', 'status = previous\nbasePath = /v1\n'],
  ['api/payments/v2/version.pulse', 'basePath = /api/v2\nnotes = Adds refunds\napiKey = two\n'],
  ['api/payments/v10/version.pulse', '# no status\nbasePath = /v10\n'],
]);

const version = (over: Partial<Version>): Version => ({
  dir: 'api/payments/v2',
  name: 'v2',
  status: 'current',
  basePath: '/v2',
  notes: null,
  requests: [],
  scripts: { pre: null, post: null },
  snapshots: [],
  ...over,
});

const collection = (versions: Version[]): Collection => ({
  dir: 'api/payments',
  name: 'Payments',
  description: null,
  place: null,
  versions,
  scripts: { pre: null, post: null },
});

describe('the layout of the collections', () => {
  it('reads the .pulse files: known keys only, an empty value counts as none', () => {
    expect(parseCollectionMeta('name = Payments\nplace =\nowner = x\n')).toEqual({
      name: 'Payments',
      description: null,
      place: null,
    });
    const v = parseVersionMeta('status = Previous\nbasePath = /v1\nnotes = Old\nregion = eu\n');
    expect(v.status).toBe('previous');
    expect(v.basePath).toBe('/v1');
    expect(v.notes).toBe('Old');
    // status and notes give no value: a {{status}} of a request comes from the place.
    expect([...v.values]).toEqual([
      ['basePath', '/v1'],
      ['region', 'eu'],
    ]);
    expect(parseVersionMeta('status = beta\n').status).toBeNull();
  });

  it('finds the collections, their versions in natural order and the loose sets', () => {
    const { collections, looseSets } = collectionsOf(PATHS, TEXTS);
    expect(collections).toHaveLength(1);
    const c = collections[0] as Collection;
    expect(c.dir).toBe('api/payments');
    expect(c.name).toBe('Payments');
    expect(c.description).toBe('Take and refund payments');
    expect(c.place).toBe('staging');
    expect(c.scripts).toEqual({ pre: 'api/payments/collection.pre.js', post: null });
    // v2 before v10; the _snapshots folder is never a version.
    expect(c.versions.map((v) => v.name)).toEqual(['v1', 'v2', 'v10']);

    const [v1, v2, v10] = c.versions as [Version, Version, Version];
    expect(v1.status).toBe('previous');
    expect(v1.snapshots).toEqual([
      'api/payments/v1/_snapshots/2026-10-18-before-launch.pulsesnap',
      'api/payments/v1/_snapshots/2026-10-01-first.pulsesnap',
    ]);
    expect(v2.requests).toEqual([
      'api/payments/v2/create-payment.http',
      'api/payments/v2/list-payments.http',
    ]);
    expect(v2.scripts).toEqual({ pre: null, post: 'api/payments/v2/version.post.js' });
    expect(v2.basePath).toBe('/api/v2');
    expect(v2.notes).toBe('Adds refunds');
    // No status: the newest version is current, the one before it previous.
    expect(v2.status).toBe('previous');
    expect(v10.status).toBe('current');
    expect(v10.snapshots).toEqual([]);

    // A subfolder of a version and a plain folder are loose sets; _snapshots never.
    expect(looseSets).toEqual([
      {
        dir: 'api/payments/v2/refunds',
        name: 'refunds',
        files: ['api/payments/v2/refunds/refund.http'],
      },
      {
        dir: 'requests/orders',
        name: 'orders',
        files: ['requests/orders/get-one.http', 'requests/orders/list.http'],
      },
    ]);
  });

  it('names a collection after its folder when collection.pulse has no name', () => {
    const { collections, looseSets } = collectionsOf(
      [
        'shop/collection.pulse',
        'shop/v1/version.pulse',
        'shop/v1/a.http',
        'other/version.pulse',
        'other/b.http',
      ],
      new Map(),
    );
    expect(collections.map((c) => c.name)).toEqual(['shop']);
    expect(collections[0]?.versions[0]?.status).toBe('current');
    // A version folder with no collection above it is a loose set.
    expect(looseSets.map((s) => s.dir)).toEqual(['other']);
  });

  it('tells the snapshot and the .pulse paths apart', () => {
    expect(isSnapshotPath('api/v1/_snapshots')).toBe(true);
    expect(isSnapshotPath('api/v1/_snapshots/a.pulsesnap')).toBe(true);
    expect(isSnapshotPath('api/v1/a.pulsesnap')).toBe(true);
    expect(isSnapshotPath('api/v1/my_snapshots/a.http')).toBe(false);
    expect(isPulseMetaPath('api/collection.pulse')).toBe(true);
    expect(isPulseMetaPath('api/v1/version.pulse')).toBe(true);
    expect(isPulseMetaPath('api/v1/_snapshots/version.pulse')).toBe(false);
    expect(isPulseMetaPath('api/v1/other.pulse')).toBe(false);
    expect(setsExcludingSnapshots(PATHS).some((s) => s.dir.includes('_snapshots'))).toBe(false);
  });

  it('finds the version of a request', () => {
    const { collections } = collectionsOf(PATHS, TEXTS);
    expect(versionOf(collections, 'api/payments/v2/create-payment.http')?.version.name).toBe('v2');
    expect(versionOf(collections, 'requests/orders/list.http')).toBeNull();
  });
});

describe('a new version', () => {
  it('raises the name and the version number of the base path', () => {
    const next = (basePath: string | null, name = 'v2') =>
      nextVersion(
        collection([version({ name: 'v1', basePath: null }), version({ name, basePath })]),
      );
    expect(next('/v2')).toMatchObject({ name: 'v3', basePath: '/v3' });
    expect(next('/api/v2')).toMatchObject({ name: 'v3', basePath: '/api/v3' });
    expect(next('/api/v2/')).toMatchObject({ basePath: '/api/v3/' });
    expect(next(null)).toMatchObject({ name: 'v3', basePath: '/v3' });
    expect(next(null, 'v9')).toMatchObject({ name: 'v10', basePath: '/v10' });
    // A base path with no version number stays.
    expect(next('/payments')).toMatchObject({ basePath: '/payments' });
    expect(next('/v2')?.from.name).toBe('v2');
    expect(nextVersion(collection([]))).toBeNull();
  });

  it('checks the name of a new version', () => {
    const c = collection([version({ name: 'v2' })]);
    expect(versionNameProblem(c, 'v3')).toBeNull();
    expect(versionNameProblem(c, ' ')).toBe('Write a name for the version, for example v3.');
    expect(versionNameProblem(c, 'V2')).toBe('Payments has a version V2 already.');
    for (const bad of ['a/b', '..', '_snapshots', '.v3', 'v 3'])
      expect(versionNameProblem(c, bad)).not.toBeNull();
  });

  it('plans the copy, the removal of the copied snapshots and the writes', () => {
    const v2 = version({
      dir: 'api/payments/v2',
      snapshots: ['api/payments/v2/_snapshots/2026-10-18-x.pulsesnap'],
    });
    const c = collection([version({ dir: 'api/payments/v1', name: 'v1' }), v2]);
    const old =
      '# Version two\nstatus = current\nbasePath = /v2\nnotes = Adds refunds\nregion = eu\n';
    const texts = new Map([['api/payments/v2/version.pulse', old]]);
    const plan = newVersionPlan(
      c,
      { name: 'v3', basePath: '/v3', markPrevious: true, at: new Date(2026, 9, 19, 10, 30) },
      texts,
    );
    expect(plan.copy).toEqual({ from: 'api/payments/v2', to: 'api/payments/v3' });
    expect(plan.remove).toEqual(['api/payments/v3/_snapshots']);
    expect(plan.writes).toEqual([
      {
        path: 'api/payments/v3/version.pulse',
        text: '# Version two\nstatus = current\nbasePath = /v3\nnotes = Copied from v2 on 2026-10-19\nregion = eu\n',
      },
      // Only the status line of the old version changes.
      {
        path: 'api/payments/v2/version.pulse',
        text: '# Version two\nstatus = previous\nbasePath = /v2\nnotes = Adds refunds\nregion = eu\n',
      },
    ]);

    const quiet = newVersionPlan(c, { name: 'v3', basePath: '', markPrevious: false }, texts);
    expect(quiet.writes).toHaveLength(1);
    expect(quiet.writes[0]?.text).not.toContain('basePath');
  });

  it('adds the keys that a version.pulse lacks and needs its text', () => {
    const c = collection([version({ dir: 'api/payments/v2' })]);
    const plan = newVersionPlan(
      c,
      { name: 'v3', basePath: '/v3', markPrevious: true, at: new Date(2026, 9, 19) },
      new Map([['api/payments/v2/version.pulse', 'basePath = /v2\n\n']]),
    );
    expect(plan.remove).toEqual([]);
    expect(plan.writes.map((w) => w.text)).toEqual([
      'basePath = /v3\nstatus = current\nnotes = Copied from v2 on 2026-10-19\n\n',
      'basePath = /v2\nstatus = previous\n\n',
    ]);
    expect(() =>
      newVersionPlan(c, { name: 'v3', basePath: '/v3', markPrevious: true }, new Map()),
    ).toThrow('Pulse needs the text of api/payments/v2/version.pulse first.');
    expect(() =>
      newVersionPlan(collection([]), { name: 'v1', basePath: '', markPrevious: false }, new Map()),
    ).toThrow('Payments has no version to copy yet.');
    expect(() =>
      newVersionPlan(c, { name: 'v2', basePath: '', markPrevious: false }, new Map()),
    ).toThrow('Payments has a version v2 already.');
  });

  it('sets keys with the least change', () => {
    expect(setKeys('', { status: 'current' })).toBe('status = current\n');
    expect(setKeys('a = 1\r\nstatus = x\r\n', { status: 'previous' })).toBe(
      'a = 1\r\nstatus = previous\r\n',
    );
    expect(setKeys('status = a\nb = 2\nstatus = b\n', { status: 'c' })).toBe(
      'status = a\nb = 2\nstatus = c\n',
    );
    expect(setKeys('status = a\nb = 2\n', { status: null })).toBe('b = 2\n');
    expect(setKeys('a = 1\n', { notes: 'two\nlines' })).toBe('a = 1\nnotes = two lines\n');
  });
});

describe('the values of a request in a version', () => {
  it('takes the run first, then the request, then the version, then the place', () => {
    const values = resolveValues({
      run: new Map([['token', 'from-run']]),
      request: new Map([
        ['id', '7'],
        ['token', 'from-request'],
      ]),
      version: new Map([
        ['basePath', '/v2'],
        ['id', '9'],
      ]),
      place: new Map([
        ['base', 'https://api.pay.dev'],
        ['basePath', '/v1'],
        ['token', 'from-place'],
      ]),
      placeFile: 'api/payments/staging.values',
      versionFile: 'api/payments/v2/version.pulse',
    });
    expect(Object.fromEntries(values)).toEqual({
      token: { value: 'from-run', source: 'run' },
      id: { value: '7', source: 'request' },
      basePath: { value: '/v2', source: 'version', file: 'api/payments/v2/version.pulse' },
      base: { value: 'https://api.pay.dev', source: 'place', file: 'api/payments/staging.values' },
    });
    expect(resolveValues({}).size).toBe(0);
    expect(resolveValues({ place: new Map([['a', '1']]) }).get('a')).toEqual({
      value: '1',
      source: 'place',
    });
  });
});

describe('the snapshots of a version', () => {
  const at = new Date(2026, 9, 18, 9, 15);

  it('names a snapshot after its day and its label, with a free name', () => {
    expect(snapshotName('Before launch!', at)).toBe('2026-10-18-before-launch.pulsesnap');
    expect(snapshotName('Café crème', at)).toBe('2026-10-18-cafe-creme.pulsesnap');
    expect(snapshotName('  ***  ', at)).toBe('2026-10-18-snapshot.pulsesnap');
    expect(
      snapshotName(
        'Before launch',
        at,
        new Set([
          'api/v1/_snapshots/2026-10-18-before-launch.pulsesnap',
          '2026-10-18-before-launch-2.pulsesnap',
        ]),
      ),
    ).toBe('2026-10-18-before-launch-3.pulsesnap');
  });

  it('writes a snapshot and reads it back', () => {
    const text = makeSnapshot('Before launch', at, {
      'version.pulse': 'basePath = /v1\n',
      'b.http': 'GET {{base}}/b\n',
      'a.http': 'GET {{base}}/a\n',
    });
    expect(text.endsWith('\n')).toBe(true);
    const snap = parseSnapshot(text);
    expect(snap?.label).toBe('Before launch');
    expect(snap?.at).toBe(at.toISOString());
    expect(Object.keys(snap?.files ?? {})).toEqual(['a.http', 'b.http', 'version.pulse']);
  });

  it('rejects a file that is not a snapshot', () => {
    const ok = { label: 'x', at: '2026-10-18T09:00:00.000Z', files: { 'a.http': 'GET /' } };
    const bad = (over: Record<string, unknown>) => JSON.stringify({ ...ok, ...over });
    expect(parseSnapshot(JSON.stringify(ok))).not.toBeNull();
    expect(parseSnapshot('not json')).toBeNull();
    expect(parseSnapshot('[]')).toBeNull();
    expect(parseSnapshot(bad({ label: 4 }))).toBeNull();
    expect(parseSnapshot(bad({ at: 'yesterday' }))).toBeNull();
    expect(parseSnapshot(bad({ files: [] }))).toBeNull();
    expect(parseSnapshot(bad({ files: { 'a.http': 3 } }))).toBeNull();
    for (const name of ['../x.http', 'sub/a.http', 'a\\b.http', '..', '.', '', 'a\u0000.http'])
      expect(parseSnapshot(bad({ files: { [name]: 'GET /' } }))).toBeNull();
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`r${i}.http`, '']));
    expect(parseSnapshot(bad({ files: many }))).toBeNull();
    const big = 'x'.repeat(4 * 1024 * 1024 + 1);
    expect(parseSnapshot(bad({ files: { 'a.http': big, 'b.http': big } }))).toBeNull();
    // A key that Pulse does not know is fine.
    expect(parseSnapshot(bad({ by: 'ada' }))).not.toBeNull();
  });

  it('lists the files that a snapshot holds', () => {
    expect(snapshotFiles(PATHS, 'api/payments/v2')).toEqual([
      'api/payments/v2/create-payment.http',
      'api/payments/v2/list-payments.http',
      'api/payments/v2/version.post.js',
      'api/payments/v2/version.pulse',
    ]);
  });

  it('tells what changed since a snapshot, with the JSON diff of a body', () => {
    const snap = {
      'version.pulse': 'basePath = /v1\n',
      'create.http':
        '# Create\nPOST {{base}}/payments\nContent-Type: application/json\n\n{ "amount": {{amount}}, "currency": "EUR" }\n\n> status == 201\n',
      'gone.http': '# Gone\nGET {{base}}/gone\n',
      'same.http': 'GET {{base}}/same\n',
    };
    const now = {
      'version.pulse': 'basePath = /v1\n',
      'create.http':
        '# Create\nPOST {{base}}/payments\nContent-Type: application/json\n\n{ "amount": {{amount}}, "currency": "USD", "note": "x" }\n\n> status == 201\n',
      'same.http': 'GET {{base}}/same\n',
      'new.http': 'GET {{base}}/new\n',
      'b.http': 'GET {{base}}/b\n',
    };
    const changes = compareSnapshot(snap, now);
    expect(changes.map((c) => [c.kind, c.name, c.added, c.removed])).toEqual([
      ['M', 'create.http', 1, 1],
      ['D', 'gone.http', 0, 2],
      ['A', 'b.http', 1, 0],
      ['A', 'new.http', 1, 0],
    ]);
    const m = changes[0];
    expect(m?.diff).toEqual({ removed: [5], added: [5] });
    expect(m?.json?.before).toBe('{ "amount": "{{amount}}", "currency": "EUR" }');
    expect(m?.json?.marks.counts).toEqual({ added: 1, changed: 1, gone: 0 });
    expect(m?.json?.marks.chg.get('$.currency')).toBe('"EUR"');
    expect(m?.json?.marks.add.has('$.note')).toBe(true);
    expect(changes[1]?.diff).toBeNull();

    // A body that is not JSON gives no JSON diff.
    const plain = compareSnapshot(
      { 'a.http': 'POST /\n\nhello\n' },
      { 'a.http': 'POST /\n\nhello there\n' },
    );
    expect(plain[0]?.json).toBeUndefined();
  });

  it('plans a restore: the sha of now guards each changed file', () => {
    const snap = {
      'a.http': 'GET /a\n',
      'gone.http': 'GET /gone\n',
      'same.http': 'GET /same\n',
      'version.pulse': 'status = current\nbasePath = /v1\n',
    };
    const now = {
      'a.http': { text: 'GET /a?changed\n', sha: 'sha-a' },
      'same.http': { text: 'GET /same\n', sha: 'sha-same' },
      'new.http': { text: 'GET /new\n', sha: 'sha-new' },
      'version.pulse': { text: 'status = previous\nbasePath = /v1/x\n', sha: 'sha-v' },
    };
    const plan = restorePlan(snap, now, 'api/payments/v1');
    expect(plan.writes).toEqual([
      { path: 'api/payments/v1/a.http', text: 'GET /a\n', baseSha: 'sha-a' },
      { path: 'api/payments/v1/gone.http', text: 'GET /gone\n', baseSha: null },
      // The status of now stays: a restore never turns an old version current again.
      {
        path: 'api/payments/v1/version.pulse',
        text: 'status = previous\nbasePath = /v1\n',
        baseSha: 'sha-v',
      },
    ]);
    expect(plan.keeps).toEqual(['api/payments/v1/new.http']);
  });
});

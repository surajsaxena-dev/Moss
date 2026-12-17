/**
 * The helpers of the viewers of an answer (src/moss/pulse/shape.ts): the
 * shape in plain words, the first list of records as a table, a chart for
 * the table, the times of a run and the table as CSV.
 */
import { describe, expect, it } from 'vitest';
import { type JsonNode, parseJson } from '../src/moss/pulse/json.ts';
import {
  axisOf,
  chartOf,
  chartsOf,
  csvOf,
  isIsoDate,
  partsOf,
  rowsOf,
  rowsOfCsv,
  shapeOf,
  stats,
  type Table,
} from '../src/moss/pulse/shape.ts';

const json = (text: string) => parseJson(text) as JsonNode;

const PAYMENTS = json(`{
  "data": [
    { "id": "pay_9f2c41", "amount": 1250, "currency": "EUR", "status": "paid", "created": "2026-10-14T09:12:00Z", "refunded_at": null, "tags": ["web"] },
    { "id": "pay_1a7d03", "amount": 9900, "currency": "EUR", "status": "open", "created": "2026-10-16T11:00:00Z", "refunded_at": "2026-10-17T08:00:00Z", "tags": [] },
    { "id": "pay_77b0e2", "amount": 4200, "currency": "EUR", "status": "paid", "created": "2026-10-18T17:40:00Z", "refunded_at": null, "note": "gift", "tags": ["app", "gift"] }
  ],
  "has_more": false,
  "total": 3,
  "meta": { "page": 1, "pages": [{ "n": 1 }] }
}`);

describe('the shape of an answer', () => {
  it('merges the items of a list of objects and tells each key in plain words', () => {
    expect(shapeOf(PAYMENTS)).toEqual([
      { depth: 0, key: 'data', type: 'array', note: '3 items' },
      { depth: 1, key: 'id', type: 'string', note: 'like pay_9f2c41' },
      { depth: 1, key: 'amount', type: 'number', note: '1,250 to 9,900' },
      { depth: 1, key: 'currency', type: 'string', note: 'always "EUR"' },
      { depth: 1, key: 'status', type: 'string', note: '"paid" or "open"' },
      { depth: 1, key: 'created', type: 'date', note: '14 Oct to 18 Oct' },
      { depth: 1, key: 'refunded_at', type: 'date', note: '17 Oct 2026 · sometimes null' },
      { depth: 1, key: 'tags', type: 'array', note: '0 to 2 strings · like web' },
      { depth: 1, key: 'note', type: 'string', note: '"gift" · in 1 of 3 items' },
      { depth: 0, key: 'has_more', type: 'boolean', note: 'false' },
      { depth: 0, key: 'total', type: 'number', note: '3' },
      { depth: 0, key: 'meta', type: 'object', note: '2 keys' },
      { depth: 1, key: 'page', type: 'number', note: '1' },
      { depth: 1, key: 'pages', type: 'array', note: '1 item' },
      { depth: 2, key: 'n', type: 'number', note: '1' },
    ]);
  });

  it('gives a first row with no key for a root that is not an object', () => {
    expect(shapeOf(json('[{"a": 1}, {"a": "x"}, {"a": null}]'))).toEqual([
      { depth: 0, key: '', type: 'array', note: '3 items' },
      { depth: 1, key: 'a', type: 'mixed', note: 'string or number · sometimes null' },
    ]);
    expect(shapeOf(json('"hello"'))).toEqual([
      { depth: 0, key: '', type: 'string', note: '"hello"' },
    ]);
    expect(shapeOf(json('[]'))).toEqual([{ depth: 0, key: '', type: 'array', note: 'empty' }]);
  });

  it('reads at most 200 items of a list and gives at most 300 rows', () => {
    const items = Array.from({ length: 250 }, (_, i) => `{"n": ${i}}`).join(',');
    const rows = shapeOf(json(`{"list": [${items}]}`));
    expect(rows[0]?.note).toBe('250 items · shape of the first 200');
    expect(rows[1]).toEqual({ depth: 1, key: 'n', type: 'number', note: '0 to 199' });

    const wide = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, i]));
    expect(shapeOf(json(JSON.stringify(wide)))).toHaveLength(300);
    expect(shapeOf(json(JSON.stringify(wide)), { maxRows: 5 })).toHaveLength(5);
  });

  it('knows an ISO date', () => {
    expect(isIsoDate('2026-10-14')).toBe(true);
    expect(isIsoDate('2026-10-14T09:12:00.123+02:00')).toBe(true);
    expect(isIsoDate('2026-13-14')).toBe(false);
    expect(isIsoDate('14 Oct 2026')).toBe(false);
    expect(isIsoDate('20261014')).toBe(false);
  });
});

describe('a table of records', () => {
  it('finds the first list of objects, breadth first', () => {
    const t = rowsOf(PAYMENTS) as Table;
    expect(t.path).toBe('body.data');
    expect(t.columns).toEqual([
      'id',
      'amount',
      'currency',
      'status',
      'created',
      'refunded_at',
      'tags',
      'note',
    ]);
    expect(t.rows).toHaveLength(3);
    expect(t.rows[0]).toMatchObject({ id: 'pay_9f2c41', amount: 1250, refunded_at: null });
    // A nested list stays one value.
    expect(t.rows[2]?.tags).toEqual(['app', 'gift']);

    const root = rowsOf(json('[{"a": 1}, {"b": {"c": true}}]')) as Table;
    expect(root.path).toBe('body');
    expect(root.columns).toEqual(['a', 'b']);
    expect(root.rows[1]).toEqual({ b: { c: true } });

    // body.items is one level up from body.meta.list.
    const deep = rowsOf(json('{"meta": {"list": [{"x": 1}]}, "items": [{"y": 2}]}')) as Table;
    expect(deep.path).toBe('body.items');
    expect(rowsOf(json('{"a": [1, 2], "b": {"c": "x"}}'))).toBeNull();
  });

  it('keeps each digit of a number that is too large for a JavaScript number', () => {
    const t = rowsOf(json('[{"id": 12345678901234567890, "n": 12.5}]')) as Table;
    expect(t.rows[0]).toEqual({ id: '12345678901234567890', n: 12.5 });
  });

  it('picks a chart: dates give a line, strings give bars, no number gives none', () => {
    expect(chartOf(rowsOf(PAYMENTS))).toEqual({ x: 'created', y: 'amount', type: 'line' });
    const bars = { columns: ['id', 'name', 'sales'], rows: [{ id: 1, name: 'Tea', sales: 40 }] };
    expect(chartOf(bars)).toEqual({ x: 'name', y: 'sales', type: 'bar' });
    // A column like "id" is a measure only when no other column of numbers is there.
    expect(chartOf({ columns: ['user_id', 'name'], rows: [{ user_id: 3, name: 'Ada' }] })).toEqual({
      x: 'name',
      y: 'user_id',
      type: 'bar',
    });
    expect(chartOf({ columns: ['paid', 'name'], rows: [{ paid: 3, name: 'Ada' }] })?.y).toBe(
      'paid',
    );
    expect(chartOf({ columns: ['name'], rows: [{ name: 'Ada' }] })).toBeNull();
    expect(chartOf({ columns: ['n'], rows: [{ n: 1 }] })).toBeNull();
    expect(
      chartOf({
        columns: ['n', 'x'],
        rows: [
          { n: 1, x: 'a' },
          { n: 'two', x: 'b' },
        ],
      }),
    ).toBeNull();
    expect(chartOf(null)).toBeNull();
  });
});

describe('the charts of a table', () => {
  it('gives every chart that suits the data, the best one first', () => {
    expect(chartsOf(rowsOf(PAYMENTS)).map((c) => `${c.type} ${c.y} ${c.x}`)).toEqual([
      'line amount created',
      'bar amount created',
      'area amount created',
      // The parts of a whole go by the column with the fewest groups.
      'pie amount status',
    ]);
    const two = {
      columns: ['name', 'sales', 'cost'],
      rows: [
        { name: 'Tea', sales: 40, cost: 10 },
        { name: 'Cup', sales: 30, cost: -2 },
        { name: 'Pot', sales: 20, cost: 5 },
      ],
    };
    expect(chartsOf(two).map((c) => c.type)).toEqual(['bar', 'line', 'area', 'pie', 'scatter']);
    expect(chartsOf(two).at(-1)).toEqual({ x: 'cost', y: 'sales', type: 'scatter' });
    // Numbers below zero are no parts of a whole.
    const below = { columns: ['name', 'cost'], rows: two.rows };
    expect(chartsOf(below).map((c) => c.type)).toEqual(['bar', 'line', 'area']);
    expect(chartsOf(null)).toEqual([]);
    expect(chartsOf({ columns: ['name'], rows: [{ name: 'Tea' }] })).toEqual([]);
  });

  it('adds up the parts of a pie, the largest first, and the rest is one part', () => {
    const rows = [
      { s: 'open', n: 1 },
      { s: 'paid', n: 5 },
      { s: 'open', n: 2 },
      { s: null, n: 2 },
      { s: 'void', n: 0 },
    ];
    expect(partsOf(rows, 's', 'n')).toEqual([
      { name: 'paid', value: 5, share: 0.5 },
      { name: 'open', value: 3, share: 0.3 },
      { name: 'No name', value: 2, share: 0.2 },
    ]);
    const many = Array.from({ length: 8 }, (_, i) => ({ s: `p${i}`, n: 10 - i }));
    expect(partsOf(many, 's', 'n').map((p) => p.name)).toEqual([
      'p0',
      'p1',
      'p2',
      'p3',
      'p4',
      'Other (3)',
    ]);
    expect(partsOf(many.slice(0, 6), 's', 'n').at(-1)?.name).toBe('p5');
    expect(partsOf(many, 's', 'n').reduce((s, p) => s + p.share, 0)).toBeCloseTo(1);
    expect(partsOf([{ s: 'a', n: 0 }], 's', 'n')).toEqual([]);
  });

  it('gives an axis steps that read well, below zero too', () => {
    expect(axisOf(0, 9900)).toEqual([0, 2500, 5000, 7500, 10000]);
    expect(axisOf(0, 0.3)).toEqual([0, 0.1, 0.2, 0.3]);
    expect(axisOf(-5, 12)).toEqual([-5, 0, 5, 10, 15]);
    expect(axisOf(0, 0)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(axisOf(7, 7).length).toBeGreaterThan(1);
  });
});

describe('a CSV answer', () => {
  it('becomes records: quotes, commas and line breaks in a cell, numbers as numbers', () => {
    const t = rowsOfCsv(
      '﻿id,name,price,\r\n1,"Lamp, ""red""",19.5,\r\n02,"two\nlines",,x\r\n',
    ) as Table;
    expect(t.columns).toEqual(['id', 'name', 'price', 'Column 4']);
    expect(t.rows).toEqual([
      { id: 1, name: 'Lamp, "red"', price: 19.5, 'Column 4': null },
      { id: '02', name: 'two\nlines', price: null, 'Column 4': 'x' },
    ]);
    expect(rowsOfCsv('a\tb\n1\t2', '\t')?.rows).toEqual([{ a: 1, b: 2 }]);
    expect(rowsOfCsv('n,n\n1,2')?.columns).toEqual(['n', 'n 2']);
    expect(rowsOfCsv('only one line, here')).toBeNull();
    expect(rowsOfCsv('one\ncolumn')).toBeNull();
    expect(rowsOfCsv('a,b\n1,2\n3,4\n5,6', ',', 2)?.rows).toHaveLength(2);
  });
});

describe('the times of a run', () => {
  it('gives the median and the 95th percentile by nearest rank', () => {
    const times = Array.from({ length: 20 }, (_, i) => (i + 1) * 10);
    expect(stats(times)).toEqual({ n: 20, p50: 100, p95: 190, min: 10, max: 200 });
    expect(stats([42])).toEqual({ n: 1, p50: 42, p95: 42, min: 42, max: 42 });
    expect(stats([30, 10, 20])).toEqual({ n: 3, p50: 20, p95: 30, min: 10, max: 30 });
    expect(stats([])).toEqual({ n: 0, p50: 0, p95: 0, min: 0, max: 0 });
    expect(stats([Number.NaN, 5]).n).toBe(1);
  });
});

describe('a table as CSV', () => {
  it('quotes a cell with a comma, a quote or a line break (RFC 4180)', () => {
    const csv = csvOf({
      columns: ['name', 'note', 'n', 'tags', 'gone'],
      rows: [
        { name: 'Tea, green', note: 'a "fine" cup', n: 12.5, tags: ['a', 'b'], gone: null },
        { name: 'Cup', note: 'two\nlines', n: 3, tags: [], gone: true },
      ],
    });
    expect(csv).toBe(
      'name,note,n,tags,gone\r\n' +
        '"Tea, green","a ""fine"" cup",12.5,"[""a"",""b""]",\r\n' +
        'Cup,"two\nlines",3,[],true\r\n',
    );
    expect(csvOf({ columns: [], rows: [] })).toBe('\r\n');
  });
});

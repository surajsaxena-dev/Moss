/**
 * What the language servers answer for rename, signature help and the call
 * hierarchy, as small plain values (src/moss/lspedit.ts).
 */
import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { editParts } from '../src/moss/gustomodel.ts';
import {
  callEntries,
  callEntry,
  callRoot,
  cleanName,
  kindWord,
  renameTarget,
  signatureParts,
  signatureView,
  wordAround,
} from '../src/moss/lspedit.ts';
import { repoPlaces } from '../src/moss/navigate.tsx';

const doc = Text.of(['public class OrderService {', '  int total = price * qty;', '}']);

describe('the word at the caret', () => {
  it('finds the word around an offset, at its start, in the middle and at its end', () => {
    const at = doc.line(2).from + 2; // before "int"
    expect(wordAround(doc, at)).toMatchObject({ text: 'int' });
    expect(wordAround(doc, at + 1)).toMatchObject({ text: 'int' });
    expect(wordAround(doc, at + 3)).toMatchObject({ text: 'int' });
  });

  it('knows letters of other scripts and "$" and "_"', () => {
    const d = Text.of(['let größe_1 = $x;']);
    expect(wordAround(d, 6)?.text).toBe('größe_1');
    expect(wordAround(d, 14)?.text).toBe('$x');
  });

  it('gives null between words, and for an empty line', () => {
    expect(wordAround(Text.of(['a  b']), 2)).toBeNull();
    expect(wordAround(Text.of(['']), 0)).toBeNull();
  });
});

describe('the name to rename', () => {
  const pos = doc.line(1).from + 14; // in "OrderService"
  const range = {
    start: { line: 0, character: 13 },
    end: { line: 0, character: 25 },
  };

  it('takes a range, and a range with a placeholder', () => {
    expect(renameTarget(range, doc, pos)).toEqual({
      from: 13,
      to: 25,
      text: 'OrderService',
    });
    expect(renameTarget({ range, placeholder: 'Order Service' }, doc, pos)).toMatchObject({
      text: 'Order Service',
    });
  });

  it('takes the word when the server says "use the word", and null for no rename', () => {
    expect(renameTarget({ defaultBehavior: true }, doc, pos)).toMatchObject({
      text: 'OrderService',
    });
    expect(renameTarget(null, doc, pos)).toBeNull();
    expect(renameTarget('nonsense', doc, pos)).toBeNull();
    expect(renameTarget({ foo: 1 }, doc, pos)).toBeNull();
  });

  it('refuses an empty range and a very long one', () => {
    expect(renameTarget({ start: range.start, end: range.start }, doc, pos)).toBeNull();
    const long = Text.of(['x'.repeat(500)]);
    expect(
      renameTarget({ start: { line: 0, character: 0 }, end: { line: 0, character: 400 } }, long, 3),
    ).toBeNull();
  });

  it('cleans the name that a user types', () => {
    expect(cleanName('  newName \n')).toBe('newName');
    expect(cleanName('a\nb')).toBe('a b');
    expect(cleanName('x'.repeat(500)).length).toBe(200);
  });
});

describe('signature help', () => {
  const help = {
    signatures: [
      {
        label: 'total(price: number, qty: number): number',
        documentation: { kind: 'markdown', value: 'The total of an order.' },
        parameters: [
          { label: 'price: number', documentation: 'The price of one.' },
          { label: 'qty: number' },
        ],
      },
      { label: 'total(order: Order): number', parameters: [{ label: [6, 18] }] },
    ],
    activeSignature: 0,
    activeParameter: 1,
  };

  it('gives the signature, the range of each parameter and the one at the caret', () => {
    const v = signatureView(help);
    expect(v).toMatchObject({
      label: 'total(price: number, qty: number): number',
      active: 1,
      index: 0,
      count: 2,
      doc: 'The total of an order.',
      paramDoc: null,
    });
    expect(v?.params).toEqual([
      [6, 19],
      [21, 32],
    ]);
  });

  it('shows the documentation of the parameter that is active', () => {
    expect(signatureView({ ...help, activeParameter: 0 })?.paramDoc).toBe('The price of one.');
  });

  it('takes the parameters of a label with offsets, and the signature that is active', () => {
    const v = signatureView({ ...help, activeSignature: 1, activeParameter: 0 });
    expect(v).toMatchObject({ label: 'total(order: Order): number', index: 1, active: 0 });
    expect(v?.params).toEqual([[6, 18]]);
  });

  it('has no active parameter when the server says null, or when the number is out of range', () => {
    expect(
      signatureView({
        signatures: [{ label: 'f(a)', parameters: [{ label: 'a' }], activeParameter: null }],
        activeParameter: 0,
      })?.active,
    ).toBeNull();
    expect(signatureView({ ...help, activeParameter: 9 })?.active).toBeNull();
  });

  it('gives null for no signature, and ignores a bad one', () => {
    expect(signatureView(null)).toBeNull();
    expect(signatureView({ signatures: [] })).toBeNull();
    expect(signatureView({ signatures: [{ label: '' }] })).toBeNull();
    expect(signatureView({ signatures: [{ nope: 1 }] })).toBeNull();
    // A range that is not in the label does not count.
    const v = signatureView({
      signatures: [{ label: 'f(a)', parameters: [{ label: [10, 12] }, { label: 'zzz' }] }],
    });
    expect(v?.params).toEqual([null, null]);
  });

  it('cuts the label of the display in three pieces around the parameter', () => {
    const v = signatureView(help);
    if (!v) throw new Error('no view');
    expect(signatureParts(v)).toEqual([
      { text: 'total(price: number, ', active: false },
      { text: 'qty: number', active: true },
      { text: '): number', active: false },
    ]);
    expect(signatureParts({ ...v, active: null })).toEqual([{ text: v.label, active: false }]);
  });
});

describe('the call hierarchy', () => {
  const item = (name: string, path: string, line: number, kind = 6) => ({
    name,
    kind,
    detail: 'com.shop.Orders',
    path,
    external: null,
    range: { start: { line, character: 2 }, end: { line: line + 3, character: 1 } },
    selectionRange: { start: { line, character: 7 }, end: { line, character: 7 + name.length } },
    data: { id: 42 },
  });

  it('reads an item with its place from the range of its name', () => {
    expect(callEntry(item('total', 'src/Orders.java', 11))).toMatchObject({
      name: 'total',
      path: 'src/Orders.java',
      line: 11,
      character: 7,
      kind: 6,
      detail: 'com.shop.Orders',
    });
    // The item goes back to the server as it came.
    expect(callEntry(item('total', 'a.java', 1))?.raw).toMatchObject({ data: { id: 42 } });
  });

  it('knows a place outside the repo and ignores a bad item', () => {
    const outside = callEntry({ ...item('map', 'a', 0), path: null, external: '/usr/lib/x.java' });
    expect(outside).toMatchObject({ path: null, external: '/usr/lib/x.java' });
    expect(callEntry({ nope: 1 })).toBeNull();
    expect(callEntry(null)).toBeNull();
    // A path with ".." is not a path of the repo.
    expect(callEntry({ ...item('x', '../../etc/passwd', 0) })?.path).toBeNull();
  });

  it('takes the first item of "prepareCallHierarchy"', () => {
    expect(callRoot([item('total', 'a.java', 3)])?.name).toBe('total');
    expect(callRoot([])).toBeNull();
    expect(callRoot(null)).toBeNull();
  });

  it('gives the callers from "from" and the callees from "to"', () => {
    const incoming = [
      { from: item('checkout', 'src/Cart.java', 20), fromRanges: [] },
      { from: item('report', 'src/Report.java', 5), fromRanges: [] },
      { nothing: true },
    ];
    expect(callEntries(incoming, 'in').map((e) => e.name)).toEqual(['checkout', 'report']);
    const outgoing = [{ to: item('round', 'src/Money.java', 9), fromRanges: [] }];
    expect(callEntries(outgoing, 'out').map((e) => e.name)).toEqual(['round']);
    expect(callEntries(outgoing, 'in')).toEqual([]);
    expect(callEntries(null, 'in')).toEqual([]);
  });

  it('has a word for a kind of symbol', () => {
    expect(kindWord(6)).toBe('Method');
    expect(kindWord(12)).toBe('Function');
    expect(kindWord(999)).toBe('Symbol');
    expect(kindWord(null)).toBe('Symbol');
  });
});

describe('the places of implementations', () => {
  it('keeps the files of the repo, each place once', () => {
    const list = repoPlaces([
      { path: 'a/A.java', external: null, line: 3, character: 2 },
      { path: 'a/A.java', external: null, line: 3, character: 2 },
      { path: 'a/B.java', external: null, line: 0, character: 0 },
      { path: null, external: '/usr/lib/X.java', line: 1, character: 1 },
    ]);
    expect(list.map((p) => `${p.path}:${p.line}`)).toEqual(['a/A.java:3', 'a/B.java:0']);
  });
});

describe('a workspace edit that renames files', () => {
  it('lists the renames of files of the repo, and applies the edits to the file as it is now', () => {
    const edit = {
      documentChanges: [
        {
          textDocument: { path: 'src/Order.java' },
          edits: [
            {
              range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } },
              newText: 'Basket',
            },
          ],
        },
        { kind: 'rename', oldPath: 'src/Order.java', newPath: 'src/Basket.java' },
        // The server names the new path after the rename: the edit is for the file before it moves.
        {
          textDocument: { path: 'src/Basket.java' },
          edits: [
            {
              range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } },
              newText: 'Basket',
            },
          ],
        },
        { kind: 'delete', uri: 'x' },
      ],
    };
    const parts = editParts(edit, 'src/Order.java');
    expect(parts.renames).toEqual([{ from: 'src/Order.java', to: 'src/Basket.java' }]);
    expect(parts.front).toHaveLength(2);
    expect(parts.others).toEqual([]);
    // A rename and a delete are file operations; a rename of a symbol applies the renames.
    expect(parts.fileOps).toBe(2);
  });

  it('leaves out a rename that goes outside the repo', () => {
    const parts = editParts(
      { documentChanges: [{ kind: 'rename', oldPath: 'a.java', newPath: null }] },
      'a.java',
    );
    expect(parts.renames).toEqual([]);
    expect(parts.fileOps).toBe(1);
  });
});

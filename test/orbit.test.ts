/**
 * The places of the files in Orbit (src/moss/Orbit.tsx): one file with its
 * links and the files that only name it, and several selected files with the
 * files that they share.
 */
import { describe, expect, it } from 'vitest';
import { MAX_MEMBERS, orbitOf, orbitOfMany } from '../src/moss/Orbit.tsx';

const E = (...pairs: Array<[string, string]>) => pairs.map(([from, to]) => ({ from, to }));

const edges = E(
  ['header', 'theme'],
  ['header', 'button'],
  ['header', 'logo'],
  ['footer', 'theme'],
  ['footer', 'button'],
  ['footer', 'links'],
  ['nav', 'theme'],
  ['nav', 'routes'],
  ['nav', 'logo'],
  ['app', 'header'],
  ['app', 'nav'],
  ['layout', 'header'],
  ['layout', 'footer'],
  ['layout', 'nav'],
);

describe('orbitOf', () => {
  it('puts the files that it uses on the right and the files that use it on the left', () => {
    const o = orbitOf('header', edges);
    const uses = o.nodes.filter((n) => n.side === 'uses').map((n) => n.path);
    const by = o.nodes.filter((n) => n.side === 'by').map((n) => n.path);
    expect(uses).toEqual(['button', 'logo', 'theme']);
    expect(by).toEqual(['app', 'layout']);
    expect(o.nodes.every((n) => !n.names)).toBe(true);
  });

  it('shows the files that name a file with no links, dashed, on the left', () => {
    const o = orbitOf('schema.sql', edges, ['README.md', 'schema.sql', 'docs/db.md']);
    expect(o.nodes.map((n) => n.path)).toEqual(['README.md', 'docs/db.md']);
    expect(o.nodes.every((n) => n.names && n.side === 'by')).toBe(true);
  });

  it('ignores the files that name it when an import links to it', () => {
    const o = orbitOf('header', edges, ['README.md']);
    expect(o.nodes.some((n) => n.path === 'README.md')).toBe(false);
  });
});

describe('orbitOfMany', () => {
  const o = orbitOfMany(['header', 'footer', 'nav'], edges);
  const node = (p: string) => o.nodes.find((n) => n.path === p);

  it('keeps the selected files in the middle and out of the ring', () => {
    expect(o.members).toEqual(['header', 'footer', 'nav']);
    expect(o.nodes.some((n) => o.members.includes(n.path))).toBe(false);
  });

  it('marks a file that all use, some use, or one uses', () => {
    expect(node('theme')?.share).toBe('all');
    expect(node('button')?.share).toBe('some');
    expect(node('logo')?.share).toBe('some');
    expect(node('links')?.share).toBe('one');
    expect(node('routes')?.share).toBe('one');
  });

  it('says which selected files link with each file', () => {
    expect(node('theme')?.who).toEqual(['header', 'footer', 'nav']);
    expect(node('button')?.who).toEqual(['header', 'footer']);
    expect(node('logo')?.who).toEqual(['header', 'nav']);
  });

  it('puts the files that use the selection on the left, shared ones first', () => {
    const by = o.nodes.filter((n) => n.side === 'by');
    expect(by.map((n) => n.path)).toEqual(['layout', 'app']);
    expect(by[0]?.share).toBe('all');
    expect(by[1]?.share).toBe('some');
  });

  it('puts the shared files first on the right', () => {
    const uses = o.nodes.filter((n) => n.side === 'uses').map((n) => n.path);
    expect(uses.slice(0, 3)).toEqual(['theme', 'button', 'logo']);
  });

  it('does not mark "all" for a selection of one file', () => {
    const one = orbitOfMany(['header'], edges);
    expect(one.nodes.every((n) => n.share === 'one')).toBe(true);
  });

  it('caps the members and counts the rest', () => {
    const many = Array.from({ length: MAX_MEMBERS + 3 }, (_, i) => `f${i}`);
    const r = orbitOfMany(many, []);
    expect(r.members).toHaveLength(MAX_MEMBERS);
    expect(r.hidden).toBe(3);
  });

  it('counts the files that do not fit on a side', () => {
    const wide = E(...Array.from({ length: 12 }, (_, i): [string, string] => ['a', `dep${i}`]));
    const r = orbitOfMany(['a', 'b'], wide);
    expect(r.nodes.filter((n) => n.side === 'uses')).toHaveLength(7);
    expect(r.moreUses).toBe(5);
  });
});

/**
 * The params of the window of Moss: the desktop replaces them, Moss merges
 * its own opens into them, and a change that Claude suggests waits for the
 * kernel before its file opens.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  cleanParams,
  markApplied,
  openMoss,
  setParams,
  useParams,
  wasApplied,
} from '../src/nav.ts';
import { readSuggestion } from '../src/suggest.ts';

describe('the params of the window', () => {
  beforeEach(() => useParams.setState({ params: {}, change: null }));

  it('keeps only the known params, as text', () => {
    expect(
      cleanParams({ repoId: 'r_abc123', line: 12, path: 'a.ts', x: 'no', n: Number.NaN }),
    ).toEqual({ repoId: 'r_abc123', line: '12', path: 'a.ts' });
    expect(cleanParams(null)).toEqual({});
    expect(cleanParams({ path: 'x'.repeat(5000) })).toEqual({});
  });

  it('replaces the params with the params of the desktop, and merges its own opens', () => {
    setParams({ repoId: 'r_abc123', path: 'a.ts', line: '3' });
    openMoss({ ide: 'atman', n: '1' });
    expect(useParams.getState().params).toEqual({
      repoId: 'r_abc123',
      path: 'a.ts',
      line: '3',
      ide: 'atman',
      n: '1',
    });
    setParams({ repoId: 'r_abc123', path: 'b.ts', n: '2' });
    expect(useParams.getState().params).toEqual({ repoId: 'r_abc123', path: 'b.ts', n: '2' });
  });

  it('holds a change and opens its file only after the change is in it', () => {
    const change = JSON.stringify({ path: 'a.ts', isNew: false, edits: [{ old: 'x', new: 'y' }] });
    setParams({ repoId: 'r_abc123', path: 'a.ts', change, n: '7' });
    const s = useParams.getState();
    expect(s.params).toEqual({ repoId: 'r_abc123', n: '7' });
    expect(s.change?.text).toBe(change);
    // The same request again (a reload of the page) does not put the change in twice.
    markApplied(s.change?.key ?? '');
    expect(wasApplied(s.change?.key ?? '')).toBe(true);
    setParams({ repoId: 'r_abc123', path: 'a.ts', change, n: '7' });
    expect(useParams.getState().params).toEqual({ repoId: 'r_abc123', path: 'a.ts', n: '7' });
  });
});

describe('a change that Claude suggests', () => {
  it('reads a good change and refuses a bad one', () => {
    expect(
      readSuggestion(
        JSON.stringify({ path: 'src/a.ts', isNew: true, edits: [{ old: '', new: 'x' }] }),
      ),
    ).toEqual({ path: 'src/a.ts', isNew: true, edits: [{ old: '', new: 'x' }] });
    expect(readSuggestion('not json')).toBeNull();
    expect(readSuggestion(JSON.stringify({ path: '../x', isNew: false, edits: [] }))).toBeNull();
    expect(
      readSuggestion(
        JSON.stringify({ path: '/etc/x', isNew: false, edits: [{ old: 'a', new: 'b' }] }),
      ),
    ).toBeNull();
    expect(
      readSuggestion(JSON.stringify({ path: 'a.ts', isNew: false, edits: [{ old: 1, new: 'b' }] })),
    ).toBeNull();
  });
});

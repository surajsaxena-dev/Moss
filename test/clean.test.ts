/**
 * The cleaner of HTML from outside Rumi: style elements and style attributes
 * go away before the parse, and the scan stays fast on hostile text.
 */
import { describe, expect, it } from 'vitest';
import { withoutStyles } from '../src/security/clean.ts';

describe('withoutStyles', () => {
  it('removes style elements and style attributes', () => {
    expect(withoutStyles('<p>a</p><style>p{}</style><b style="color:red">b</b>')).toBe(
      '<p>a</p><b>b</b>',
    );
    expect(withoutStyles('<STYLE type="x">x</STYLE >z')).toBe('z');
    // "<styles>" is not a style element.
    expect(withoutStyles('<styles>keep</styles>')).toBe('<styles>keep</styles>');
    // A style element with no end tag takes the rest with it.
    expect(withoutStyles('a<style>b')).toBe('a');
  });

  it('stays fast on many style tags with no end tag', () => {
    const t = Date.now();
    withoutStyles('<style>'.repeat(200_000));
    withoutStyles(`<p style="${'x'.repeat(500_000)}`);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

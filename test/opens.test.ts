/**
 * The file endings that Moss opens (moss/opens.ts): its file associations in
 * Moss.app. The list has no repeat, and each ending is a lower case dot ending.
 */
import { describe, expect, it } from 'vitest';
import { OPENED_EXTENSIONS } from '../src/moss/opens.ts';

describe('the files that Moss opens', () => {
  it('has each ending once, in the form ".ext"', () => {
    expect(new Set(OPENED_EXTENSIONS).size).toBe(OPENED_EXTENSIONS.length);
    expect(OPENED_EXTENSIONS.length).toBeLessThanOrEqual(200);
    for (const end of OPENED_EXTENSIONS) expect(end).toMatch(/^\.[a-z0-9][a-z0-9.+-]{0,15}$/);
  });

  it('has the endings that Moss is made for', () => {
    for (const end of ['.ts', '.py', '.ipynb', '.java', '.md', '.http'])
      expect(OPENED_EXTENSIONS).toContain(end);
  });
});

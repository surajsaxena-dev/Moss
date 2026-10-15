/**
 * The links of a Markdown file: a link of the repo becomes a repo path, and
 * a bad escape in a link does not stop the page.
 */
import { describe, expect, it } from 'vitest';
import { resolveLink } from '../src/files/access.ts';

describe('resolveLink', () => {
  it('finds the repo path of a link', () => {
    expect(resolveLink('docs/guide/a.md', '../img/b%20c.png')).toBe('docs/img/b c.png');
    expect(resolveLink('docs/a.md', '/README.md#top')).toBe('README.md');
    expect(resolveLink('docs/a.md', 'https://example.org/x')).toBeNull();
    expect(resolveLink('docs/a.md', '#part')).toBeNull();
  });

  it('keeps a part with a bad escape as it is', () => {
    expect(resolveLink('a.md', '100%.md')).toBe('100%.md');
    expect(resolveLink('docs/a.md', '%E0%A4%A.png')).toBe('docs/%E0%A4%A.png');
  });
});

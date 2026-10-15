/**
 * The pure parts of Gauge in the page: the numbers and their words, the
 * slider of the users on a log scale, the rows of the file tree of the
 * deploy files, and the reasons as sentences.
 */
import { describe, expect, it } from 'vitest';
import {
  count,
  money,
  sentence,
  size,
  sliderToUsers,
  treeRows,
  users,
  usersToSlider,
} from '../src/moss/gaugewords.ts';

describe('gauge words', () => {
  it('writes numbers, sizes and money in a short form', () => {
    expect(users(200000)).toBe('200,000');
    expect(count(1333.3)).toBe('1,333');
    expect(count(2_100_000)).toBe('2.1 M');
    expect(count(0.75)).toBe('0.75');
    expect(count(6)).toBe('6');
    expect(size(768)).toBe('768 MB');
    expect(size(23 * 1024)).toBe('23 GB');
    expect(size(1.5 * 1024)).toBe('1.5 GB');
    expect(money(null)).toBe('—');
    expect(money(0)).toBe('$0');
    expect(money(870.4)).toBe('≈ $870');
  });

  it('keeps the slider of the users on a log scale with round numbers', () => {
    expect(usersToSlider(100)).toBe(0);
    expect(usersToSlider(100_000_000)).toBe(1);
    expect(usersToSlider(10_000)).toBeCloseTo(1 / 3);
    expect(sliderToUsers(0)).toBe(100);
    expect(sliderToUsers(1)).toBe(100_000_000);
    for (const n of [100, 1_000, 10_000, 200_000, 5_000_000])
      expect(sliderToUsers(usersToSlider(n))).toBe(n);
    // Two significant digits at most.
    expect(String(sliderToUsers(0.5123))).toMatch(/^\d{1,2}0*$/);
  });

  it('makes the rows of a file tree: each folder once, then its files', () => {
    const rows = treeRows([
      'deploy/helm/shop/values.yaml',
      'deploy/helm/shop/Chart.yaml',
      'deploy/helm/shop/templates/api.yaml',
    ]);
    expect(rows.map((r) => `${r.kind}:${r.name}:${r.depth}`)).toEqual([
      'dir:deploy/helm/shop:0',
      'file:Chart.yaml:1',
      'dir:templates:1',
      'file:api.yaml:2',
      'file:values.yaml:1',
    ]);
  });

  it('writes a reason as a sentence', () => {
    expect(sentence('a loop over rows (line 24)')).toBe('A loop over rows (line 24).');
    expect(sentence('Set a size limit.')).toBe('Set a size limit.');
    expect(sentence('')).toBe('');
  });
});

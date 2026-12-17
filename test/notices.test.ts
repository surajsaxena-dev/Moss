import { describe, expect, it } from 'vitest';
import { chosenLicense } from '../vite/notices.ts';

describe('the license Moss gives for a crate with no license file', () => {
  it('takes MIT first among the licenses a crate offers, in each way of writing them', () => {
    expect(chosenLicense('Zlib OR Apache-2.0 OR MIT')).toBe('MIT');
    expect(chosenLicense('MIT/Apache-2.0')).toBe('MIT');
    expect(chosenLicense('(Apache-2.0 OR BSL-1.0)')).toBe('Apache-2.0');
    expect(chosenLicense('BSD-3-Clause')).toBe('BSD-3-Clause');
    expect(chosenLicense('MPL-2.0')).toBe('MPL-2.0');
  });

  it('has no text when the crate needs two licenses together, or one Moss does not carry', () => {
    expect(chosenLicense('Apache-2.0 AND ISC')).toBeNull();
    expect(chosenLicense('Unicode-3.0')).toBeNull();
  });
});

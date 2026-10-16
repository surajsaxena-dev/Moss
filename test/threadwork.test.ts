/**
 * The shared parts of Threadwork, the first look of Moss.
 *
 * - The sheen sweeps only when you go to an IDE from another room: never at
 *   the start, never for Moss Home or the room of your VS Code.
 */
import { describe, expect, it } from 'vitest';
import { sweepsTo } from '../src/moss/thread/Sheen.tsx';

describe('the sheen of Threadwork', () => {
  it('sweeps when the room changes to an IDE, and only then', () => {
    expect(sweepsTo('home', 'soul')).toBe(true);
    expect(sweepsTo('soul', 'atman')).toBe(true);
    expect(sweepsTo('vscode', 'gusto')).toBe(true);
    // At the start of Moss, the room in front shows with no sweep.
    expect(sweepsTo(null, 'soul')).toBe(false);
    // The same room, Moss Home and the room of your VS Code: no sweep.
    expect(sweepsTo('zeal', 'zeal')).toBe(false);
    expect(sweepsTo('soul', 'home')).toBe(false);
    expect(sweepsTo('soul', 'vscode')).toBe(false);
  });
});

/**
 * The shared parts of Threadwork, the first look of Moss.
 *
 * - Each tool has an info card: what it does, where it is, how to use it,
 *   its keys. The card stands below its button, or above it near the end
 *   of the window, and always inside the window.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOLS } from '../src/moss/thread/art.tsx';
import { cardPlace } from '../src/moss/thread/Info.tsx';
import { TOOL_INFO } from '../src/moss/thread/toolInfo.ts';

describe('the info cards of the tools', () => {
  it('has a card for each tool, in plain words, with no other product name', () => {
    for (const t of TOOLS) {
      const info = TOOL_INFO[t.id];
      expect(info, t.id).toBeDefined();
      if (!info) continue;
      expect(info.what.length).toBeGreaterThan(20);
      expect(info.where.length).toBeGreaterThan(5);
      expect(info.how.length).toBeGreaterThanOrEqual(2);
      expect(info.how.length).toBeLessThanOrEqual(3);
      const text = [info.what, info.where, ...info.how, ...info.keys.flat()].join(' ');
      expect(text).not.toMatch(/VS Code|Spyder|Jupyter|IntelliJ|PyCharm|JetBrains|Eclipse/);
    }
    expect(Object.keys(TOOL_INFO).sort()).toEqual(TOOLS.map((t) => t.id).sort());
  });

  it('puts the card below its button, above it near the end of the window, inside the window', () => {
    const view = { width: 1200, height: 800 };
    const card = { width: 300, height: 240 };
    // Room below: the card is under the button, centered on it.
    const below = cardPlace({ left: 500, top: 100, right: 522, bottom: 122 }, card, view);
    expect(below).toEqual({ left: 361, top: 130, above: false });
    // No room below: the card is above the button.
    const above = cardPlace({ left: 500, top: 700, right: 522, bottom: 722 }, card, view);
    expect(above.above).toBe(true);
    expect(above.top).toBe(700 - 8 - 240);
    // Near the edges: the card stays inside the window.
    expect(cardPlace({ left: 2, top: 100, right: 24, bottom: 122 }, card, view).left).toBe(8);
    expect(cardPlace({ left: 1180, top: 100, right: 1198, bottom: 122 }, card, view).left).toBe(
      1200 - 300 - 8,
    );
  });
});

/**
 * Assistant panels: the text of the panels may name the three assistants
 * (Claude, ChatGPT, Antigravity) and the programs that Rumi runs for them, but
 * no other product.
 */
describe('the words of the assistant panels', () => {
  it('name Claude, ChatGPT and Antigravity, and no other product', () => {
    const dir = join(__dirname, '../src/moss/ai');
    const text = readdirSync(dir)
      .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n');
    for (const name of ['Claude', 'ChatGPT', 'Antigravity']) expect(text).toContain(name);
    expect(text).not.toMatch(
      /VS Code|Spyder|Jupyter|IntelliJ|PyCharm|JetBrains|Eclipse|Copilot|Cursor|Windsurf|Cody\b/,
    );
  });
});

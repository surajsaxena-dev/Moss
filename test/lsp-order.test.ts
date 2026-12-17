/**
 * The messages about one file reach its language server in the order that Moss sends them
 * (src/moss/lsp.ts). Enigma runs the calls of a page side by side, so without the order a request
 * could overtake the change before it, and the server would answer for the old text.
 */
import { describe, expect, it, vi } from 'vitest';

const sent: string[] = [];
/** The changes wait for this gate, as a slow engine does. */
let gate: Promise<void> = Promise.resolve();

vi.mock('@engine', async () => ({
  Turns: (await import('../src/engine/turns.ts')).Turns,
  kernel: {
    state: 'online',
    onEvent: () => () => {},
    onState: () => () => {},
    call: async (name: string, args: Record<string, unknown>) => {
      if (name === 'lsp.change') await gate;
      if (name.startsWith('lsp.') && name !== 'lsp.status')
        sent.push(`${name} ${String(args.text ?? args.method ?? '')}`.trim());
      if (name === 'lsp.open') return { server: 'test', diagnostics: [] };
      if (name === 'lsp.status') return { languages: [] };
      return { result: null };
    },
  },
}));

(globalThis as { window?: unknown }).window ??= globalThis;

const { lspChange, lspClose, lspOpen, lspRequest } = await import('../src/moss/lsp.ts');

describe('the order of the messages of a file', () => {
  it('sends a request after the changes before it, and the changes in their order', async () => {
    expect(await lspOpen('r_aaaaaaaaaa', 'a.ts', 'one')).toBe(true);
    let open!: () => void;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    lspChange('r_aaaaaaaaaa', 'a.ts', 'two');
    lspChange('r_aaaaaaaaaa', 'a.ts', 'three');
    const asked = lspRequest('r_aaaaaaaaaa', 'a.ts', 'textDocument/hover', {
      position: { line: 0, character: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));
    // The engine is slow with the first change: the request waits for it.
    expect(sent).toEqual(['lsp.open one']);
    open();
    await asked;
    expect(sent).toEqual([
      'lsp.open one',
      'lsp.change two',
      'lsp.change three',
      'lsp.request textDocument/hover',
    ]);
  });

  it('closes a file after its last change, and a failed change does not stop the queue', async () => {
    sent.length = 0;
    gate = Promise.reject(new Error('the engine is gone'));
    gate.catch(() => {});
    expect(await lspOpen('r_aaaaaaaaaa', 'b.ts', 'one')).toBe(true);
    lspChange('r_aaaaaaaaaa', 'b.ts', 'two');
    lspClose('r_aaaaaaaaaa', 'b.ts');
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual(['lsp.open one', 'lsp.close']);
  });
});

/**
 * Work that must reach Enigma in the order of the page (src/engine/turns.ts), and the keys and the
 * size of a terminal (src/terminal/send.ts). Enigma runs the calls of a page side by side, so here
 * the engine is slowest with the first call: without the order, the later calls would overtake it.
 */
import { describe, expect, it, vi } from 'vitest';
import { Turns } from '../src/engine/turns.ts';

const arrived: string[] = [];

vi.mock('@engine', async () => ({
  Turns: (await import('../src/engine/turns.ts')).Turns,
  kernel: {
    call: async (name: string, args: { id: string; data?: string; cols?: number }) => {
      // The first call of a terminal is the slowest, as with a busy engine.
      const wait = args.data === 'a' ? 30 : 1;
      await new Promise((r) => setTimeout(r, wait));
      if (args.data === 'boom') throw new Error('The terminal has stopped.');
      arrived.push(`${args.id} ${name} ${args.data ?? args.cols}`);
      return {};
    },
  },
}));

const { termCall } = await import('../src/terminal/send.ts');

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('turns', () => {
  it('runs the work of a key in the order it came, and the work of other keys side by side', async () => {
    const turns = new Turns();
    const log: string[] = [];
    const a1 = turns.run('a', async () => {
      await later(30);
      log.push('a1');
      return 1;
    });
    const a2 = turns.run('a', async () => {
      log.push('a2');
      return 2;
    });
    const b1 = turns.run('b', async () => {
      log.push('b1');
    });
    expect(await Promise.all([a1, a2, b1])).toEqual([1, 2, undefined]);
    expect(log).toEqual(['b1', 'a1', 'a2']);
  });

  it('starts at once when nothing of the key is on its way', () => {
    const turns = new Turns();
    let started = false;
    void turns.run('a', async () => {
      started = true;
    });
    expect(started).toBe(true);
  });

  it('goes on after a failure, and gives the failure to its caller', async () => {
    const turns = new Turns();
    const failed = turns.run('a', async () => {
      throw new Error('no');
    });
    const next = turns.run('a', async () => 'yes');
    await expect(failed).rejects.toThrow('no');
    expect(await next).toBe('yes');
  });

  it('tells when the work of a key so far has ended', async () => {
    const turns = new Turns();
    let done = false;
    void turns.run('a', async () => {
      await later(20);
      done = true;
    });
    await turns.settled('a');
    expect(done).toBe(true);
    await turns.settled('none');
  });
});

describe('the keys and the size of a terminal', () => {
  it('reach the engine in the order they were typed, though the engine is slow with the first', async () => {
    arrived.length = 0;
    const sent = [
      termCall('term.input', 'r_aaaaaaaaaa', 't1', { data: 'a' }),
      termCall('term.input', 'r_aaaaaaaaaa', 't1', { data: 'b' }),
      termCall('term.resize', 'r_aaaaaaaaaa', 't1', { cols: 80, rows: 24 }),
      termCall('term.input', 'r_aaaaaaaaaa', 't1', { data: 'boom' }).catch(() => {}),
      termCall('term.input', 'r_aaaaaaaaaa', 't1', { data: 'c' }),
      // Another terminal does not wait for this one.
      termCall('term.input', 'r_aaaaaaaaaa', 't2', { data: 'x' }),
    ];
    await Promise.all(sent);
    expect(arrived).toEqual([
      't2 term.input x',
      't1 term.input a',
      't1 term.input b',
      't1 term.resize 80',
      't1 term.input c',
    ]);
  });
});

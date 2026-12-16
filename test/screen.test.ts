/**
 * What the page shows for the state of the link (src/screen.ts): no lock
 * state; the IDEs stay usable while the link is offline or comes back; the
 * full-screen state shows only before the first connection, and with no engine.
 */
import { describe, expect, it } from 'vitest';
import type { KernelState } from '../src/engine/index.ts';
import { screenOf } from '../src/screen.ts';

const ides = { ides: true, waiting: null };

describe('the screen of the page', () => {
  it('waits on the logo before the first connection', () => {
    expect(screenOf('connecting', false, false)).toEqual({
      ides: false,
      waiting: 'connecting',
      note: false,
    });
    expect(screenOf('offline', false, false)).toEqual({
      ides: false,
      waiting: 'offline',
      note: false,
    });
  });

  it('opens its place after the first "online" before it shows the IDEs', () => {
    expect(screenOf('online', false, false)).toEqual({
      ides: false,
      waiting: 'loading',
      note: false,
    });
    expect(screenOf('online', true, false)).toEqual({ ...ides, note: false });
  });

  it('keeps the IDEs, with a quiet note, while the link is offline or connecting again', () => {
    for (const state of ['offline', 'connecting'] as KernelState[])
      expect(screenOf(state, true, true)).toEqual({ ...ides, note: true });
  });

  it('takes the note away when the engine answers again', () => {
    expect(screenOf('online', true, true)).toEqual({ ...ides, note: false });
  });

  it('says "Open Moss from its app" when the page has no engine', () => {
    expect(screenOf('closed', false, false)).toEqual({
      ides: false,
      waiting: 'closed',
      note: false,
    });
    expect(screenOf('closed', true, true)).toEqual({ ides: false, waiting: 'closed', note: false });
  });
});

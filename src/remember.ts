/**
 * Tell Enigma where Moss is: the project and the room in front. A change
 * waits a moment (the user may go through several rooms), and the same place
 * is not sent twice.
 */
import { kernel } from '@engine';
import { useMoss } from './moss/moss.ts';
import { useCode } from './moss/store.ts';

const WAIT_MS = 400;

export function placeNow(): { repoId: string; room: string } | null {
  const repoId = useCode.getState().repoId;
  if (!repoId) return null;
  return { repoId, room: useMoss.getState().room };
}

export function startRemember(): () => void {
  let timer = 0;
  let sent = '';
  const send = () => {
    const place = placeNow();
    if (!place || kernel.state !== 'online') return;
    const key = `${place.repoId}|${place.room}`;
    if (key === sent) return;
    sent = key;
    void kernel.call('app.remember', place).catch(() => {
      // The next change tries again.
      sent = '';
    });
  };
  const soon = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(send, WAIT_MS);
  };
  const stops = [
    useCode.subscribe((s, before) => {
      if (s.repoId !== before.repoId) soon();
    }),
    useMoss.subscribe((s, before) => {
      if (s.room !== before.room) soon();
    }),
    // The first "online" of a reconnect, when the place was not sent yet.
    kernel.onState((s) => {
      if (s === 'online') soon();
    }),
  ];
  // The page goes (a reload, a quit) before the wait ends: the place goes to Enigma now.
  window.addEventListener('pagehide', send);
  return () => {
    window.clearTimeout(timer);
    window.removeEventListener('pagehide', send);
    for (const stop of stops) stop();
  };
}

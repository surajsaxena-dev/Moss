/**
 * The page of Moss.
 *
 * - Online, Moss shows its IDEs (moss/Moss.tsx) with the params of the start
 *   (launch.ts: where Moss was).
 * - Before the first connection, the window shows a calm state: the logo of
 *   Moss and a few words. So it does when this page has no engine at all (it
 *   is not in Moss.app, and it has no dev server token).
 * - After the first connection, a drop of the link does not take the IDEs
 *   away: they stay mounted and you can read. A small quiet note says that
 *   Moss reconnects, and it goes away when the engine answers again. The
 *   bottom bar then says "Reconnected" for two seconds.
 * - The notes of Moss (toasts) show inside its window.
 */
import { type KernelState, kernel } from '@engine';
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { useLaunch } from './launch.ts';
import { noteReconnects } from './moss/bar/note.ts';
import { useParams } from './nav.ts';
import { screenOf, type Waiting } from './screen.ts';
import { useSuggestions } from './suggest.ts';
import { AppLogo } from './ui/AppLogo.tsx';
import { Boundary } from './ui/Boundary.tsx';
import { Orb } from './ui/fx/index.ts';
import { Toasts } from './ui/Toasts.tsx';

const MossApp = lazy(() => import('./moss/Moss.tsx').then((m) => ({ default: m.MossApp })));

const WORDS: Record<Waiting, { title: string; text: string }> = {
  connecting: { title: 'Opening Moss', text: 'Moss connects to its engine.' },
  loading: { title: 'Opening Moss', text: 'Moss opens.' },
  offline: { title: 'The engine does not answer', text: 'Moss tries again.' },
  closed: {
    title: 'Open Moss from its app',
    text: 'This page has no engine. Open the Moss app, and open Moss there.',
  },
};

function useKernelState(): KernelState {
  return useSyncExternalStore(
    (fn) => kernel.onState(fn),
    () => kernel.state,
  );
}

function StateScreen({ state }: { state: Waiting }) {
  const words = WORDS[state];
  return (
    <div
      className="moss-state"
      role="status"
      aria-live="polite"
      data-testid={`moss-state-${state}`}
      data-window-drag
    >
      {/* An orb is the loader while Moss connects or opens; the mark (the icon of Moss) rests on a problem. */}
      <AppLogo app="moss" size={72} live={state === 'connecting' || state === 'loading'} />
      <p className="moss-state-title">{words.title}</p>
      <p className="moss-state-text">{words.text}</p>
    </div>
  );
}

/** The quiet note while the link is back to being made: the IDEs stay usable for reading. */
function QuietNote() {
  return (
    <p className="moss-quiet-note" role="status" aria-live="polite" data-testid="moss-offline">
      <Orb activity="opening" size={20} />
      Moss reconnects to its engine. You can read meanwhile.
    </p>
  );
}

function Ides({ online }: { online: boolean }) {
  const params = useParams((s) => s.params);
  useSuggestions(online);
  return (
    <Boundary>
      <Suspense fallback={<StateScreen state="loading" />}>
        <MossApp params={params} />
      </Suspense>
    </Boundary>
  );
}

// The link came back after a drop: the bottom bar says so for two seconds.
noteReconnects((fn) => kernel.onState(fn), kernel.state);

export function App() {
  const state = useKernelState();
  const launched = useLaunch((s) => s.ready);
  const online = state === 'online';
  // True after Moss was online on this page, and opened its place.
  const [went, setWent] = useState(false);
  useEffect(() => {
    if (online && launched) setWent(true);
  }, [online, launched]);

  const { ides, waiting, note } = screenOf(state, launched, went);
  return (
    <>
      {ides ? <Ides online={online} /> : null}
      {waiting ? <StateScreen state={waiting} /> : null}
      {note ? <QuietNote /> : null}
      <Toasts />
    </>
  );
}

/**
 * The page of Moss in a window of Rumi.
 *
 * - Online, Moss shows its IDEs (moss/Moss.tsx) with the params of the window.
 * - Before that, and while Rumi is locked or closed, the window shows a calm
 *   state: the logo of Moss and a few words. A lock or a close takes the IDEs
 *   out of the page. After a lock, Moss starts the page again, so no file
 *   text, output or value stays in its memory. (The desktop removes the
 *   window at a lock too. This is for a lock that Moss sees first.)
 * - When the link to Rumi drops for a moment, the IDEs stay under the calm
 *   state, and they go on when the link comes back.
 * - The notes of Moss (toasts) show inside its window.
 */
import { type KernelState, kernel } from '@rumi/app-sdk';
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { useParams } from './nav.ts';
import { useSuggestions } from './suggest.ts';
import { AppLogo } from './ui/AppLogo.tsx';
import { Boundary } from './ui/Boundary.tsx';
import { Toasts } from './ui/Toasts.tsx';

const MossApp = lazy(() => import('./moss/Moss.tsx').then((m) => ({ default: m.MossApp })));

type Waiting = Exclude<KernelState, 'online'> | 'outside' | 'loading';

const WORDS: Record<Waiting, { title: string; text: string }> = {
  connecting: { title: 'Moss', text: 'Moss connects to its kernel.' },
  loading: { title: 'Moss', text: 'Moss opens.' },
  offline: { title: 'The kernel does not answer', text: 'Moss tries again.' },
  locked: { title: 'Moss is locked', text: 'Unlock Moss to go on.' },
  closed: { title: 'Moss stopped', text: 'The kernel closed or changed Moss. Open Moss again.' },
  outside: {
    title: 'Moss opens in its own window',
    text: 'Open the Moss app, then open Moss there.',
  },
};

/** True after Moss was online on this page: then it has data of the repos in its memory. */
let hadData = false;

kernel.onState((s) => {
  if (s === 'online') hadData = true;
  else if (s === 'locked' && hadData) window.location.reload();
});

function useKernelState(): KernelState {
  return useSyncExternalStore(
    (fn) => kernel.onState(fn),
    () => kernel.state,
  );
}

/** A page outside a frame gets no ticket: it is not in a window of Rumi. */
const inFrame = typeof window !== 'undefined' && window.parent !== window;

function StateScreen({ state, over = false }: { state: Waiting; over?: boolean }) {
  const words = WORDS[state];
  return (
    <div
      className={`moss-state ${over ? 'is-over' : ''}`}
      role="status"
      aria-live="polite"
      data-testid={`moss-state-${state}`}
      data-window-drag
    >
      {/* The mark is the loader while Moss connects or opens; it rests on a problem. */}
      <AppLogo app="moss" size={72} live={state === 'connecting' || state === 'loading'} />
      <p className="moss-state-title">{words.title}</p>
      <p className="moss-state-text">{words.text}</p>
    </div>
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

export function App() {
  const state = useKernelState();
  // True after Moss was online on this page, until a lock or a close.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (state === 'online') setShown(true);
    else if (state === 'locked' || state === 'closed') setShown(false);
  }, [state]);

  const online = state === 'online';
  const keep = online || (shown && (state === 'connecting' || state === 'offline'));
  const waiting: Waiting | null = online
    ? null
    : state === 'connecting' && !inFrame
      ? 'outside'
      : state;
  return (
    <>
      {keep ? <Ides online={online} /> : null}
      {waiting ? <StateScreen state={waiting} over={keep} /> : null}
      <Toasts />
    </>
  );
}

/**
 * The card of a sign-in, or of the install of a program, inside Moss.
 *
 * It shows the terminal of the task, so you can paste the code from the browser, and the state of
 * the task: "Waiting for your browser", then "Signed in" (the card closes by itself) or "Did not
 * finish". One task is one card and one terminal: Sign in again brings this card back.
 *
 * The same terminal is never drawn twice: when two places show the card (the panel and Settings),
 * the one that opened last holds the terminal.
 */
import { openUrl } from '@engine';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { type XtermHandle, XtermView, xtermTheme } from '../../terminal/XtermView.tsx';
import { Orb } from '../../ui/fx/index.ts';
import { signedInWith } from './account.ts';
import { PROGRAM, PROVIDER_NAME } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { type Signin, signinWords } from './signin.ts';
import { closeTask, startTask, useAi } from './store.ts';

/** Which card holds the terminal of a task. */
const useHolder = create<{ holder: Record<string, string> }>(() => ({ holder: {} }));

/** The terminal of the card is always dark, in Dark and in Pastel, as on the board. */
function colorsFor(dark: boolean) {
  const bg = dark ? '#0B0A10' : '#14111C';
  return { ...xtermTheme('midnight'), background: bg, cursorAccent: bg };
}

function Done({ task }: { task: Signin }) {
  const info = useAi((s) => s.providers?.find((p) => p.id === task.provider));
  const profile = info?.profiles.find((p) => p.id === task.profileId) ?? info?.profiles[0];
  const who =
    task.kind === 'install'
      ? PROGRAM[task.provider]
      : profile?.auth.signedIn
        ? signedInWith(task.provider, profile.auth).replace(/ account$/, '')
        : PROVIDER_NAME[task.provider];
  return (
    <div className="ai-signed" role="status" data-testid="ai-signed">
      <Icon name="check" />
      {task.kind === 'install' ? 'Installed' : 'Signed in'} · {who}. The card closes on its own.
    </div>
  );
}

export function SigninCard({ taskKey }: { taskKey: string }) {
  const task = useAi((s) => s.signins[taskKey]);
  const holder = useHolder((s) => s.holder[taskKey]);
  const me = useId();
  const term = useRef<XtermHandle | null>(null);
  const box = useRef<HTMLElement | null>(null);
  const [dark, setDark] = useState(true);
  const colors = useMemo(() => colorsFor(dark), [dark]);
  const live = task !== undefined;
  const terminalId = task?.terminalId ?? null;
  const showing = task?.phase === 'waiting' || task?.phase === 'failed';

  useEffect(() => {
    if (!live) return;
    useHolder.setState((s) => ({ holder: { ...s.holder, [taskKey]: me } }));
    setDark(box.current?.closest('.is-dark') != null);
    return () => {
      useHolder.setState((s) => {
        if (s.holder[taskKey] !== me) return s;
        const holder = { ...s.holder };
        delete holder[taskKey];
        return { holder };
      });
    };
  }, [taskKey, me, live]);

  // The code goes into the terminal: it has the focus when the card opens.
  useEffect(() => {
    if (task?.phase === 'waiting' && holder === me) term.current?.focus();
  }, [task?.phase, holder, me]);

  if (!task) return null;
  const name = PROVIDER_NAME[task.provider];
  const words = signinWords(task, name, PROGRAM[task.provider]);
  return (
    <section
      ref={box}
      className="ai-tcard"
      aria-label={words.title}
      data-testid="ai-signin"
      data-phase={task.phase}
      data-kind={task.kind}
      data-hue={task.provider}
    >
      <header>
        <span>{words.title}</span>
        <span className={`ai-tstate is-${words.tone}`} role="status">
          {words.tone === 'wait' ? <Orb activity="signin" size={20} /> : <i aria-hidden />}
          {words.chip}
        </span>
      </header>
      {task.phase === 'signed' ? (
        <Done task={task} />
      ) : (
        <>
          {task.phase === 'starting' || !terminalId ? (
            <div className="ai-term is-starting" aria-hidden />
          ) : (
            <div className="ai-term" role="log" aria-label="The sign-in terminal">
              {showing && holder === me ? (
                <XtermView ref={term} repoId={task.repoId} id={terminalId} colors={colors} />
              ) : (
                <p className="ai-term-note">This terminal is open in another place.</p>
              )}
            </div>
          )}
          {task.phase === 'failed' && task.message ? (
            <p className="ai-note is-warn" role="alert">
              {task.message}
            </p>
          ) : null}
          <div className="ai-tacts">
            {task.phase === 'failed' ? (
              <Glint
                tone="p"
                size="sm"
                onClick={() =>
                  void startTask(task.kind, task.provider, task.profileId, task.repoId)
                }
              >
                Try again
              </Glint>
            ) : task.kind === 'login' ? (
              <Glint
                size="sm"
                disabled={!task.link}
                title={task.link ? undefined : 'The program has not shown a link yet'}
                onClick={() => task.link && openUrl(task.link)}
              >
                Open the link again
              </Glint>
            ) : null}
            <Glint size="sm" onClick={() => void closeTask(taskKey)} data-testid="ai-signin-close">
              Close
            </Glint>
          </div>
        </>
      )}
    </section>
  );
}

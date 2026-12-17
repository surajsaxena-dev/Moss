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
import { useShallow } from 'zustand/react/shallow';
import { type XtermHandle, XtermView, xtermTheme } from '../../terminal/XtermView.tsx';
import { Orb } from '../../ui/fx/index.ts';
import { signedInWith } from './account.ts';
import { nameOf, PROGRAM, PROVIDER_NAME, programTitle } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { type Signin, signinKey, signinWords } from './signin.ts';
import {
  accountFor,
  closeTask,
  dropHeld,
  frontKey,
  goOnWith,
  loadProviders,
  readyOthers,
  setView,
  startTask,
  threadOf,
  useAi,
} from './store.ts';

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

/**
 * In the chat of an assistant that cannot answer yet: sign in, or get its program. The question
 * that you asked waits here, and goes when the account is there. An assistant that is ready can
 * take it instead.
 */
export function SignInFirst({ repoId }: { repoId: string }) {
  const provider = useAi((s) => s.provider);
  const state = useAi((s) => accountFor(s, repoId, provider));
  const held = useAi((s) => s.held[frontKey(s, repoId, provider)]);
  const others = useAi(useShallow((s) => readyOthers(s, repoId, provider)));
  const profileId = useAi(
    (s) => threadOf(s, repoId, provider)?.session.profileId ?? s.profileOf[provider] ?? 'default',
  );
  const name = useAi((s) => nameOf(s.providers, provider, profileId));
  if (state !== 'signed-out' && state !== 'missing') return null;
  const missing = state === 'missing';
  if (provider === 'own')
    return (
      <OwnNotReady
        repoId={repoId}
        name={name}
        missing={missing}
        held={held?.text ?? null}
        others={others}
      />
    );
  return (
    <>
      <div className="ai-notice" role="status" data-testid="ai-signin-first" data-state={state}>
        <span className="ai-ni is-i">
          <Icon name={missing ? 'get' : 'key'} />
        </span>
        <div>
          <strong>
            {missing ? `${programTitle(provider)} is not on this Mac` : `Sign in to ${name}`}
          </strong>
          <p>
            {missing
              ? `Moss runs your own ${PROGRAM[provider]}. Its official install opens in a card here.`
              : 'You are not signed in. Moss uses your own account, and the sign-in opens in a card here.'}
          </p>
          {held ? (
            <div className="ai-queued" data-testid="ai-held">
              <b>Waits</b>
              <span>{held.text}</span>
              <button type="button" aria-label="Drop the question" onClick={() => dropHeld(repoId)}>
                <Icon name="close" size={12} />
              </button>
            </div>
          ) : null}
          <div className="ai-acts">
            <Glint
              tone="p"
              size="sm"
              data-testid="ai-signin-go"
              onClick={() =>
                void startTask(missing ? 'install' : 'login', provider, profileId, repoId)
              }
            >
              {missing ? `Get ${PROGRAM[provider]}` : 'Sign in'}
            </Glint>
            {missing || provider === 'antigravity' ? null : (
              <Glint size="sm" onClick={() => setView('accounts')}>
                Use an API key
              </Glint>
            )}
            <Glint size="sm" onClick={() => void loadProviders(true, true)}>
              Look again
            </Glint>
            {others.map((p) => (
              <Glint key={p} size="sm" onClick={() => goOnWith(p, repoId)}>
                {held ? `Ask ${PROVIDER_NAME[p]} instead` : `Use ${PROVIDER_NAME[p]}`}
              </Glint>
            ))}
          </div>
        </div>
      </div>
      <SigninCard taskKey={signinKey(missing ? 'install' : 'login', provider, profileId)} />
    </>
  );
}

/**
 * An assistant of your own that cannot answer yet: its program is not found, or its address wants
 * a key. Both are fixed in its form; the question waits here meanwhile.
 */
function OwnNotReady({
  repoId,
  name,
  missing,
  held,
  others,
}: {
  repoId: string;
  name: string;
  missing: boolean;
  held: string | null;
  others: ReturnType<typeof readyOthers>;
}) {
  return (
    <div
      className="ai-notice"
      role="status"
      data-testid="ai-signin-first"
      data-state={missing ? 'missing' : 'signed-out'}
    >
      <span className="ai-ni is-i">
        <Icon name={missing ? 'prompt' : 'key'} />
      </span>
      <div>
        <strong>
          {missing ? `Moss does not find the program of ${name}` : `${name} needs a key`}
        </strong>
        <p>
          {missing
            ? 'Install it, or change its path in its form. Then look again.'
            : 'Its address is not on this Mac, so it takes a key. Moss keeps the key in the vault.'}
        </p>
        {held ? (
          <div className="ai-queued" data-testid="ai-held">
            <b>Waits</b>
            <span>{held}</span>
            <button type="button" aria-label="Drop the question" onClick={() => dropHeld(repoId)}>
              <Icon name="close" size={12} />
            </button>
          </div>
        ) : null}
        <div className="ai-acts">
          <Glint tone="p" size="sm" data-testid="ai-own-fix" onClick={() => setView('accounts')}>
            {missing ? 'Change it' : 'Add its key'}
          </Glint>
          <Glint size="sm" onClick={() => void loadProviders(false, true)}>
            Look again
          </Glint>
          {others.map((p) => (
            <Glint key={p} size="sm" onClick={() => goOnWith(p, repoId)}>
              {held ? `Ask ${PROVIDER_NAME[p]} instead` : `Use ${PROVIDER_NAME[p]}`}
            </Glint>
          ))}
        </div>
      </div>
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

/**
 * The plan of a set run, as a calm card on the part of Moss where you asked
 * for it (the request page, the sheet or the room). Nothing is sent until
 * you say yes.
 *
 * - Each request in order on a dashed thread (nothing went out yet): its
 *   numbered pick, its title, its method and its host (the origin after the
 *   values of the place). The card has the sky hue of Pulse in each room.
 * - Each secret that a request names hangs from its host on a short thread,
 *   as a masked chip, with where it goes (a header, the query, the body).
 * - "Send N requests" (↩) and Cancel (Esc). The card rises in once when it
 *   comes (a fade with "reduce motion").
 */

import { type CSSProperties, useEffect, useLayoutEffect, useRef } from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { useMoss } from '../moss.ts';
import { hueVars } from '../thread/parts.tsx';
import { baseOf } from './format.ts';
import { RISE, reducedMotion, Timeline } from './motion.ts';
import { Cap, Kbd, Method, PIcon, SecretChip } from './parts.tsx';
import {
  cancelPlan,
  confirmPlan,
  type PlanItem,
  type PlanWhere,
  placesText,
  type SetPlan,
  usePlan,
} from './plan.ts';
import { setTitle } from './sets.ts';

/** The element that has the focus, also inside a shadow root (the editor of a request). */
function deepActive(): HTMLElement | null {
  let a: Element | null = document.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return a instanceof HTMLElement ? a : null;
}

/** Where the focus goes back when the plan goes. */
let returnTo: HTMLElement | null = null;

/** The plan of a set: the requests that it sends, their hosts and their secrets. */
export function PlanCard({ plan, where }: { plan: SetPlan; where: PlanWhere }) {
  const box = useRef<HTMLElement | null>(null);
  const send = useRef<HTMLButtonElement | null>(null);
  const busy = usePlan((s) => s.busy);
  const mode = useMoss((s) => s.desktop);

  // The card counts as shown while it is on the screen. When it goes (another room, the sheet
  // closes), the plan goes too: ↩ never sends a plan that you do not see.
  useEffect(() => {
    usePlan.setState((s) => ({ shown: s.shown + 1 }));
    const now = deepActive();
    // A new plan after a change keeps the place of the focus of the first one.
    const before = now?.closest('.pl-plan') ? returnTo : now;
    returnTo = before;
    send.current?.focus({ preventScroll: true });
    return () => {
      usePlan.setState((s) => ({ shown: Math.max(0, s.shown - 1) }));
      window.setTimeout(() => {
        const s = usePlan.getState();
        if (s.shown === 0 && s.plan?.n === plan.n) cancelPlan();
      }, 0);
      // The focus goes back where it was (the editor of the request).
      const now = deepActive();
      if (before?.isConnected && (!now || now === document.body || box.current?.contains(now)))
        before.focus({ preventScroll: true });
    };
  }, [plan.n]);

  // A new plan rises in once; its picks follow, 40 ms apart.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays for a new plan only
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const t = new Timeline();
    if (reducedMotion()) t.at(el, [{ opacity: 0 }, { opacity: 1 }], 0, 160, 'ease');
    else {
      t.at(el, RISE, 0, 240);
      for (const [i, row] of [...el.querySelectorAll('.pl-plan-item')].entries())
        t.at(row, RISE, 60 + i * 40, 220);
    }
    return () => t.finish();
  }, [plan.n]);

  const n = plan.ready;
  const name = setTitle(baseOf(plan.dir) || 'requests');
  return (
    <section
      ref={box}
      className={`pl-plan pl-scope is-${where}`}
      style={hueVars('pulse', mode)}
      role="dialog"
      aria-label={plan.single ? 'Before this request goes' : `Before the set ${name} runs`}
      data-testid="pulse-plan"
    >
      <header className="pl-plan-head">
        <Cap>
          <b>{plan.single ? 'Before this request goes' : 'Before the set runs'}</b> ·{' '}
          {plan.single ? (plan.items[0]?.title ?? name) : name} · {plan.place ?? 'no place'}
          {plan.single
            ? ''
            : ` · ${plan.items.length} ${plan.items.length === 1 ? 'request' : 'requests'}`}
        </Cap>
        {plan.live ? (
          <span className="pl-plan-live" title="The place says live = true">
            live
          </span>
        ) : null}
        <span className="pl-plan-note">
          {plan.changed
            ? 'The requests changed. This is the new plan.'
            : plan.single && plan.live
              ? `This request is not a GET, and ${plan.place} is live. Pulse asks, even for one request.`
              : 'Nothing goes out until you say so.'}
        </span>
      </header>
      <ol className="pl-plan-list">
        {plan.items.map((it, i) => (
          <PlanRow key={it.path} item={it} n={i + 1} />
        ))}
      </ol>
      <footer className="pl-plan-foot">
        <span className="pl-plan-rule">
          {plan.single
            ? 'It goes to this host only. A script can sign it, but no secret goes to another host.'
            : 'The set stops at the first “no” in a dialog, and when a request with a secret fails.'}
        </span>
        <span className="pl-plan-acts">
          <button
            type="button"
            className="pl-btn is-plain"
            onClick={cancelPlan}
            data-testid="pulse-plan-cancel"
          >
            Cancel
            <Kbd>esc</Kbd>
          </button>
          <button
            ref={send}
            type="button"
            className={`pl-btn is-lit is-default ${plan.live ? 'is-live' : ''}`}
            onClick={() => void confirmPlan()}
            disabled={n === 0 || busy}
            data-testid="pulse-plan-send"
          >
            {busy ? <Orb activity="running" size={20} /> : null}
            {n === 0
              ? 'Nothing can go'
              : plan.live && plan.single
                ? 'Send to live'
                : `Send ${n} ${n === 1 ? 'request' : 'requests'}${plan.live ? ' to live' : ''}`}
            <Kbd>↩</Kbd>
          </button>
        </span>
      </footer>
    </section>
  );
}

/** One request of the plan: its pick, title, method and host; its secrets hang from the host. */
function PlanRow({ item, n }: { item: PlanItem; n: number }) {
  return (
    <li
      className={`pl-plan-item ${item.problem ? 'is-problem' : ''}`}
      // The thread of a secret hangs from the first letter of the host, after "https://".
      style={{ '--pl-plan-at': `${(item.scheme ?? 'https:').length + 2}ch` } as CSSProperties}
      data-path={item.path}
      data-testid={`pulse-plan-${baseOf(item.path)}`}
    >
      <span className="pl-plan-k">
        <span className={`pl-pick ${item.problem ? 'is-ring is-off' : 'is-ring'}`}>{n}</span>
      </span>
      <span className="pl-plan-title">{item.title}</span>
      <Method method={item.method} />
      {item.problem ? (
        <span className="pl-plan-problem">{item.problem}</span>
      ) : (
        <span className="pl-plan-to" title={item.origin ?? undefined}>
          <span className="pl-plan-scheme">{`${item.scheme}//`}</span>
          <b className="pl-plan-host">{item.host}</b>
          <span className="pl-plan-rest">{item.rest}</span>
        </span>
      )}
      {item.ask ? (
        <span className="pl-plan-ask" title="Moss asks you in a dialog before this request goes">
          <PIcon name="clock" size={11} />
          Moss asks first
        </span>
      ) : (
        <span className="pl-plan-ask" />
      )}
      {item.problem
        ? null
        : item.secrets.map((s) => (
            <span key={s.name} className="pl-plan-sec" data-secret={s.name}>
              <SecretChip name={s.name} dots={false} />
              <span className="pl-plan-where">{placesText(s.places)}</span>
            </span>
          ))}
    </li>
  );
}

/** The plan of a part of Moss, when it shows there: the page of its request, the sheet or the room. */
export function usePlanFor(
  where: PlanWhere,
  repoId: string,
  match: { path?: string; dir?: string },
): SetPlan | null {
  return usePlan((s) => {
    const p = s.plan;
    if (!p || p.where !== where || p.repoId !== repoId) return null;
    if (match.path !== undefined && p.path !== match.path) return null;
    if (match.dir !== undefined && p.dir !== match.dir) return null;
    return p;
  });
}

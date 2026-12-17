/**
 * The thread of the launch path: six numbered steps joined by a line. Each
 * step shows its state (passed, failed, needs you, waiting, running) and a
 * short status. A solid line joins a step that passes to the next one; a
 * dashed line joins the rest.
 */
import { type KeyboardEvent, useRef } from 'react';
import { Beam } from '../../ui/fx/index.ts';
import type { Link, StepState, StepView } from './model.ts';

const STATE_WORDS: Record<StepState, string> = {
  pass: 'passed',
  fail: 'failed',
  needs: 'needs you',
  wait: 'waiting',
  running: 'running',
};

export function stateWords(state: StepState): string {
  return STATE_WORDS[state];
}

export function StepThread({
  views,
  links,
  sel,
  onPick,
}: {
  views: readonly StepView[];
  links: readonly Link[];
  sel: number;
  onPick: (n: number) => void;
}) {
  const box = useRef<HTMLOListElement | null>(null);

  // The arrow keys move between the steps, as in a row of tabs.
  const onKey = (e: KeyboardEvent<HTMLOListElement>) => {
    const to =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? Math.min(views.length, sel + 1)
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? Math.max(1, sel - 1)
          : e.key === 'Home'
            ? 1
            : e.key === 'End'
              ? views.length
              : null;
    if (to === null) return;
    e.preventDefault();
    onPick(to);
    window.setTimeout(
      () => box.current?.querySelector<HTMLElement>(`[data-step="${to}"]`)?.focus(),
      0,
    );
  };

  return (
    <nav className="lp-thread" aria-label="The steps" data-testid="launch-thread">
      <ol ref={box} className="lp-thread-list" onKeyDown={onKey}>
        {views.map((v, i) => {
          const link = links[i];
          return (
            <li key={v.step.id} className="lp-node" data-state={v.state}>
              <div className="lp-node-rail">
                <span
                  className={`lp-line is-${link?.left ?? 'none'}`}
                  aria-hidden
                  data-side="left"
                />
                <button
                  type="button"
                  className={`lp-dot is-${v.state} ${sel === v.n ? 'is-sel' : ''}`}
                  aria-label={`Step ${v.n}, ${v.step.name}: ${v.status}`}
                  aria-current={sel === v.n ? 'step' : undefined}
                  tabIndex={sel === v.n ? 0 : -1}
                  data-step={v.n}
                  data-testid={`launch-step-${v.n}`}
                  onClick={() => onPick(v.n)}
                >
                  <span className="lp-dot-in">{v.n}</span>
                  <Beam active={v.state === 'running'} hue="gusto" size="sm" radius={33} />
                </button>
                <span
                  className={`lp-line is-${link?.right ?? 'none'}`}
                  aria-hidden
                  data-side="right"
                />
              </div>
              <span className={`lp-node-name ${sel === v.n ? 'is-sel' : ''}`}>{v.step.name}</span>
              <span
                className={`lp-node-status is-${v.state}`}
                data-testid={`launch-status-${v.n}`}
                data-state={v.state}
              >
                <i aria-hidden />
                {v.status}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

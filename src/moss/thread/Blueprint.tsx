/**
 * Blueprint in Threadwork: the members of the class (or of the module) at
 * the caret, each with a bar of its uses.
 *
 * - Gusto: a card of the class with its kind and the number of its members;
 *   each method also shows the dots of its tests (green passed, red failed,
 *   a ring when it did not run). The member in front has the pastel fill of
 *   the hue; a thread links it to its lens in the code.
 * - Soul: a short list under Reach: the mark, the name, the bar and the
 *   number of uses.
 * - A click on a member goes to it in the code.
 *
 * The model is the model of Blueprint (Blueprint.tsx): the symbols and the
 * uses come from the language server of this computer.
 */

import type { ReactNode } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { ModeView, type useBlueprintModel } from '../Blueprint.tsx';
import { useBlueprintMode } from '../blueprint/mode.ts';
import { openFile } from '../docs.ts';
import type { Member, TestMark } from '../gustomodel.ts';
import { methodTests, senseUses } from '../reach.ts';
import { barWeights, memberMark } from './codemodel.ts';
import { InfoButton } from './Info.tsx';
import { Calm, WeightBar } from './Reach.tsx';

type Model = ReturnType<typeof useBlueprintModel>;
type Shown = Exclude<Model['shown'], string | null>;

const MAX_DOTS = 12;

/** The letter of a kind of type: C for a class, I for an interface, M for a module… */
function kindLetter(words: string): string {
  const last = words.split(' ').pop() ?? 'class';
  return (last[0] ?? 'C').toUpperCase();
}

/** The note of a model with nothing to show, or null. */
function emptyOf(model: Model): string | null {
  const { shown } = model;
  if (shown === 'failed')
    return 'The language server did not give the symbols of this file. Blueprint asks again after the next change.';
  if (shown === 'none') return 'This file has no class and no function.';
  if (shown === 'wait' || shown === null) return 'Reading the symbols of the file…';
  return null;
}

/** The dots of the tests of a method: one for each test, in the color of its last run. */
function TestDots({ marks }: { marks: TestMark[] }) {
  if (marks.length === 0) return null;
  const failed = marks.filter((m) => m === 'failed').length;
  const passed = marks.filter((m) => m === 'passed').length;
  const label = `${marks.length} ${marks.length === 1 ? 'test' : 'tests'}: ${passed} passed${failed ? `, ${failed} failed` : ''}`;
  return (
    <span className="tw-test-dots" role="img" aria-label={label} title={label}>
      {marks.slice(0, MAX_DOTS).map((m, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the dots have no other identity
        <i key={i} className={`tw-test-dot is-${m}`} />
      ))}
      {marks.length > MAX_DOTS ? <b className="tw-test-more">+{marks.length - MAX_DOTS}</b> : null}
    </span>
  );
}

/** The uses of each member (null while they load), and their bars. */
function usesOf(v: Shown): { uses: Array<number | null>; bars: Array<number | null> } {
  const uses = v.members.map((m) => senseUses(v.tab.id, m.key).refs?.length ?? null);
  return { uses, bars: barWeights(uses) };
}

/** The key of the member in front: the function of Reach, or the member at the caret. */
function frontOf(v: Shown, focus: string | null): string | null {
  return focus && v.members.some((m) => m.key === focus) ? focus : v.here;
}

function go(repoId: string, v: Shown, m: Member) {
  void openFile(repoId, v.tab.path, m.line + 1, m.character + 1);
}

/** Blueprint of Gusto: a card of the class at the caret. */
export function BlueprintCard({
  repoId,
  model,
  focus,
}: {
  repoId: string;
  model: Model;
  /** The function that Reach shows. */
  focus: string | null;
}) {
  const mode = useBlueprintMode(repoId, model.tab, model.note, model.shown);
  if (mode.kind !== 'lsp')
    return (
      <div className="tw-bp-card" data-testid="blueprint">
        <ModeView repoId={repoId} mode={mode} note={model.note} path={model.tab?.path ?? null} />
      </div>
    );
  if (model.note) return <Calm repoId={repoId} note={model.note} />;
  const empty = emptyOf(model);
  if (empty || !model.shown || typeof model.shown === 'string')
    return (
      <p className="tw-calm-line">
        {model.shown === 'wait' || model.shown === null ? (
          <Wait activity="reading">{empty}</Wait>
        ) : (
          empty
        )}
      </p>
    );
  const v = model.shown;
  const { uses, bars } = usesOf(v);
  const front = frontOf(v, focus);
  const owner = v.type?.name ?? null;
  return (
    <div className="tw-bp-card" data-testid="blueprint">
      <button
        type="button"
        className="tw-bp-class"
        onClick={() =>
          void openFile(repoId, v.tab.path, (v.at?.line ?? 0) + 1, (v.at?.character ?? 0) + 1)
        }
        title={`Go to ${v.name} · ${v.words} · ${v.place}`}
      >
        <b className="tw-bp-kind" aria-hidden>
          {kindLetter(v.words)}
        </b>
        <span className="tw-bp-class-name">{v.name}</span>
        <span className="tw-bp-count">
          {v.members.length} {v.members.length === 1 ? 'member' : 'members'}
        </span>
      </button>
      {v.members.length === 0 ? (
        <p className="tw-calm-line">{v.name} has no members.</p>
      ) : (
        <ul className="tw-bp-members" aria-label={`The members of ${v.name}`}>
          {v.members.map((m, i) => {
            const on = m.key === front;
            const marks =
              m.kind === 'method' || m.kind === 'function'
                ? methodTests(v.tab, owner, m.name).map((t) => t.mark)
                : [];
            const n = uses[i];
            return (
              <li key={m.key}>
                <button
                  type="button"
                  className={`tw-bp-member ${on ? 'is-on' : ''}`}
                  onClick={() => go(repoId, v, m)}
                  title={`${m.full} · line ${m.line + 1}${n !== null && n !== undefined ? ` · ${n} ${n === 1 ? 'use' : 'uses'}` : ''}`}
                  aria-current={on ? 'true' : undefined}
                  data-tw-anchor={on ? 'tw-member' : undefined}
                  data-testid={`blueprint-member-${m.name}`}
                >
                  <span className="tw-bp-mark" aria-hidden>
                    {memberMark(m.kind)}
                  </span>
                  <span className="tw-bp-sig">
                    <span className="tw-bp-line">
                      <span className="tw-bp-name">{m.name}</span>
                      {m.type && m.kind !== 'constructor' ? (
                        <span className="tw-bp-type">{m.type}</span>
                      ) : null}
                    </span>
                    <TestDots marks={marks} />
                  </span>
                  <Bar weight={bars[i] ?? null} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A bar of the uses; a quiet track while the number loads. */
function Bar({ weight }: { weight: number | null }): ReactNode {
  if (weight === null) return <span className="tw-wbar is-wait" aria-hidden />;
  return <WeightBar weight={weight} />;
}

/** Blueprint of Soul: a short list of the members, under Reach. */
export function BlueprintList({
  repoId,
  model,
  focus,
}: {
  repoId: string;
  model: Model;
  focus: string | null;
}) {
  const mode = useBlueprintMode(repoId, model.tab, model.note, model.shown);
  if (mode.kind !== 'lsp')
    return (
      <section className="tw-bp-list" aria-label="Blueprint" data-testid="blueprint">
        <ModeView repoId={repoId} mode={mode} note={model.note} path={model.tab?.path ?? null} />
      </section>
    );
  if (model.note || !model.shown || typeof model.shown === 'string') return null;
  const v = model.shown;
  if (v.members.length === 0) return null;
  const { uses, bars } = usesOf(v);
  const front = frontOf(v, focus);
  return (
    <section className="tw-bp-list" aria-label="Blueprint" data-testid="blueprint">
      <p className="tw-cap tw-cap-row">
        <span>
          <b>Blueprint</b>
          <span className="tw-cap-meta"> · {v.name}</span>
        </span>
        <InfoButton tool="blueprint" />
      </p>
      <ul>
        {v.members.map((m, i) => {
          const n = uses[i];
          return (
            <li key={m.key}>
              <button
                type="button"
                className={`tw-bp-row ${m.key === front ? 'is-on' : ''}`}
                onClick={() => go(repoId, v, m)}
                title={`${m.full} · line ${m.line + 1}`}
                aria-current={m.key === front ? 'true' : undefined}
                data-testid={`blueprint-member-${m.name}`}
              >
                <span className="tw-bp-mark" aria-hidden>
                  {memberMark(m.kind)}
                </span>
                <span className="tw-bp-name">{m.name}</span>
                <Bar weight={bars[i] ?? null} />
                <span className="tw-bp-uses">{n === null || n === undefined ? '…' : n}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

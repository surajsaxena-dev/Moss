/**
 * The small control that switches Gusto between its launch path and its code.
 * It stands in the head of the launch path; in the code view it floats at the
 * foot of the window until the bottom bar carries it.
 */
import { Glyph } from '../../ui/icons.tsx';
import { type GustoView, useGustoView } from './view.ts';

const VIEWS: ReadonlyArray<{ id: GustoView; name: string; hint: string }> = [
  {
    id: 'launch',
    name: 'Launch',
    hint: 'The launch path: read, prepare, build, test, run and ship',
  },
  {
    id: 'code',
    name: 'Code',
    hint: 'The code: Blueprint, Reach, run configurations, test lanes and the debugger',
  },
];

export function ViewSwitch({ floating = false }: { floating?: boolean }) {
  const view = useGustoView((s) => s.view);
  const cloud = useGustoView((s) => s.cloud);
  return (
    <fieldset
      className={`lp-switch ${floating ? 'is-floating' : ''}`}
      aria-label="Gusto view"
      data-testid="launch-view-switch"
    >
      {VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          className={`lp-switch-btn ${view === v.id && !(v.id === 'launch' && cloud) ? 'is-on' : ''}`}
          aria-pressed={view === v.id}
          title={v.hint}
          onClick={() => useGustoView.getState().setView(v.id)}
          data-testid={`launch-view-${v.id}`}
        >
          <Glyph name={v.id === 'launch' ? 'path' : 'code'} size={14} />
          {v.name}
        </button>
      ))}
    </fieldset>
  );
}

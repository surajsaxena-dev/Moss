/**
 * The layouts of Moss Home: their names, one line about each, a small
 * picture for the menu, and their views. The ids and the choice of the
 * person live in moss.ts (HOME_LAYOUT_IDS, homeLayoutOf, setHomeLayout), so
 * any page can show or change the choice. You choose a layout in Home (the
 * status line) or in the palette ("Moss: Home layout: Weave").
 *
 * Each layout gets the same facts (homeView.ts) and arranges them. A new
 * layout is one more id in moss.ts and one more entry here (the type asks
 * for an entry for each id). Its view gives the parts of the body of Home;
 * the class "is-<id>" on the body gives its grid (moss-threadwork-home.css).
 */
import type { ReactNode } from 'react';
import { HOME_LAYOUT_IDS, type HomeLayoutId } from '../moss.ts';
import { MarginHome } from './HomeMargin.tsx';
import { StageHome } from './HomeStage.tsx';
import { WeaveHome } from './HomeWeave.tsx';
import type { HomeViewProps } from './homeView.ts';

export interface HomeLayoutDef {
  id: HomeLayoutId;
  name: string;
  /** What the layout shows, in one line. */
  note: string;
  /** A small picture of the layout, for the menu (decorative, 28 x 18). */
  thumb: ReactNode;
  View: (props: HomeViewProps) => ReactNode;
}

/** A small picture of a layout: the parts in the hue of Home, on a grid of 28 x 18. */
function Thumb({ children }: { children: ReactNode }) {
  return (
    <svg className="tw-layout-thumb" width="28" height="18" viewBox="0 0 28 18" aria-hidden>
      {children}
    </svg>
  );
}

const stageCard = <rect className="is-fill" x="1" y="1" width="9" height="16" rx="2" />;

const DEFS: Readonly<Record<HomeLayoutId, Omit<HomeLayoutDef, 'id'>>> = {
  stage: {
    name: 'Stage',
    note: 'The IDE on a stage; the folders in a list with bars',
    thumb: (
      <Thumb>
        {stageCard}
        <path className="is-line" d="M13 4h5M13 8.5h5M13 13h5" />
        <path
          className="is-bars"
          d="M21 5V3.5M23 5V2.5M25 5V4M21 9.5V8M23 9.5V7.5M25 9.5V6.5M21 14V12M23 14V13M25 14V11.5"
        />
      </Thumb>
    ),
    View: (p) => <StageHome {...p} woven={false} />,
  },
  'stage-woven': {
    name: 'Stage + woven activity',
    note: 'The stage, with the weeks woven on a thread',
    thumb: (
      <Thumb>
        {stageCard}
        <path className="is-line" d="M13 4h5M13 8.5h5M13 13h5" />
        <path className="is-line" d="M20 4h7M20 8.5h7M20 13h7" />
        <path className="is-bars" d="M22 2.5v3M25 7v3M23 11.5v3" />
      </Thumb>
    ),
    View: (p) => <StageHome {...p} woven />,
  },
  weave: {
    name: 'Weave',
    note: 'The IDE as a beam; the folders woven by the weeks',
    thumb: (
      <Thumb>
        <rect className="is-fill" x="1" y="1" width="26" height="5" rx="1.5" />
        <path className="is-line" d="M5 8v9M10 8v9M15 8v9M20 8v9M25 8v9" />
        <path className="is-bars" d="M3.5 10h3M8.5 13h3M13.5 10h3M18.5 15h3M23.5 12h3" />
      </Thumb>
    ),
    View: (p) => <WeaveHome {...p} />,
  },
  margin: {
    name: 'Margin',
    note: 'One quiet column: the answer, the facts, the list',
    thumb: (
      <Thumb>
        <rect className="is-fill" x="6" y="1.5" width="16" height="3.5" rx="1.2" />
        <path className="is-line" d="M6 8.5h16M6 11.5h16M6 14.5h12" />
        <path className="is-bars" d="M3 9v6" />
      </Thumb>
    ),
    View: (p) => <MarginHome {...p} />,
  },
};

/** The layouts in the order of their menu. */
export const HOME_LAYOUTS: readonly HomeLayoutDef[] = HOME_LAYOUT_IDS.map((id) => ({
  id,
  ...DEFS[id],
}));

/** The layout of an id. */
export function homeLayoutDef(id: HomeLayoutId): HomeLayoutDef {
  return HOME_LAYOUTS.find((l) => l.id === id) ?? (HOME_LAYOUTS[0] as HomeLayoutDef);
}

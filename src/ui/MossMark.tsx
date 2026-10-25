/**
 * The mark of Moss: the two leaves of Moss in a glass block. At rest
 * nothing moves. `live` (a loader): the leaves sway in turn, a glint runs
 * along the lower rim and the glow under the block breathes. `open`: the
 * leaves unfurl once from the seed. Pastel or dark follows the finish of
 * Moss (moss-mark.css). Reduce motion keeps the leaves still.
 */
import { useId } from 'react';

export function MossMark({
  size,
  live = false,
  open = false,
  label,
}: {
  size: number;
  live?: boolean;
  open?: boolean;
  /** Give a label when the mark carries meaning alone ("Moss is opening"). */
  label?: string;
}) {
  const id = useId().replace(/:/g, '');
  const small = size < 40;
  return (
    <svg
      className={`moss-mark${live ? ' is-live' : ''}${open ? ' is-open' : ''}`}
      width={size}
      height={size}
      viewBox="0 0 200 200"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-testid={live ? 'moss-mark-live' : undefined}
    >
      <defs>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0" className="mm-g1" />
          <stop offset="1" className="mm-g2" />
        </linearGradient>
        <linearGradient id={`${id}l`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="mm-l1" />
          <stop offset="1" className="mm-l2" />
        </linearGradient>
        <radialGradient id={`${id}h`}>
          <stop offset="0" className="mm-h1" />
          <stop offset="1" className="mm-h2" />
        </radialGradient>
        <linearGradient id={`${id}t`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset=".5" stopColor="#fff" stopOpacity="1" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      {small ? null : (
        <ellipse className="mm-haze" cx="100" cy="178" rx="70" ry="12" fill={`url(#${id}h)`} />
      )}
      <path d="M100 24 L164 58 L164 134 L100 168 L36 134 L36 58 Z" fill={`url(#${id}g)`} />
      <path className="mm-floor" d="M100 104 L156 132 L100 160 L44 132 Z" />
      <g transform="translate(100 134) scale(.14) translate(-512 -812)">
        <g className="mm-grow">
          <g className="mm-r">
            <path
              d="M530 792C548 640 612 470 760 330C792 520 734 690 530 792Z"
              fill={`url(#${id}l)`}
              opacity=".62"
            />
            <path
              className="mm-vein"
              d="M556 760C610 640 664 520 738 372"
              strokeOpacity=".55"
              strokeWidth="22"
            />
          </g>
          <g className="mm-l">
            <path
              d="M496 792C372 712 284 566 286 286C444 346 548 466 566 626C574 696 548 752 496 792Z"
              fill={`url(#${id}l)`}
            />
            <path
              className="mm-vein"
              d="M494 752C452 640 396 500 318 338"
              strokeOpacity=".85"
              strokeWidth="26"
            />
          </g>
          <circle className="mm-seed" cx="512" cy="812" r="34" opacity=".9" />
        </g>
      </g>
      <path className="mm-front" d="M100 24 L164 58 L100 92 L36 58 Z" />
      <path className="mm-side" d="M100 92 L164 58 L164 134 L100 168 Z" />
      <path
        className="mm-rim"
        d="M100 24 L164 58 L164 134 L100 168 L36 134 L36 58 Z M36 58 L100 92 L164 58 M100 92 L100 168"
        strokeWidth={small ? 7 : 1.6}
      />
      <path
        d="M38 57 L100 25 L140 46"
        fill="none"
        stroke="#fff"
        strokeOpacity=".75"
        strokeWidth={small ? 7 : 2}
        strokeLinecap="round"
      />
      {live && !small ? (
        <g transform="rotate(-28 68 151)">
          <rect
            className="mm-glint"
            x="40"
            y="150"
            width="56"
            height="2"
            rx="1"
            fill={`url(#${id}t)`}
          />
        </g>
      ) : null}
    </svg>
  );
}

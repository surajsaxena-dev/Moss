/** A small line of the times of the last sends, with a dot at the last one. */
export function Spark({
  times,
  w = 110,
  h = 26,
}: {
  times: readonly number[];
  w?: number;
  h?: number;
}) {
  if (times.length < 2) return null;
  const pad = 3;
  const max = Math.max(...times) * 1.15 || 1;
  const pts = times.map(
    (v, i) =>
      [
        pad + (i * (w - 2 * pad)) / (times.length - 1),
        h - pad - (v / max) * (h - 2 * pad),
      ] as const,
  );
  const last = pts[pts.length - 1] as readonly [number, number];
  return (
    <svg className="pr-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <path
        className="pr-spl"
        d={`M${pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' L')}`}
      />
      <circle className="pr-spd" cx={last[0]} cy={last[1]} r={2.4} />
    </svg>
  );
}

/**
 * The Tree view of a JSON answer in the room: keys and values with folds,
 * the marks of what changed since the last answer, and values that you can
 * click. A click puts the value under the lens: a small card that turns it
 * into a check or a kept value (room/Lens.tsx).
 *
 * The lines rise in order when a new answer comes (their delay grows with
 * their place, up to a cap). A long answer shows its first lines and a "Show
 * all" button.
 */
import { type CSSProperties, type ReactNode, useMemo, useState } from 'react';
import type { DiffMarks, JsonNode } from '../json.ts';

/** "$.data.0.status" (the ids of json.ts) → "body.data[0].status" (the paths of the checks). */
export function bodyPath(parts: ReadonlyArray<string | number>): string {
  let out = 'body';
  for (const p of parts)
    out += typeof p === 'number' ? `[${p}]` : /^[A-Za-z_$][\w$-]*$/.test(p) ? `.${p}` : `["${p}"]`;
  return out;
}

const idOf = (parts: ReadonlyArray<string | number>) =>
  parts.length === 0 ? '$' : `$.${parts.join('.')}`;

interface Line {
  key: string;
  depth: number;
  node: ReactNode;
}

const MAX = 400;

export function Tree({
  root,
  marks,
  lens,
  onLens,
  rise,
}: {
  root: JsonNode;
  marks: DiffMarks | null;
  /** The path under the lens ("body.data[0].status"). */
  lens: string | null;
  onLens(path: string, el: HTMLElement): void;
  /** A new answer: the lines rise in order. */
  rise: boolean;
}) {
  const [folds, setFolds] = useState<Map<string, boolean>>(() => new Map());
  const [all, setAll] = useState(false);
  const lines = useMemo(() => {
    const out: Line[] = [];
    const isOpen = (id: string, parts: ReadonlyArray<string | number>, depth: number) => {
      const f = folds.get(id);
      if (f !== undefined) return f;
      if (marks?.touched.has(id)) return true;
      // The items of a list after the second, and the parts deeper than four, start folded.
      const last = parts[parts.length - 1];
      if (typeof last === 'number' && last >= 2) return false;
      return depth < 4;
    };
    const scalar = (n: JsonNode, parts: ReadonlyArray<string | number>) => {
      const path = bodyPath(parts);
      const cls = n.t === 'str' ? 'pl-s' : n.t === 'num' ? 'pl-n' : 'pl-l';
      const was = marks?.chg.get(idOf(parts));
      const fresh = marks?.add.has(idOf(parts));
      return (
        <>
          <button
            type="button"
            className={`pr-jv ${cls} ${lens === path ? 'is-on' : ''}`}
            data-path={path}
            onClick={(e) => onLens(path, e.currentTarget)}
            aria-label={`Use ${path}`}
          >
            {n.t === 'str' || n.t === 'num' || n.t === 'lit' ? n.raw : ''}
          </button>
          {was !== undefined ? (
            <span className="pr-was" title="Changed since the last answer">
              was {was}
            </span>
          ) : fresh ? (
            <span className="pr-was is-new">new</span>
          ) : null}
        </>
      );
    };
    const walk = (
      n: JsonNode,
      parts: Array<string | number>,
      depth: number,
      label: ReactNode,
      comma: boolean,
    ) => {
      if (out.length > MAX * 4) return;
      const id = idOf(parts);
      if (n.t === 'obj' || n.t === 'arr') {
        const kids: Array<[string | number, JsonNode]> =
          n.t === 'obj' ? n.entries : n.items.map((x, i) => [i, x]);
        const open = isOpen(id, parts, depth);
        const caret = (
          <button
            type="button"
            className="pr-jf"
            aria-expanded={open}
            aria-label={open ? 'Fold' : 'Open'}
            onClick={() => setFolds((m) => new Map(m).set(id, !open))}
          >
            {open ? '▾' : '▸'}
          </button>
        );
        const [l, r] = n.t === 'obj' ? ['{', '}'] : ['[', ']'];
        const count = (
          <span className="pr-jc">
            {kids.length}{' '}
            {n.t === 'obj'
              ? kids.length === 1
                ? 'key'
                : 'keys'
              : kids.length === 1
                ? 'item'
                : 'items'}
          </span>
        );
        if (!open || kids.length === 0) {
          out.push({
            key: id,
            depth,
            node: (
              <>
                {kids.length > 0 ? caret : <span className="pr-jf" />}
                {label}
                <span className="pl-p">
                  {l}
                  {kids.length > 0 ? '…' : ''}
                  {r}
                </span>{' '}
                {kids.length > 0 ? count : null}
                {comma ? <span className="pl-p">,</span> : null}
              </>
            ),
          });
          return;
        }
        out.push({
          key: id,
          depth,
          node: (
            <>
              {caret}
              {label}
              <span className="pl-p">{l}</span> {n.t === 'arr' ? count : null}
            </>
          ),
        });
        kids.forEach(([k, v], i) => {
          const childLabel =
            typeof k === 'number' ? null : (
              <>
                <span className="pl-k">"{k}"</span>
                <span className="pl-p">: </span>
              </>
            );
          walk(v, [...parts, k], depth + 1, childLabel, i < kids.length - 1);
        });
        out.push({
          key: `${id}~end`,
          depth,
          node: (
            <>
              <span className="pr-jf" />
              <span className="pl-p">{r}</span>
              {comma ? <span className="pl-p">,</span> : null}
            </>
          ),
        });
        return;
      }
      out.push({
        key: id,
        depth,
        node: (
          <>
            <span className="pr-jf" />
            {label}
            {scalar(n, parts)}
            {comma ? <span className="pl-p">,</span> : null}
          </>
        ),
      });
    };
    walk(root, [], 0, null, false);
    return out;
  }, [root, marks, folds, lens, onLens]);
  const shown = all ? lines : lines.slice(0, MAX);
  return (
    <div className={`pr-tree ${rise ? 'is-rise' : ''}`} data-testid="pulse-tree">
      {shown.map((l, i) => (
        <div
          key={l.key}
          className="pr-jl"
          style={{ '--d': l.depth, '--dl': `${Math.min(i, 16) * 24}ms` } as CSSProperties}
        >
          {l.node}
        </div>
      ))}
      {!all && lines.length > MAX ? (
        <button type="button" className="pl-more pl-link" onClick={() => setAll(true)}>
          {lines.length - MAX} more lines · Show all
        </button>
      ) : null}
    </div>
  );
}

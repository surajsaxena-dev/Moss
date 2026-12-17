/**
 * A view of an extension in the side view: a tree, read one branch at a time, or a page in a frame. You
 * open it with "Views", and its pin keeps it on the left as any other view.
 */
import { type Ref, useCallback, useEffect, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.ts';
import { hostAsk, hostTell, useHomes } from './host.ts';
import { ExtPic } from './Icon.tsx';
import { type Branch, type Branches, readBranch, useTrees } from './trees.ts';

const words = (e: unknown) => (e instanceof Error ? e.message : 'It did not work.');

export function ExtSide({ repoId, view }: { repoId: string; view: string }) {
  const one = useHomes((s) => s.homes[repoId]?.views.find((v) => v.id === view));
  if (!one) return <p className="rumi-moss-note">The extension of this view does not run here.</p>;
  return one.web ? (
    <WebSide repoId={repoId} view={view} name={one.name} />
  ) : (
    <TreeSide repoId={repoId} view={view} name={one.name} />
  );
}

/** The branches that you opened, by the own ids of their items or their labels: they stay open. */
const opened = new Map<string, Set<string>>();

function TreeSide({ repoId, view, name }: { repoId: string; view: string; name: string }) {
  const change = useTrees((s) => s.changes[`${repoId}:${view}`] ?? 0);
  const [got, setGot] = useState<Branches | null>(null);
  const [error, setError] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `change` reads the tree again
  useEffect(() => {
    let live = true;
    readBranch(repoId, view).then(
      (r) => {
        if (!live) return;
        setGot(r ?? { items: [] });
        setError(null);
      },
      (e) => live && setError(words(e)),
    );
    return () => {
      live = false;
    };
  }, [repoId, view, change]);
  if (error) return <p className="rumi-moss-note">{error}</p>;
  if (!got)
    return (
      <p className="rumi-moss-note">
        <Wait activity="reading">Reading…</Wait>
      </p>
    );
  return (
    <div className="mh-tree" role="tree" aria-label={name} data-testid={`ext-tree-${view}`}>
      {got.message ? <p className="rumi-moss-note">{got.message}</p> : null}
      {got.items.length === 0 && !got.message ? (
        <p className="rumi-moss-note">Nothing to show here now.</p>
      ) : null}
      <Branchlets repoId={repoId} view={view} items={got.items} depth={0} at="" />
    </div>
  );
}

function Branchlets({
  repoId,
  view,
  items,
  depth,
  at,
}: {
  repoId: string;
  view: string;
  items: readonly Branch[];
  depth: number;
  at: string;
}) {
  return items.map((i) => (
    <Twig
      key={i.id ?? `${at}/${i.label}/${i.description ?? ''}/${i.path ?? ''}`}
      repoId={repoId}
      view={view}
      item={i}
      depth={depth}
      at={`${at}/${i.id ?? i.label}`}
    />
  ));
}

function Twig({
  repoId,
  view,
  item,
  depth,
  at,
}: {
  repoId: string;
  view: string;
  item: Branch;
  depth: number;
  at: string;
}) {
  const mine = `${repoId}:${view}`;
  const [open, setOpen] = useState(() => opened.get(mine)?.has(at) ?? item.open === 2);
  const [kids, setKids] = useState<readonly Branch[] | null>(null);
  useEffect(() => {
    if (!open || item.open === 0) return;
    let live = true;
    readBranch(repoId, view, item.key).then(
      (r) => live && setKids(r?.items ?? []),
      () => live && setKids([]),
    );
    return () => {
      live = false;
    };
  }, [open, item.key, item.open, repoId, view]);
  const turn = () => {
    const set = opened.get(mine) ?? new Set<string>();
    opened.set(mine, set);
    if (open) set.delete(at);
    else set.add(at);
    setOpen(!open);
  };
  const press = () => {
    if (item.command)
      hostAsk(repoId, 'moss/runBranch', { view, key: item.key }, 900_000).catch((e) =>
        toast(words(e), { tone: 'error' }),
      );
    if (item.open !== 0) turn();
  };
  return (
    <>
      <button
        type="button"
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={item.open === 0 ? undefined : open}
        className="mh-twig"
        style={{ paddingLeft: 6 + depth * 12 }}
        title={item.tooltip ?? undefined}
        onClick={press}
      >
        <span className="mh-twig-turn" aria-hidden>
          {item.open === 0 ? null : (
            <Glyph name={open ? 'chevron-down' : 'chevron-right'} size={10} />
          )}
        </span>
        <ExtPic icon={item.icon} size={13} />
        <span className="mh-twig-name">{item.label}</span>
        {item.description ? <small className="mh-twig-note">{item.description}</small> : null}
      </button>
      {open && kids ? (
        <Branchlets repoId={repoId} view={view} items={kids} depth={depth + 1} at={at} />
      ) : null}
    </>
  );
}

/**
 * The frame of a page of an extension. It has its own origin: nothing of Moss is in its reach.
 * `height`: the frame stands in a text, such as an output of a notebook, and loads when you come to it.
 */
export function WebFrame({
  url,
  title,
  height,
  ref,
}: {
  url: string;
  title: string;
  height?: number;
  ref?: Ref<HTMLIFrameElement>;
}) {
  const within = height !== undefined;
  return (
    <iframe
      ref={ref}
      title={title}
      src={url}
      className={`mh-frame ${within ? 'is-within' : ''}`}
      style={within ? { height: Math.max(1, height) } : undefined}
      loading={within ? 'lazy' : 'eager'}
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
      data-testid="ext-frame"
    />
  );
}

function WebSide({ repoId, view, name }: { repoId: string; view: string; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef<string | null>(null);
  const tell = useCallback(
    (visible: boolean) => {
      if (shown.current)
        hostTell(repoId, 'moss/webEvent', { id: shown.current, event: 'shown', visible });
    },
    [repoId],
  );
  useEffect(() => {
    let live = true;
    hostAsk<{ id?: string; url?: string }>(repoId, 'moss/webview', { view }).then(
      (r) => {
        if (!live) return;
        if (!r?.url) return setError('The extension has no page for this view yet.');
        shown.current = r.id ?? null;
        setUrl(r.url);
        tell(true);
      },
      (e) => live && setError(words(e)),
    );
    return () => {
      live = false;
      tell(false);
    };
  }, [repoId, view, tell]);
  if (error) return <p className="rumi-moss-note">{error}</p>;
  return url ? (
    <WebFrame url={url} title={name} />
  ) : (
    <p className="rumi-moss-note">
      <Wait activity="opening">Opening the page…</Wait>
    </p>
  );
}

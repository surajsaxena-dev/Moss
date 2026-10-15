/**
 * The Preview mode of Markdown: a clean, readable page. The parser gives a
 * syntax tree, and React builds the elements, so no HTML string from the file
 * reaches the page. Raw HTML in the file goes through the allow list of
 * safeHtml.tsx.
 *
 * - An image of the repo loads through the `fs.read` syscall and shows as a
 *   blob: URL. (An app has no `/files` address of the desktop.)
 * - A link to a file of the repo opens the file in Moss.
 * - A web link opens in a new tab of the browser: the desktop opens it.
 */
import { kernel, openUrl } from '@rumi/app-sdk';
import type { Nodes, Root, RootContent } from 'mdast';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { ThemedToken } from 'shiki/core';
import { resolveLink } from '../../files/access.ts';
import { openMoss } from '../../nav.ts';
import { useThemeName } from '../../theme.ts';
import { highlight } from '../code/highlight.ts';
import { renderHtml } from './safeHtml.tsx';

async function parse(text: string): Promise<Root> {
  const [
    { fromMarkdown },
    { gfm },
    { gfmFromMarkdown },
    { frontmatter },
    { frontmatterFromMarkdown },
  ] = await Promise.all([
    import('mdast-util-from-markdown'),
    import('micromark-extension-gfm'),
    import('mdast-util-gfm'),
    import('micromark-extension-frontmatter'),
    import('mdast-util-frontmatter'),
  ]);
  return fromMarkdown(text, {
    extensions: [gfm(), frontmatter(['yaml', 'toml'])],
    mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml', 'toml'])],
  });
}

/** The colors of a code token. */
function tokenStyle(t: { color?: string; fontStyle?: number }): React.CSSProperties {
  return { color: t.color, fontStyle: (t.fontStyle ?? 0) & 1 ? 'italic' : undefined };
}
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function plainText(node: Nodes): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node) return (node.children as Nodes[]).map(plainText).join('');
  return '';
}

function CodeBlock({ code, lang }: { code: string; lang: string | null }) {
  const dark = useThemeName() === 'midnight';
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null);
  useEffect(() => {
    let live = true;
    void highlight(code, lang, dark).then((t) => live && setTokens(t));
    return () => {
      live = false;
    };
  }, [code, lang, dark]);
  const lines = code.split('\n');
  return (
    <pre className="rumi-md-code">
      {lang ? <span className="rumi-md-code-lang">{lang}</span> : null}
      <code>
        {lines.map((l, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a code block never move
          <span key={i} className="block">
            {tokens?.[i]
              ? tokens[i].map((t, k) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one line never move
                  <span key={k} style={tokenStyle(t)}>
                    {t.content}
                  </span>
                ))
              : l || ' '}
          </span>
        ))}
      </code>
    </pre>
  );
}

/** The type of an image by the end of its name. Other files are not images. */
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

/** The largest image that a Markdown page shows. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Read an image of the repo with fs.read, and give a blob: URL for it. */
async function imageUrl(repoId: string, path: string): Promise<string | null> {
  const type = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? ''];
  if (!type) return null;
  const r = await kernel.call<{ encoding: 'utf8' | 'base64'; content: string; truncated: boolean }>(
    'fs.read',
    { repoId, path, maxBytes: MAX_IMAGE_BYTES },
    30_000,
  );
  if (r.truncated) return null;
  let blob: Blob;
  if (r.encoding === 'base64') {
    const binary = atob(r.content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    blob = new Blob([bytes], { type });
  } else {
    // Text: an SVG image.
    blob = new Blob([r.content], { type });
  }
  return URL.createObjectURL(blob);
}

function RepoImage({
  repoId,
  from,
  src,
  alt,
  attachments,
}: {
  repoId: string;
  from: string;
  src: string;
  alt: string;
  attachments?: Readonly<Record<string, string>> | undefined;
}) {
  const [url, setUrl] = useState<string | null>(null);
  // An image of a notebook cell ("attachment:chart.png") is in the cell itself: no file to load.
  const attached = src.startsWith('attachment:');
  const path = attached ? null : resolveLink(from, src);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setUrl(null);
    if (path)
      void imageUrl(repoId, path).then(
        (u) => {
          if (!u) return;
          if (live) {
            made = u;
            setUrl(u);
          } else URL.revokeObjectURL(u);
        },
        () => {},
      );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [repoId, path]);
  if (attached) {
    let name = src.slice('attachment:'.length);
    try {
      name = decodeURIComponent(name);
    } catch {
      // The name stays as it is.
    }
    // Only a name of the cell: "constructor" or "__proto__" is not an attachment.
    const data = attachments && Object.hasOwn(attachments, name) ? attachments[name] : undefined;
    return data ? (
      <img src={data} alt={alt} className="rumi-md-img" />
    ) : (
      <span className="rumi-md-remote">{alt || name}</span>
    );
  }
  if (!path) {
    // A remote image would leak that you read this file, so Rumi does not load it.
    return (
      <span className="rumi-md-remote" title={src}>
        Image on the web: {alt || src}
      </span>
    );
  }
  return url ? (
    <img src={url} alt={alt} className="rumi-md-img" loading="lazy" />
  ) : (
    <span className="rumi-md-remote">{alt}</span>
  );
}

export default function MarkdownView({
  text,
  repoId,
  path,
  attachments,
}: {
  text: string;
  repoId: string;
  path: string;
  /** The images of a notebook cell, by name, as data URLs ("attachment:chart.png"). */
  attachments?: Readonly<Record<string, string>> | undefined;
}) {
  const [tree, setTree] = useState<Root | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    parse(text).then(
      (t) => live && setTree(t),
      () => live && setError('This Markdown did not parse. The Code mode shows the text.'),
    );
    return () => {
      live = false;
    };
  }, [text]);

  const content = useMemo(() => {
    if (!tree) return null;
    let key = 0;
    const k = () => `m${key++}`;
    const kids = (node: { children?: RootContent[] } | Nodes): ReactNode[] =>
      'children' in node && Array.isArray(node.children)
        ? (node.children as Nodes[]).map(render)
        : [];

    const link = (href: string, children: ReactNode[]) => {
      if (href.startsWith('#')) {
        // Scroll inside the page. The address bar of the desktop does not change.
        return (
          <button
            key={k()}
            type="button"
            className="rumi-md-link"
            onClick={(e) => {
              const root = (e.currentTarget as HTMLElement).closest('.rumi-md');
              root
                ?.querySelector(`[id="${CSS.escape(href.slice(1))}"]`)
                ?.scrollIntoView({ behavior: 'smooth' });
            }}
          >
            {children}
          </button>
        );
      }
      const target = resolveLink(path, href);
      if (target) {
        const line = /#L(\d+)/.exec(href)?.[1];
        return (
          <button
            key={k()}
            type="button"
            className="rumi-md-link"
            title={target}
            onClick={() => openMoss({ repoId, path: target, ...(line ? { line } : {}) })}
          >
            {children}
          </button>
        );
      }
      return (
        <a
          key={k()}
          href={href}
          className="rumi-md-link"
          target="_blank"
          rel="noreferrer noopener"
          onClick={(e) => {
            // The desktop opens web links for an app (the SDK asks it).
            e.preventDefault();
            openUrl(href);
          }}
        >
          {children}
        </a>
      );
    };

    function render(node: Nodes): ReactNode {
      switch (node.type) {
        case 'root':
          return <>{kids(node)}</>;
        case 'heading': {
          const id = slug(plainText(node));
          const Tag = `h${node.depth}` as 'h1';
          return (
            <Tag key={k()} id={id} className={`rumi-md-h${node.depth}`}>
              {kids(node)}
            </Tag>
          );
        }
        case 'paragraph':
          return <p key={k()}>{kids(node)}</p>;
        case 'text':
          return node.value;
        case 'emphasis':
          return <em key={k()}>{kids(node)}</em>;
        case 'strong':
          return <strong key={k()}>{kids(node)}</strong>;
        case 'delete':
          return <del key={k()}>{kids(node)}</del>;
        case 'inlineCode':
          return (
            <code key={k()} className="rumi-md-inline">
              {node.value}
            </code>
          );
        case 'code':
          return <CodeBlock key={k()} code={node.value} lang={node.lang ?? null} />;
        case 'break':
          return <br key={k()} />;
        case 'thematicBreak':
          return <hr key={k()} className="rumi-md-hr" />;
        case 'blockquote':
          return (
            <blockquote key={k()} className="rumi-md-quote">
              {kids(node)}
            </blockquote>
          );
        case 'list': {
          const Tag = node.ordered ? 'ol' : 'ul';
          return (
            <Tag
              key={k()}
              start={node.ordered ? (node.start ?? 1) : undefined}
              className={node.ordered ? 'rumi-md-ol' : 'rumi-md-ul'}
            >
              {kids(node)}
            </Tag>
          );
        }
        case 'listItem':
          return (
            <li
              key={k()}
              className={
                node.checked === null || node.checked === undefined ? undefined : 'rumi-md-task'
              }
            >
              {node.checked === null || node.checked === undefined ? null : (
                <input
                  type="checkbox"
                  checked={node.checked}
                  readOnly
                  disabled
                  aria-label={node.checked ? 'Done' : 'Not done'}
                />
              )}
              {(node.children as Nodes[]).map((c) =>
                c.type === 'paragraph' && node.spread !== true ? (
                  <span key={k()}>{kids(c)}</span>
                ) : (
                  render(c)
                ),
              )}
            </li>
          );
        case 'link':
          return link(node.url, kids(node));
        case 'linkReference':
          return <span key={k()}>{kids(node)}</span>;
        case 'image':
          return (
            <RepoImage
              key={k()}
              repoId={repoId}
              from={path}
              src={node.url}
              alt={node.alt ?? ''}
              attachments={attachments}
            />
          );
        case 'table': {
          const [head, ...body] = node.children;
          const align = node.align ?? [];
          return (
            <div key={k()} className="rumi-md-table-wrap">
              <table className="rumi-md-table">
                {head ? (
                  <thead>
                    <tr>
                      {head.children.map((c, i) => (
                        <th key={k()} style={{ textAlign: align[i] ?? undefined }}>
                          {kids(c)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                ) : null}
                <tbody>
                  {body.map((r) => (
                    <tr key={k()}>
                      {r.children.map((c, i) => (
                        <td key={k()} style={{ textAlign: align[i] ?? undefined }}>
                          {kids(c)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        case 'html': {
          // HTML from the file goes through an allow list. No script, style or handler gets in.
          const v = node.value.trim();
          if (v.startsWith('<!--')) return null;
          if (/^<br\s*\/?>$/i.test(v)) return <br key={k()} />;
          return (
            <span key={k()} className="rumi-md-htmlblock">
              {renderHtml(node.value, {
                link: (href, children) => link(href, children),
                image: (src, alt, key) => (
                  <RepoImage
                    key={key}
                    repoId={repoId}
                    from={path}
                    src={src}
                    alt={alt}
                    attachments={attachments}
                  />
                ),
              })}
            </span>
          );
        }
        case 'yaml':
          return (
            <pre key={k()} className="rumi-md-front">
              <span className="sr-only">Front matter: </span>
              {node.value}
            </pre>
          );
        case 'footnoteReference':
          return (
            <sup key={k()}>{link(`#fn-${node.identifier}`, [node.label ?? node.identifier])}</sup>
          );
        case 'footnoteDefinition':
          return (
            <div key={k()} id={`fn-${node.identifier}`} className="rumi-md-footnote">
              <sup>{node.label ?? node.identifier}</sup> {kids(node)}
            </div>
          );
        default: {
          // TOML front matter comes from the front matter extension.
          const other = node as { type: string; value?: string };
          if (other.type === 'toml') {
            return (
              <pre key={k()} className="rumi-md-front">
                <span className="sr-only">Front matter: </span>
                {other.value}
              </pre>
            );
          }
          return 'children' in node ? <span key={k()}>{kids(node as Nodes)}</span> : null;
        }
      }
    }
    return render(tree);
  }, [tree, repoId, path, attachments]);

  if (error) return <p className="p-4 text-[13px] text-rose">{error}</p>;
  if (!tree) return <p className="p-4 text-[13px] text-[color:var(--r-ink-muted)]">Reading…</p>;
  return (
    <article className="rumi-md" data-testid="markdown-view">
      {content}
    </article>
  );
}

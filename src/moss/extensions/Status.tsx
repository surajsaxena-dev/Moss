/** What your extensions say about the project in front: rows in the popover of the status chip, and the output. */

import { kernel } from '@engine';
import { useEffect, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { useCode } from '../store.ts';
import { allowCode, getNode, restart, runStatus } from './answers.ts';
import { useAsks } from './ask.ts';
import { type Home, type StatusItem, useHomes } from './host.ts';
import { ExtPic } from './Icon.tsx';
import { installedOf, useExtensions } from './installed.ts';

/** Why the extensions of a project do not run, and what you can do about it. Null when nothing is wrong. */
export function holdOf(h: Home | undefined): { text: string; button: string } | null {
  if (h?.state === 'failed')
    return { text: h.message ?? 'The extensions stopped.', button: 'Start again' };
  if (h?.why === 'consent')
    return { text: 'This project does not let them run yet.', button: 'Let them run' };
  if (h?.why === 'node') return { text: 'They need Node.js.', button: 'Get Node.js' };
  return null;
}

export function freeHold(repoId: string, h: Home | undefined): void {
  if (h?.state === 'failed') void restart(repoId);
  else if (h?.why === 'consent') void allowCode(repoId);
  else void getNode(repoId);
}

export function ExtStatus({ repoId, onGo }: { repoId: string; onGo: () => void }) {
  const h = useHomes((s) => s.homes[repoId]);
  if (!h) return null;
  const hold = holdOf(h);
  const quiet = h.work.filter((w) => !w.loud && w.title);
  return (
    <>
      {hold || h.state === 'starting' ? (
        <div className="moss-status-row" data-testid="status-extensions">
          <dt>Extensions</dt>
          <dd>
            {hold ? (
              <button
                type="button"
                className="moss-status-action"
                title={hold.text}
                onClick={() => {
                  onGo();
                  freeHold(repoId, h);
                }}
              >
                {hold.button}
              </button>
            ) : (
              <Wait activity="opening">Starting</Wait>
            )}
          </dd>
        </div>
      ) : null}
      {h.status.map((i) => (
        <div key={i.key} className="moss-status-row" data-testid="status-extension">
          <dt title={i.ext}>{i.name || i.ext || 'Extension'}</dt>
          <dd>
            <Item
              item={i}
              onPress={() => {
                onGo();
                void runStatus(repoId, i.key);
              }}
            />
          </dd>
        </div>
      ))}
      {quiet.slice(0, 3).map((w) => (
        <div key={w.id} className="moss-status-row">
          <dt>{w.ext ?? 'Extension'}</dt>
          <dd>
            <Wait activity="running">{w.title}</Wait>
          </dd>
        </div>
      ))}
    </>
  );
}

function Item({ item, onPress }: { item: StatusItem; onPress: () => void }) {
  const inner = (
    <>
      <ExtPic icon={item.icon ? { id: item.icon } : undefined} size={12} />
      <span className="mh-status-text">{item.text || item.label || 'On'}</span>
    </>
  );
  const look = `mh-status ${item.level ? `is-${item.level}` : ''}`;
  return item.command ? (
    <button type="button" className={look} title={item.tooltip} onClick={onPress}>
      {inner}
    </button>
  ) : (
    <span className={look} title={item.tooltip}>
      {inner}
    </span>
  );
}

// ---- The output -----------------------------------------------------------------------------------------------

/** The output of Moss, or the log of an extension. */
export function Output({ repoId }: { repoId: string }) {
  const own = useCode((s) => s.output);
  const log = useAsks((s) => (s.log?.repoId === repoId ? s.log : null));
  const exts = useHomes((s) => s.homes[repoId]?.exts);
  const list = useExtensions((s) => s.list);
  const channels = useLog(repoId, log?.ext ?? null);
  const box = useRef<HTMLPreElement | null>(null);
  const names = Object.keys(exts ?? {})
    .map((id) => ({ id, name: installedOf(list, id)?.name ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const text = log
    ? (channels.length > 1
        ? channels.map((c) => `${c.name}\n${c.text}`)
        : channels.map((c) => c.text)
      ).join('\n\n') || 'It wrote nothing yet.'
    : own.length
      ? own.join('\n')
      : 'Saves, formats and the language servers write here.';
  // The newest line stays in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: with each new text
  useEffect(() => {
    if (log) box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [text, log]);
  return (
    <>
      {names.length || log ? (
        <div className="mh-log-head">
          <select
            className="rumi-moss-select"
            aria-label="The output of"
            value={log?.ext.toLowerCase() ?? ''}
            onChange={(e) =>
              useAsks.setState({
                log: e.target.value ? { repoId, ext: e.target.value, channel: '' } : null,
              })
            }
            data-testid="output-of"
          >
            <option value="">Moss</option>
            {log && !names.some((n) => n.id === log.ext.toLowerCase()) ? (
              <option value={log.ext.toLowerCase()}>{log.ext}</option>
            ) : null}
            {names.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <pre ref={box} className="rumi-moss-output" data-testid="code-output">
        {text}
      </pre>
    </>
  );
}

export interface Channel {
  name: string;
  text: string;
}

/** The log of an extension, read again while it shows. */
export function useLog(repoId: string | null, ext: string | null): Channel[] {
  const [channels, setChannels] = useState<Channel[]>([]);
  useEffect(() => {
    setChannels([]);
    if (!repoId || !ext) return;
    let live = true;
    const read = () =>
      kernel.call<{ channels: Channel[] }>('ext.host.log', { repoId, id: ext }).then(
        (r) =>
          live &&
          setChannels((b) => (JSON.stringify(b) === JSON.stringify(r.channels) ? b : r.channels)),
        () => {},
      );
    void read();
    const t = window.setInterval(read, 1500);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [repoId, ext]);
  return channels;
}

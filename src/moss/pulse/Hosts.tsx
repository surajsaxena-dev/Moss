/**
 * The hosts that you allowed for the repo in front, as a chip next to the
 * consents in the top bar: a globe and their number. A click shows them,
 * each with its End (Rumi asks first). The chip shows only when the repo has
 * a host. A consent is for one repo: the hosts of another repo are not here.
 * Under them, the files outside the repo that its requests may send.
 */

import { useEffect, useRef, useState } from 'react';
import { useWorld } from '../../kernel/world.ts';
import { Wait } from '../../ui/fx/index.ts';
import { useCode } from '../store.ts';
import {
  endHost,
  endingKey,
  fileForget,
  filesAllowed,
  sinceText,
  useHosts,
  useHostsOf,
  WORDS,
} from './net.ts';
import { hostName, PIcon } from './parts.tsx';

export function HostsChip() {
  const repoId = useCode((s) => s.repoId);
  const hosts = useHostsOf(repoId);
  const ending = useHosts((s) => s.ending);
  const island = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement | null>(null);
  const [files, setFiles] = useState<Array<{ path: string; allowedAt: string }>>([]);
  useEffect(() => {
    if (open && repoId) void filesAllowed(repoId).then(setFiles, () => setFiles([]));
  }, [open, repoId]);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  useEffect(() => {
    if (hosts && hosts.length === 0) setOpen(false);
  }, [hosts]);

  if (!repoId || !hosts || hosts.length === 0) return null;
  const n = hosts.length;
  const repoName = hosts[0]?.repoName ?? island ?? 'this repo';
  return (
    <span ref={box} className="pl-hostchip pl-scope">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title={`In ${repoName}, Moss may send web requests to ${n === 1 ? 'one host' : `${n} hosts`}`}
        aria-label={`Hosts you allowed for ${repoName}: ${n}`}
        data-testid="pulse-hosts-chip"
      >
        <PIcon name="globe" size={13} />
        <b>{n}</b>
      </button>
      {open ? (
        <div
          className="pl-hostsheet"
          role="dialog"
          aria-label={`Hosts you allowed for ${repoName}`}
          data-testid="pulse-hosts-sheet"
        >
          <p className="pl-hs-title">
            Hosts you allowed for <span className="pl-hs-repo">{repoName}</span>
          </p>
          <p className="pl-hs-note">
            Moss sends a request only when you send it or run a set, and only to these hosts. The
            kernel puts in the values of secrets and masks them in answers; the host gets them.
          </p>
          {hosts.map((h) => (
            <div key={h.host} className="pl-hs-row">
              <span className="pl-hname">
                <PIcon name="globe" size={12} />
                {hostName(h)}
              </span>
              <span className="pl-since">since {sinceText(h.allowedAt)}</span>
              <button
                type="button"
                className="pl-end"
                disabled={ending !== null}
                onClick={() => void endHost(h.host, repoId)}
                title={`End the web requests of Moss to ${hostName(h)} for ${repoName}. Moss asks you first.`}
              >
                {ending === endingKey(repoId, h.host) ? (
                  <Wait activity="signin">{WORDS.waiting}</Wait>
                ) : (
                  'End'
                )}
              </button>
            </div>
          ))}
          {files.length > 0 ? (
            <p className="pl-hs-title pl-hs-files">Files outside the project that it may send</p>
          ) : null}
          {files.map((f) => (
            <div key={f.path} className="pl-hs-row">
              <span className="pl-hname" title={f.path}>
                <PIcon name="lock" size={12} />
                {f.path}
              </span>
              <span className="pl-since">since {sinceText(f.allowedAt)}</span>
              <button
                type="button"
                className="pl-end"
                onClick={() =>
                  void fileForget(repoId, f.path).then(() =>
                    setFiles((all) => all.filter((x) => x.path !== f.path)),
                  )
                }
                title={`Ask again before a request sends ${f.path}`}
              >
                End
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </span>
  );
}

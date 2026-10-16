/**
 * Your VS Code: a room of Moss for the web server of a VS Code that you
 * installed (OpenVSCode Server, code-server or the VS Code app).
 *
 * - Rumi installs nothing. It finds the program and starts it for a repo,
 *   on 127.0.0.1, with a new token (or a new password for code-server).
 * - The server runs on its own origin, in a frame, so it cannot use the
 *   Rumi API of the desktop.
 * - It gives a terminal, so it needs the consent "shell" of the repo.
 * - The room has the frame of Threadwork in the periwinkle of Moss: the
 *   rail of the rooms, the controls of the server as chips, and one panel.
 */
import { kernel, openUrl } from '@rumi/app-sdk';
import { useCallback, useEffect, useState } from 'react';
import { loadAccess, useAccess } from '../kernel/access.ts';
import { ConsentBar } from '../ui/ConsentBar.tsx';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { useCode } from './store.ts';
import { Panel } from './thread/parts.tsx';
import { TwFrame } from './thread/Window.tsx';

type Kind = 'openvscode-server' | 'code-server' | 'code';

export interface Program {
  kind: Kind;
  label: string;
  version: string | null;
  license: boolean;
}

interface Server {
  id: string;
  repoId: string;
  kind: Kind;
  label: string;
  port: number;
  state: 'starting' | 'running' | 'stopped';
  url: string | null;
  password: string | null;
  startedAt: string;
  message: string | null;
}

/** The VS Code programs of this computer, for Moss Home: null while Rumi looks for them. */
export function useVsCodePrograms(): Program[] | null {
  const [programs, setPrograms] = useState<Program[] | null>(null);
  useEffect(() => {
    let live = true;
    kernel.call<{ programs: Program[] }>('vscode.programs', {}, 30_000).then(
      (r) => live && setPrograms(r.programs),
      () => live && setPrograms([]),
    );
    return () => {
      live = false;
    };
  }, []);
  return programs;
}

export function VsCodeRoom({
  repoId,
  islands,
}: {
  repoId: string;
  islands: Array<{ repoId: string; name: string }>;
}) {
  const setRepoId = (id: string) => useCode.setState({ repoId: id, selected: null });
  const access = useAccess((s) => s.repos[repoId]);
  const [programs, setPrograms] = useState<Program[] | null>(null);
  const [kind, setKind] = useState<Kind | null>(null);
  const [servers, setServers] = useState<Server[]>([]);
  const [license, setLicense] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    void loadAccess(repoId);
  }, [repoId]);

  const loadServers = useCallback(async () => {
    try {
      setServers((await kernel.call<{ servers: Server[] }>('vscode.list', {})).servers);
    } catch {
      // The next event tries again.
    }
  }, []);

  useEffect(() => {
    kernel.call<{ programs: Program[] }>('vscode.programs', {}, 30_000).then(
      (r) => {
        setPrograms(r.programs);
        setKind((k) => k ?? r.programs[0]?.kind ?? null);
      },
      () => setPrograms([]),
    );
    void loadServers();
    return kernel.onEvent((e) => {
      if (e.event === 'vscode.state') void loadServers();
    });
  }, [loadServers]);

  const server = servers.find((s) => s.repoId === repoId && s.state !== 'stopped') ?? null;
  const program = programs?.find((p) => p.kind === kind) ?? null;

  const start = async () => {
    if (!kind) return;
    setStarting(true);
    try {
      await kernel.call(
        'vscode.start',
        { repoId, kind, ...(program?.license ? { acceptLicense: license } : {}) },
        40_000,
      );
      await loadServers();
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    } finally {
      setStarting(false);
    }
  };

  const stop = async () => {
    if (!server) return;
    await kernel
      .call('vscode.stop', { repoId: server.repoId, id: server.id })
      .catch((e: Error) => toast(e.message, { tone: 'error' }));
    await loadServers();
  };

  const repoName = islands.find((i) => i.repoId === repoId)?.name ?? 'repo';
  const stopped = servers.find((s) => s.repoId === repoId && s.state === 'stopped')?.message;

  return (
    <TwFrame
      room="vscode"
      hue="home"
      crumb={[repoName]}
      testId="vscode-app"
      className="tw-vs"
      crumbNode={
        <span className="tw-crumb tw-vs-crumb">
          <Glyph name="code" size={13} />
          <b>Your VS Code</b>
          {islands.length > 1 ? (
            <select
              className="tw-vs-repo"
              value={repoId}
              onChange={(e) => setRepoId(e.target.value)}
              aria-label="Repo"
            >
              {islands.map((i) => (
                <option key={i.repoId} value={i.repoId}>
                  {i.name}
                </option>
              ))}
            </select>
          ) : (
            <span>· {repoName}</span>
          )}
        </span>
      }
      chips={
        server ? (
          <>
            <span className="tw-chip" title="The server listens only on this computer.">
              <span className={`tw-vs-dot ${server.state === 'running' ? 'is-on' : ''}`} />
              {server.label} · 127.0.0.1:{server.port} ·{' '}
              {server.state === 'running' ? 'runs' : 'starts…'}
            </span>
            {server.password ? (
              <button
                type="button"
                className="tw-chip"
                onClick={() => {
                  void navigator.clipboard.writeText(server.password ?? '').then(
                    () => toast('The password is on the clipboard.'),
                    () => toast(`Password: ${server.password}`),
                  );
                }}
                title="code-server asks for this password once"
              >
                <Glyph name="copy" size={12} /> Copy the password
              </button>
            ) : null}
            {server.url ? (
              <a
                className="tw-chip"
                href={server.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  // The desktop opens web links for an app (the SDK asks it).
                  e.preventDefault();
                  if (server.url) openUrl(server.url);
                }}
              >
                Open in a browser tab ↗
              </a>
            ) : null}
            <button
              type="button"
              className="tw-chip"
              onClick={() => void stop()}
              data-testid="vscode-stop"
            >
              <Glyph name="stop" size={12} /> Stop
            </button>
          </>
        ) : null
      }
      status={
        <>
          <span>127.0.0.1 only</span>
          <span>a new token for each start</span>
        </>
      }
      statusEnd={<span>⌃⌘M switch</span>}
      bodyClassName="tw-vs-body"
    >
      <Panel
        k="V"
        title="Your VS Code"
        meta={repoName}
        className="tw-vs-panel"
        label={`Your VS Code for the repo ${repoName}`}
      >
        {access && !access.shell ? (
          <div className="tw-vs-consent">
            <ConsentBar
              repoId={repoId}
              scope="shell"
              note="VS Code gives a terminal and runs extensions as you. Allow terminals for this repo to start it."
            />
          </div>
        ) : null}
        {server?.url ? (
          <iframe
            title={`${server.label} for the repo`}
            src={server.url}
            className="rumi-vscode-frame"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
            allow="clipboard-read; clipboard-write"
            data-testid="vscode-frame"
          />
        ) : server ? (
          <div className="tw-vs-calm">
            <p>
              {server.label} starts…
              {server.kind === 'code'
                ? ' The first start can take a minute: VS Code downloads its web server.'
                : ''}
            </p>
          </div>
        ) : (
          <div className="tw-vs-calm">
            {programs === null ? (
              <p>Looking for VS Code…</p>
            ) : programs.length === 0 ? (
              <div className="tw-vs-note">
                <p className="tw-vs-title">Rumi found no VS Code server on this computer.</p>
                <p>
                  Install one of these, then open this room again: OpenVSCode Server (the command
                  "openvscode-server"), code-server (the command "code-server"), or the VS Code app
                  with its command "code". Rumi downloads nothing itself. The four IDEs of Moss work
                  with no VS Code.
                </p>
              </div>
            ) : (
              <>
                <p className="tw-vs-title">Open the repo in the VS Code that you installed.</p>
                <div className="tw-vs-start">
                  <select
                    className="tw-vs-program"
                    value={kind ?? ''}
                    onChange={(e) => setKind(e.target.value as Kind)}
                    aria-label="Program"
                  >
                    {programs.map((p) => (
                      <option key={p.kind} value={p.kind}>
                        {p.label}
                        {p.version ? ` ${p.version}` : ''}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="tw-btn is-primary"
                    onClick={() => void start()}
                    disabled={!access?.shell || starting || (program?.license === true && !license)}
                    data-testid="vscode-start"
                  >
                    <Glyph name="play" size={13} /> Start
                  </button>
                </div>
                {program?.license ? (
                  <label className="tw-vs-license">
                    <input
                      type="checkbox"
                      checked={license}
                      onChange={(e) => setLicense(e.target.checked)}
                    />
                    <span>
                      I accept the license terms of the VS Code Server (Microsoft). VS Code
                      downloads the server the first time.
                    </span>
                  </label>
                ) : null}
                {stopped ? <p className="tw-vs-error">{stopped}</p> : null}
              </>
            )}
          </div>
        )}
      </Panel>
    </TwFrame>
  );
}

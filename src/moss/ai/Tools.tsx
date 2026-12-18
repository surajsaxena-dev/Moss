/**
 * The tools of a session, in the chooser: Run commands, and the skills and the MCP servers that a
 * session can turn on. Each is off until you turn it on, and each use still asks you first.
 */
import { useEffect, useState } from 'react';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { ensureWrite } from '../files/actions.ts';
import * as k from './kernel.ts';
import { connectMcp, MCP_FILE, type McpSpec, mcpProblem, parseCommandLine } from './mcp.ts';
import type { Extras, SessionInfo } from './model.ts';
import { Glint } from './parts.tsx';
import { setModel, useAi } from './store.ts';

/** How many tools are on: commands, skills and MCP servers. */
export const toolsOn = (s: SessionInfo | undefined): number =>
  s ? (s.commands ? 1 : 0) + (s.skills?.length ?? 0) + (s.mcp?.length ?? 0) : 0;

/** The words under the name of a skill or a server: what it reads, runs or reaches. */
export function extraNote(
  x: { files: number; source: 'user' | 'repo' } | { command: string | null; host: string | null },
): string {
  if ('files' in x)
    return `Skill · ${x.files > 0 ? `text and ${x.files} ${x.files === 1 ? 'file' : 'files'}` : 'text only'}${x.source === 'repo' ? ' · from the repo' : ''}`;
  return x.command ? `Runs ${x.command}` : `Reaches ${x.host}`;
}

/**
 * The skills and the MCP servers of the session, each off until you turn it on. The kernel asks
 * you in a dialog first; a server that runs a program on the Mac needs the shell consent of the
 * repo too.
 */
function ExtraSwitches({ s }: { s: SessionInfo }) {
  const [list, setList] = useState<Extras | null>(null);
  const skills = s.skills ?? [];
  const mcp = s.mcp ?? [];
  const key = `${skills.join()}|${mcp.join()}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list loads again when the set changes.
  useEffect(() => {
    let live = true;
    k.extras(s.id)
      .then((r) => live && setList(r))
      .catch(() => live && setList(null));
    return () => {
      live = false;
    };
  }, [s.id, key]);
  if (!list) return null;
  const flip = <T,>(xs: readonly T[], x: T) =>
    xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x];
  return (
    <>
      {list.skills.map((x) => (
        <div className="ai-tog" key={`skill-${x.name}`}>
          <div>
            <strong>{x.name}</strong>
            <small>{extraNote(x)}</small>
          </div>
          <button
            type="button"
            className={`ai-sw${x.on ? ' is-on' : ''}`}
            role="switch"
            aria-checked={x.on}
            aria-label={`Skill ${x.name}`}
            onClick={() => void setModel(s.id, { skills: flip(skills, x.name) })}
          />
        </div>
      ))}
      {list.skillsNote ? <p className="ai-note">{list.skillsNote}</p> : null}
      {list.mcp.map((x) => (
        <div className="ai-tog" key={`mcp-${x.name}`}>
          <div>
            <strong>{x.name}</strong>
            <small>{extraNote(x)}</small>
          </div>
          <button
            type="button"
            className={`ai-sw${x.on ? ' is-on' : ''}`}
            role="switch"
            aria-checked={x.on}
            aria-label={`MCP server ${x.name}`}
            onClick={async () => {
              // A server that runs a program needs the shell consent: Moss asks for it first.
              const shell = useAccess.getState().repos[s.repoId]?.shell === true;
              if (!x.on && x.command && !shell && !(await allowAccess(s.repoId, 'shell'))) return;
              await setModel(s.id, { mcp: flip(mcp, x.name) });
            }}
          />
        </div>
      ))}
      {list.mcpNote ? <p className="ai-note">{list.mcpNote}</p> : null}
    </>
  );
}

/**
 * Connect an MCP server: its name, and the command that starts it on this Mac or its address on the
 * web. Moss adds it to `.mcp.json` of the repo (after the consent "write"), then turns it on for
 * this session (a server that runs a program needs the consent "shell" too).
 */
export function McpConnect({ s }: { s: SessionInfo }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<McpSpec['kind']>('command');
  const [name, setName] = useState('');
  const [line, setLine] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const spec: McpSpec =
    kind === 'url'
      ? { kind: 'url', url: line }
      : { kind: 'command', ...(parseCommandLine(line) ?? { command: '', args: [] }) };
  const problem = name || line ? mcpProblem(name.trim(), spec) : null;
  const connect = async () => {
    if (mcpProblem(name.trim(), spec)) return;
    setBusy(true);
    setNote(null);
    try {
      if (!(await ensureWrite(s.repoId))) {
        setNote({ text: `Connecting writes ${MCP_FILE}: it needs Allow changes.`, bad: true });
        return;
      }
      const r = await connectMcp(s.repoId, name.trim(), spec);
      if (!r.ok) {
        setNote({ text: r.message, bad: true });
        return;
      }
      // On for this session too: a server that runs a program needs the shell consent first.
      const shell = useAccess.getState().repos[s.repoId]?.shell === true;
      const canRun = kind === 'url' || shell || (await allowAccess(s.repoId, 'shell'));
      const on = useAi.getState().threads[s.id]?.session.mcp ?? s.mcp ?? [];
      if (canRun) await setModel(s.id, { mcp: [...on, name.trim()] });
      setNote({
        text: canRun
          ? `${name.trim()} is in ${MCP_FILE} and on for this session. Each call of its tools asks you first.`
          : `${name.trim()} is in ${MCP_FILE}. Turn it on above when terminals are allowed.`,
        bad: false,
      });
      setName('');
      setLine('');
    } finally {
      setBusy(false);
    }
  };
  if (!open)
    return (
      <button
        type="button"
        className="ai-lnk"
        data-testid="ai-mcp-open"
        onClick={() => setOpen(true)}
      >
        + Connect an MCP server…
      </button>
    );
  return (
    <form
      className="ai-mcp"
      aria-label="Connect an MCP server"
      onSubmit={(e) => {
        e.preventDefault();
        void connect();
      }}
    >
      <div className="ai-segs is-small" role="tablist" aria-label="Where the server runs">
        {(
          [
            ['command', 'A program on this Mac'],
            ['url', 'A server on the web'],
          ] as const
        ).map(([id, label]) => (
          <button
            type="button"
            key={id}
            role="tab"
            aria-selected={kind === id}
            className={kind === id ? 'is-on' : ''}
            onClick={() => setKind(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <input
        className="ai-field"
        aria-label="Name"
        placeholder="Name, for example github"
        value={name}
        onChange={(e) => setName(e.target.value)}
        data-testid="ai-mcp-name"
      />
      <input
        className="ai-field"
        aria-label={kind === 'url' ? 'Address' : 'Command'}
        placeholder={
          kind === 'url'
            ? 'https://example.com/mcp'
            : 'npx -y @modelcontextprotocol/server-filesystem .'
        }
        value={line}
        onChange={(e) => setLine(e.target.value)}
        spellCheck={false}
        data-testid="ai-mcp-line"
      />
      {problem ? <p className="ai-note">{problem}</p> : null}
      {note ? (
        <p className={`ai-note${note.bad ? ' is-bad' : ''}`} role={note.bad ? 'alert' : 'status'}>
          {note.text}
        </p>
      ) : null}
      <div className="ai-row2">
        <Glint size="sm" onClick={() => setOpen(false)}>
          Close
        </Glint>
        <Glint
          tone="p"
          size="sm"
          type="submit"
          disabled={busy || !name || !line || problem !== null}
          data-testid="ai-mcp-connect"
        >
          {busy ? 'Connecting…' : 'Connect'}
        </Glint>
      </div>
      <p className="ai-note">
        Moss adds it to {MCP_FILE} in the repo. Put no key in the command: a server reads its key
        from the environment of your Mac.
      </p>
    </form>
  );
}

/** "Run commands" and the skills and servers: all off until you turn each on. */
export function Tools({ s }: { s: SessionInfo }) {
  return (
    <>
      <h4>SKILLS AND TOOLS · OFF UNTIL YOU TURN EACH ON</h4>
      <div className="ai-tog">
        <div>
          <strong>Run commands</strong>
          <small>Needs the shell consent. Each command asks you first.</small>
        </div>
        <button
          type="button"
          className={`ai-sw${s.commands ? ' is-on' : ''}`}
          role="switch"
          aria-checked={s.commands}
          aria-label="Run commands"
          onClick={async () => {
            // Commands need the shell consent of the repo: Moss asks for it first.
            const shell = useAccess.getState().repos[s.repoId]?.shell === true;
            if (!s.commands && !shell && !(await allowAccess(s.repoId, 'shell'))) return;
            await setModel(s.id, { commands: !s.commands });
          }}
        />
      </div>
      <ExtraSwitches s={s} />
      <McpConnect s={s} />
      <p className="ai-note">Every tool call still asks you first.</p>
    </>
  );
}

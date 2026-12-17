/**
 * The tools of a session, in the chooser: Run commands, and the skills and the MCP servers that a
 * session can turn on. Each is off until you turn it on, and each use still asks you first.
 */
import { useEffect, useState } from 'react';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import * as k from './kernel.ts';
import type { Extras, SessionInfo } from './model.ts';
import { setModel } from './store.ts';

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
      <p className="ai-note">Every tool call still asks you first.</p>
    </>
  );
}

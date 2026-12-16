/**
 * The two consents of a repo as switches: changes ("write") and terminals ("shell"). They live in the
 * popover of the repo chip (Top.tsx) and in Settings ("This repo"), no more in the top bar.
 *
 * Off, a switch asks the question of Moss in a sheet (Ask.tsx), and the engine then asks in its own
 * dialog. On, a switch asks you first, in place: the end of a consent stops work (a kernel loses its
 * values), so one click never ends it.
 */
import { useState } from 'react';
import { type AccessScope, allowAccess, revokeAccess, useAccess } from '../../kernel/access.ts';
import { Glyph } from '../../ui/icons.tsx';

const ROWS: ReadonlyArray<{
  scope: AccessScope;
  name: string;
  on: string;
  off: string;
  glyph: 'lock' | 'terminal';
  end: { title: string; text: string };
}> = [
  {
    scope: 'write',
    name: 'Changes',
    on: 'Moss can edit files, use the language servers and make commits.',
    off: 'Read only. Allow changes to edit files, use the language servers and make commits.',
    glyph: 'lock',
    end: {
      title: 'End the consent for changes?',
      text: 'The files of this repo become read-only in Moss. Your unsaved changes stay.',
    },
  },
  {
    scope: 'shell',
    name: 'Terminals',
    on: 'Moss can open terminals, run kernels, tests and the debugger.',
    off: 'Terminals are off. Allow terminals to open one, and to run kernels, tests and the debugger.',
    glyph: 'terminal',
    end: {
      title: 'End the consent for terminals?',
      text: 'The terminals, the kernels, the debug runs and the test runs of this repo stop now.',
    },
  },
];

function Switch({ repoId, scope }: { repoId: string; scope: AccessScope }) {
  const row = ROWS.find((r) => r.scope === scope) as (typeof ROWS)[number];
  const on = useAccess((s) => s.repos[repoId]?.[scope] === true);
  const known = useAccess((s) => s.repos[repoId] !== undefined);
  const asking = useAccess((s) => s.asking[repoId] ?? null);
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="moss-access-row" data-testid={`access-row-${scope}`}>
      <span className="moss-access-mark" aria-hidden>
        <Glyph name={row.glyph} size={14} />
      </span>
      <span className="moss-access-text">
        <b>{row.name}</b>
        <small>{on ? row.on : row.off}</small>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={`${row.name} in this repo`}
        className="moss-access-switch"
        disabled={!known || asking !== null}
        onClick={() => (on ? setConfirm((c) => !c) : void allowAccess(repoId, scope))}
        data-testid={on ? `access-${scope}` : `allow-${scope}`}
      >
        <span className="moss-access-knob" aria-hidden />
      </button>
      {confirm ? (
        <div
          className="moss-access-end"
          role="alertdialog"
          aria-labelledby={`end-${scope}-title`}
          aria-describedby={`end-${scope}-text`}
          data-testid={`end-${scope}-sheet`}
        >
          <p id={`end-${scope}-title`}>
            <b>{row.end.title}</b>
          </p>
          <p id={`end-${scope}-text`}>{row.end.text}</p>
          <div>
            <button
              type="button"
              className="moss-btn"
              // biome-ignore lint/a11y/noAutofocus: the focus goes to the safe button of the question
              autoFocus
              onClick={() => setConfirm(false)}
            >
              Keep
            </button>
            <button
              type="button"
              className="moss-btn is-danger"
              onClick={() => {
                setConfirm(false);
                void revokeAccess(repoId, scope);
              }}
              data-testid={`end-${scope}`}
            >
              End
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The consents of a repo: changes and terminals. */
export function AccessSwitches({ repoId }: { repoId: string }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a named group of switches; a fieldset adds a border and a legend
    <div className="moss-access" role="group" aria-label="What Moss may do in this repo">
      <Switch repoId={repoId} scope="write" />
      <Switch repoId={repoId} scope="shell" />
    </div>
  );
}

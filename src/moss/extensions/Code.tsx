/** The code of an extension, on its page in the store: whether it runs here, its settings and its log. */

import { kernel } from '@engine';
import { useCallback, useEffect, useState } from 'react';
import { useWorld } from '../../kernel/world.ts';
import { toast } from '../../ui/toast.ts';
import { useCode } from '../store.ts';
import { restart, runNow } from './answers.ts';
import { useHomes } from './host.ts';
import { allowCode } from './installed.ts';
import type { Installed } from './model.ts';
import { freeHold, holdOf, useLog } from './Status.tsx';
import {
  aboutOf,
  current,
  fieldOf,
  found,
  nameOf,
  parsed,
  type Setting,
  shown,
} from './settings.ts';

/** Whether the code of an extension runs in the project in front, in words. */
function useSay(ext: Installed) {
  const picked = useCode((s) => s.repoId);
  const first = useWorld((s) => s.islands[0]?.repoId ?? null);
  const repoId = picked ?? first;
  const h = useHomes((s) => (repoId ? s.homes[repoId] : undefined));
  const run = h?.exts[ext.id.toLowerCase()];
  const hold = holdOf(h);
  const say = !ext.codeAllowed
    ? { tone: 'off', text: 'Its code does not run: you did not allow it yet.' }
    : hold
      ? { tone: h?.state === 'failed' ? 'failed' : 'off', text: hold.text }
      : run?.state === 'failed'
        ? { tone: 'failed', text: run.error ?? 'It did not start.' }
        : run?.state === 'on'
          ? { tone: 'on', text: 'It runs in this project.' }
          : h?.state === 'on'
            ? { tone: 'off', text: 'It starts when a file or a command needs it.' }
            : { tone: 'off', text: 'It runs when a project is open.' };
  return { repoId, h, run, hold, ...say };
}

/** One line about the code of an extension, for the list of those that you have. */
export function CodeLine({ ext }: { ext: Installed }) {
  const say = useSay(ext);
  if (!ext.enabled) return null;
  return (
    <p className="mh-say">
      <span className={`mh-dot is-${say.tone}`} aria-hidden />
      {say.text}
    </p>
  );
}

export function CodePart({ ext }: { ext: Installed }) {
  const { repoId, h, run, hold, ...say } = useSay(ext);
  const [part, setPart] = useState<'settings' | 'log' | null>(null);
  if (!ext.enabled) return null;
  const turn = (to: typeof part) => setPart((p) => (p === to ? null : to));
  return (
    <>
      <div className="mh-code" data-testid="ext-code">
        <span className={`mh-dot is-${say.tone}`} aria-hidden />
        <p>{say.text}</p>
        {!ext.codeAllowed ? (
          <button
            type="button"
            className="mx-get"
            onClick={() => void allowCode(ext.id).then((ok) => ok && runNow())}
            data-testid="ext-allow"
          >
            Let it run
          </button>
        ) : hold && repoId ? (
          <button type="button" className="mx-get" onClick={() => freeHold(repoId, h)}>
            {hold.button}
          </button>
        ) : run?.state === 'failed' && repoId ? (
          <button type="button" className="mx-quiet" onClick={() => void restart(repoId)}>
            Start again
          </button>
        ) : null}
        {ext.parts.settings ? (
          <button
            type="button"
            className="mx-quiet"
            aria-expanded={part === 'settings'}
            onClick={() => turn('settings')}
            data-testid="ext-settings"
          >
            Settings
          </button>
        ) : null}
        {run ? (
          <button
            type="button"
            className="mx-quiet"
            aria-expanded={part === 'log'}
            onClick={() => turn('log')}
          >
            Log
          </button>
        ) : null}
      </div>
      {part === 'settings' ? <Settings id={ext.id} /> : null}
      {part === 'log' && repoId ? <Log repoId={repoId} id={ext.id} /> : null}
    </>
  );
}

function Log({ repoId, id }: { repoId: string; id: string }) {
  const channels = useLog(repoId, id);
  return (
    <pre className="mh-log">
      {channels.map((c) => c.text).join('\n\n') || 'It wrote nothing yet.'}
    </pre>
  );
}

/** The most settings that show at once: you type to find the rest. */
const SOME = 12;

function Settings({ id }: { id: string }) {
  const [list, setList] = useState<Setting[] | null>(null);
  const [text, setText] = useState('');
  const read = useCallback(
    () =>
      kernel.call<{ settings: Setting[] }>('ext.settings', { id }).then(
        (r) => setList(r.settings),
        () => setList([]),
      ),
    [id],
  );
  useEffect(() => void read(), [read]);
  if (!list) return null;
  const rows = found(list, text);
  const set = async (s: Setting, value: unknown) => {
    try {
      await kernel.call('ext.set', { key: s.key, value });
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    }
    await read();
  };
  return (
    <section className="mh-form" aria-label="Settings" data-testid="ext-form">
      {list.length > SOME ? (
        <input
          className="mh-form-find"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={`Find one of ${list.length} settings`}
          aria-label="Find a setting"
        />
      ) : null}
      {rows.slice(0, SOME).map((s) => (
        <div key={s.key} className="mh-form-row" title={s.key}>
          <div>
            <b>{nameOf(s.key)}</b>
            {s.about ? <p>{aboutOf(s.about)}</p> : null}
          </div>
          <FieldOf s={s} onSet={(v) => void set(s, v)} />
        </div>
      ))}
      {rows.length > SOME ? (
        <p className="mx-sheet-note">{rows.length - SOME} more. Type to find them.</p>
      ) : null}
    </section>
  );
}

function FieldOf({ s, onSet }: { s: Setting; onSet: (value: unknown) => void }) {
  const kind = fieldOf(s);
  const [text, setText] = useState(shown(s));
  const [wrong, setWrong] = useState(false);
  useEffect(() => setText(shown(s)), [s]);
  if (kind === 'switch') {
    const on = current(s) === true;
    return (
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={nameOf(s.key)}
        className={`mx-switch ${on ? 'is-on' : ''}`}
        onClick={() => onSet(!on)}
      />
    );
  }
  if (kind === 'choice')
    return (
      <select
        aria-label={nameOf(s.key)}
        value={shown(s)}
        onChange={(e) => onSet(parsed(s, e.target.value))}
      >
        {shown(s) && !s.values?.includes(shown(s)) ? <option>{shown(s)}</option> : null}
        {s.values?.map((v) => (
          <option key={v} value={v}>
            {v || 'None'}
          </option>
        ))}
      </select>
    );
  const keep = () => {
    if (text === shown(s)) return setWrong(false);
    const v = parsed(s, text);
    setWrong(v === undefined);
    if (v !== undefined) onSet(v);
  };
  return (
    <input
      aria-label={nameOf(s.key)}
      aria-invalid={wrong}
      inputMode={kind === 'number' ? 'decimal' : undefined}
      spellCheck={false}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={keep}
      onKeyDown={(e) => e.key === 'Enter' && keep()}
    />
  );
}

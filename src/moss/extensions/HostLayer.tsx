/**
 * What your extensions show you: their messages at the bottom right, their work while it goes on, and
 * their lists and fields in the place of the palette. Their pages stand beside the editor (Pages.tsx).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { viewOf } from '../docs.ts';
import { useCode } from '../store.ts';
import { closeNote, fitting, type Note, type Quick, type QuickItem, useAsks } from './ask.ts';
import { hostTell, useHomes, type Work, youActed } from './host.ts';
import { ExtPic, glyphFor } from './Icon.tsx';

export function HostLayer({ repoId }: { repoId: string }) {
  const notes = useAsks((s) => s.notes);
  const quick = useAsks((s) => s.quick);
  const work = useHomes((s) => s.homes[repoId]?.work);
  const loud = work?.filter((w) => w.loud) ?? [];
  const modal = notes.find((n) => n.modal);
  const small = notes.filter((n) => !n.modal);
  return (
    <>
      {loud.length || small.length ? (
        <aside
          className="mh-notes"
          aria-label="Messages of your extensions"
          data-testid="ext-notes"
        >
          {loud.slice(-3).map((w) => (
            <Busy key={`${repoId}:${w.id}`} repoId={repoId} work={w} />
          ))}
          {small.slice(-3).map((n) => (
            <NoteCard key={n.key} note={n} />
          ))}
          {small.length > 3 ? (
            <button
              type="button"
              className="mh-note-more"
              onClick={() => {
                for (const n of small) closeNote(n.key, null);
              }}
            >
              Close all {small.length}
            </button>
          ) : null}
        </aside>
      ) : null}
      {modal ? <Asks key={modal.key} note={modal} /> : null}
      {quick?.repoId === repoId ? <QuickBox key={quick.q.id} repoId={repoId} q={quick.q} /> : null}
    </>
  );
}

// ---- Messages ------------------------------------------------------------------------------------------------

/** The time that a message with nothing to choose stays. */
const STAY = 8000;

function NoteCard({ note }: { note: Note }) {
  const [held, setHeld] = useState(false);
  const goes = note.brief || (note.buttons.length === 0 && note.level !== 'error');
  useEffect(() => {
    if (!goes || held) return;
    const t = window.setTimeout(() => closeNote(note.key, null), STAY);
    return () => window.clearTimeout(t);
  }, [goes, held, note.key]);
  return (
    <div
      className={`mh-note is-${note.level}`}
      role={note.level === 'info' ? 'status' : 'alert'}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      data-testid="ext-note"
    >
      <span className="mh-note-mark" aria-hidden>
        <Glyph name={note.level === 'info' ? 'bulb' : 'problems'} size={13} />
      </span>
      <div className="mh-note-text">
        <small>{note.ext ?? 'Moss'}</small>
        <p>{note.text}</p>
        {note.detail ? <p className="is-detail">{note.detail}</p> : null}
        {note.buttons.length ? (
          <div className="mh-note-do">
            {note.buttons.map((b, i) => (
              <button
                key={b}
                type="button"
                className={i === 0 ? 'is-first' : undefined}
                onClick={() => closeNote(note.key, i)}
              >
                {b}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="mh-x"
        aria-label="Close the message"
        onClick={() => closeNote(note.key, null)}
      >
        <Glyph name="close" size={11} />
      </button>
    </div>
  );
}

function Busy({ repoId, work }: { repoId: string; work: Work }) {
  const part = typeof work.percent === 'number' ? Math.min(100, Math.max(0, work.percent)) : null;
  return (
    <div className="mh-note is-busy" role="status" data-testid="ext-work">
      <div className="mh-note-text">
        <small>{work.ext ?? 'Extension'}</small>
        <p>
          <Wait activity="running">{work.title ?? 'Working'}</Wait>
        </p>
        {work.message ? <p className="is-detail">{work.message}</p> : null}
        {part !== null ? (
          <span className="mh-bar">
            <i style={{ transform: `scaleX(${part / 100})` }} />
          </span>
        ) : null}
      </div>
      {work.stop ? (
        <button
          type="button"
          className="mh-x"
          aria-label="Stop"
          title="Stop"
          onClick={() => hostTell(repoId, 'moss/stop', { id: work.id })}
        >
          <Glyph name="stop" size={11} />
        </button>
      ) : null}
    </div>
  );
}

/** A question that waits in the middle of Moss. */
function Asks({ note }: { note: Note }) {
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>('button')?.focus();
    return () => before?.focus?.();
  }, []);
  return (
    <div className="mh-ask-back">
      <div
        ref={box}
        className="mh-ask"
        role="alertdialog"
        aria-modal
        aria-label={note.text}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          closeNote(note.key, null);
        }}
        data-testid="ext-ask"
      >
        <small>{note.ext ?? 'Moss'}</small>
        <b>{note.text}</b>
        {note.detail ? <p>{note.detail}</p> : null}
        <div className="mh-note-do">
          {note.buttons.map((b, i) => (
            <button
              key={b}
              type="button"
              className={i === 0 ? 'is-first' : undefined}
              onClick={() => closeNote(note.key, i)}
            >
              {b}
            </button>
          ))}
          <button type="button" onClick={() => closeNote(note.key, null)}>
            {note.buttons.length ? 'Cancel' : 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---- A list or a field ------------------------------------------------------------------------------------------

/** The most rows on the screen: you type to find the rest. */
const ROWS = 300;

function QuickBox({ repoId, q }: { repoId: string; q: Quick }) {
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const [text, setText] = useState(q.value);
  /** What the extension has of your text: what it sends back late is not a change of it. */
  const known = useRef({ value: q.value, sent: [] as string[] });
  const [at, setAt] = useState<number | null>(null);
  const [on, setOn] = useState<ReadonlySet<number>>(() => pickedOf(q));
  const tell = (event: string, more: Record<string, unknown> = {}) => {
    if (event === 'accept' || event === 'button') youActed(repoId);
    hostTell(repoId, 'moss/quickEvent', { id: q.id, event, ...more });
  };

  // The extension changed the text itself.
  useEffect(() => {
    const k = known.current;
    const late = k.sent.indexOf(q.value);
    if (late >= 0) k.sent = k.sent.slice(late + 1);
    else if (q.value !== k.value) {
      k.sent = [];
      setText(q.value);
    }
    k.value = q.value;
  }, [q.value]);

  // New items have new keys, and tell which ones are chosen.
  const sign = q.items?.map((i) => i.key).join(' ');
  // biome-ignore lint/correctness/useExhaustiveDependencies: only with new items
  useEffect(() => {
    setOn(pickedOf(q));
    setAt(null);
  }, [sign]);

  const rows = useMemo(() => fitting(q, text), [q, text]);
  const real = rows.filter((r) => !r.separator);
  const first = q.many ? undefined : real.find((r) => r.picked && text === q.value);
  const active = real.find((r) => r.key === at) ?? first ?? real[0];
  const activeKey = active?.key;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only with another row in front
  useEffect(() => {
    if (q.kind !== 'pick') return;
    tell('active', { keys: activeKey === undefined ? [] : [activeKey] });
    list.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [activeKey]);

  // The palette that ran the command gives the focus back to the editor: this field takes it after.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it opens
  useEffect(() => {
    const take = () => {
      const el = input.current;
      if (!el || document.activeElement === el) return;
      el.focus({ preventScroll: true });
      if (q.kind === 'input') el.setSelectionRange(...(q.selection ?? [0, el.value.length]));
    };
    take();
    const timers = [60, 160].map((ms) => window.setTimeout(take, ms));
    return () => {
      for (const t of timers) window.clearTimeout(t);
      const id = useCode.getState().active;
      if (id) viewOf(id)?.focus();
    };
  }, []);

  const hide = () => {
    tell('hide');
    useAsks.setState((s) => (s.quick?.q.id === q.id ? { quick: null } : s));
  };
  const type = (value: string) => {
    setText(value);
    setAt(null);
    known.current.sent = [...known.current.sent.slice(-40), value];
    tell('value', { value });
  };
  const flip = (item: QuickItem) => {
    const next = new Set(on);
    if (!next.delete(item.key)) next.add(item.key);
    setOn(next);
    tell('selection', { keys: [...next] });
  };
  const accept = (item = active) => {
    if (!q.enabled) return;
    if (q.kind === 'input') tell('accept', { value: text });
    else tell('accept', { keys: q.many ? [...on] : item ? [item.key] : [], value: text });
  };
  const move = (by: number) => {
    const i = real.findIndex((r) => r.key === activeKey);
    const next = real[(i + by + real.length) % real.length];
    if (next) setAt(next.key);
  };
  const head = q.title || q.steps || q.buttons.length;
  return (
    <div
      className="rumi-palette-back"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !q.stay) hide();
      }}
      data-testid="ext-quick"
    >
      <div
        className="rumi-palette mh-quick"
        role="dialog"
        aria-label={q.title ?? q.placeholder ?? q.prompt ?? q.ext ?? 'Choose'}
      >
        {head ? (
          <div className="mh-quick-head">
            <b>{q.title ?? q.ext}</b>
            {q.step && q.steps ? (
              <small>
                {q.step} of {q.steps}
              </small>
            ) : null}
            <Buttons list={q.buttons} onPress={(button) => tell('button', { button })} />
          </div>
        ) : null}
        <div className="rumi-palette-field">
          <span className="rumi-palette-icon" aria-hidden>
            <Glyph name={q.kind === 'pick' ? 'seek' : 'edit'} size={16} />
          </span>
          <input
            ref={input}
            className="rumi-palette-input"
            type={q.password ? 'password' : 'text'}
            value={text}
            placeholder={q.placeholder ?? (q.kind === 'pick' ? 'Type to find one' : '')}
            readOnly={!q.enabled}
            autoComplete="off"
            spellCheck={false}
            aria-label={q.placeholder ?? q.prompt ?? q.title ?? 'Text'}
            onChange={(e) => type(e.target.value)}
            onKeyDown={(e) => {
              const by = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
              if (e.key === 'Escape') hide();
              else if (e.key === 'Enter' && !e.nativeEvent.isComposing) accept();
              else if (e.key === ' ' && q.many && text === '' && active) flip(active);
              else if (by && q.kind === 'pick') move(by);
              else return;
              e.preventDefault();
              e.stopPropagation();
            }}
            data-testid="ext-quick-input"
          />
          {q.busy ? (
            <span className="mh-quick-busy">
              <Wait activity="reading">Reading</Wait>
            </span>
          ) : null}
          {q.many ? (
            <button type="button" className="mh-ok" onClick={() => accept()}>
              OK, {on.size}
            </button>
          ) : (
            <kbd className="rumi-moss-kbd">esc</kbd>
          )}
        </div>
        {q.kind === 'input' && (q.note || q.prompt) ? (
          <p
            className={`rumi-palette-note ${q.note ? `mh-says is-${q.note.level}` : ''}`}
            role={q.note ? 'alert' : undefined}
          >
            {q.note?.text ?? q.prompt}
          </p>
        ) : null}
        {q.kind === 'pick' ? (
          <ul ref={list} className="rumi-palette-list">
            {real.length === 0 && !q.busy ? <li className="rumi-palette-note">No match.</li> : null}
            {rows.slice(0, ROWS).map((r) => (
              <li key={r.key}>
                {r.separator ? (
                  <span className="mh-quick-cap">{r.label}</span>
                ) : (
                  <Row
                    item={r}
                    many={q.many === true}
                    on={on.has(r.key)}
                    active={r.key === activeKey}
                    onPoint={() => setAt(r.key)}
                    onPress={() => (q.many ? flip(r) : accept(r))}
                    onButton={(button) => tell('button', { button, key: r.key })}
                  />
                )}
              </li>
            ))}
            {rows.length > ROWS ? (
              <li className="rumi-palette-note">{rows.length - ROWS} more. Type to find them.</li>
            ) : null}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

const pickedOf = (q: Quick): Set<number> =>
  new Set(q.many ? q.items?.filter((i) => i.picked && !i.separator).map((i) => i.key) : []);

function Row({
  item,
  many,
  on,
  active,
  onPoint,
  onPress,
  onButton,
}: {
  item: QuickItem;
  many: boolean;
  on: boolean;
  active: boolean;
  onPoint: () => void;
  onPress: () => void;
  onButton: (n: number) => void;
}) {
  return (
    <div className={`mh-quick-row ${active ? 'is-active' : ''}`}>
      <button
        type="button"
        className={`rumi-palette-item ${active ? 'is-active' : ''}`}
        aria-pressed={many ? on : undefined}
        aria-current={active ? 'true' : undefined}
        tabIndex={-1}
        onMouseMove={active ? undefined : onPoint}
        onClick={onPress}
      >
        {many ? (
          <span className={`mh-tick ${on ? 'is-on' : ''}`} aria-hidden>
            {on ? <Glyph name="check" size={10} /> : null}
          </span>
        ) : null}
        <ExtPic icon={item.icon} size={14} />
        <span className="mh-quick-words">
          <span>
            {item.label}
            {item.description ? <small>{item.description}</small> : null}
          </span>
          {item.detail ? <small>{item.detail}</small> : null}
        </span>
      </button>
      {item.buttons?.length ? <Buttons list={item.buttons} onPress={onButton} /> : null}
    </div>
  );
}

/** The small buttons of a list, or of a row in it: their place is their name. */
function Buttons({ list, onPress }: { list: Quick['buttons']; onPress: (n: number) => void }) {
  return (
    <span className="mh-quick-do">
      {list.map((b, i) => {
        const words = b.tooltip || b.icon?.id?.replaceAll('-', ' ') || 'More';
        return (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: the place is what the extension hears
            key={i}
            type="button"
            className="mh-x"
            aria-label={words}
            title={words}
            // The field keeps the focus.
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => onPress(i)}
          >
            <ExtPic icon={b.icon} size={13} />
            {b.icon?.data || glyphFor(b.icon?.id) ? null : words}
          </button>
        );
      })}
    </span>
  );
}

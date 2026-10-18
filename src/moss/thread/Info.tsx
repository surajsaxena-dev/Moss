/**
 * The ⓘ of a tool: a small button next to the name of a tool (Orbit, Reach,
 * River, Made from, Loom, Blueprint, Test lanes, Gauge). A click opens its
 * card: what the tool does, where it is, how to use it in a few numbered
 * steps, and its keys (toolInfo.ts).
 *
 * - The card stands over the room, next to its button, above it when there
 *   is no room below. It follows the button when the window changes size.
 * - Escape, a click out of the card or a second click on ⓘ closes it; the
 *   focus goes back to ⓘ.
 * - The card takes the colors of the room in front (it lives in the frame).
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TOOLS } from './art.tsx';
import { Keycaps } from './parts.tsx';
import { toolInfo } from './toolInfo.ts';

const CARD_W = 300;
const GAP = 8;

/** The place of the card for a button: below it, or above it when there is no room below. */
export function cardPlace(
  button: { left: number; top: number; right: number; bottom: number },
  card: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number; above: boolean } {
  const center = (button.left + button.right) / 2;
  const left = Math.round(
    Math.min(Math.max(GAP, center - card.width / 2), view.width - card.width - GAP),
  );
  const below = button.bottom + GAP;
  const above = button.top - GAP - card.height;
  const fitsBelow = below + card.height <= view.height - GAP;
  const up = !fitsBelow && above >= GAP;
  return { left, top: Math.round(up ? above : Math.max(GAP, below)), above: up };
}

export function InfoButton({ tool, className = '' }: { tool: string; className?: string }) {
  const info = toolInfo(tool);
  const def = TOOLS.find((t) => t.id === tool);
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<Element | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number; above: boolean } | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const id = useId();

  // The card lives in the frame of the room, so it has its colors, and it stands next to ⓘ.
  useLayoutEffect(() => {
    if (!open) return;
    const b = button.current;
    if (!b) return;
    setHost(b.closest('.tw') ?? b.closest('.rumi-moss') ?? document.body);
    const put = () => {
      const r = b.getBoundingClientRect();
      const c = card.current;
      setPlace(
        cardPlace(
          r,
          { width: c?.offsetWidth ?? CARD_W, height: c?.offsetHeight ?? 240 },
          { width: window.innerWidth, height: window.innerHeight },
        ),
      );
    };
    put();
    // Once the card has its size, it takes its place again (above, when it does not fit below).
    const frame = requestAnimationFrame(put);
    window.addEventListener('resize', put);
    window.addEventListener('scroll', put, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', put);
      window.removeEventListener('scroll', put, true);
    };
  }, [open]);

  // Escape or a click out of the card closes it; the focus goes back to ⓘ.
  useEffect(() => {
    if (!open) return;
    card.current?.focus();
    const close = (back: boolean) => {
      setOpen(false);
      if (back) button.current?.focus();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (card.current?.contains(t) || button.current?.contains(t)) return;
      close(false);
    };
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', down, true);
    return () => {
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('pointerdown', down, true);
    };
  }, [open]);

  if (!info || !def) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`tw-info ${open ? 'is-open' : ''} ${className}`}
        aria-label={`About ${def.name}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={`About ${def.name}`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        data-testid={`tw-info-${tool}`}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
          <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.3" />
          <path d="M8 7.2v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="8" cy="4.9" r="0.95" fill="currentColor" />
        </svg>
      </button>
      {open && host
        ? createPortal(
            <div
              ref={card}
              id={id}
              className={`tw-info-card ${place?.above ? 'is-above' : ''}`}
              role="dialog"
              aria-label={`About ${def.name}`}
              tabIndex={-1}
              style={place ? { left: place.left, top: place.top } : { visibility: 'hidden' }}
              data-testid={`tw-info-card-${tool}`}
            >
              <header className="tw-info-head">
                <svg
                  className="tw-info-art"
                  width="48"
                  height="30"
                  viewBox="0 0 64 40"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  aria-hidden
                >
                  {def.art}
                </svg>
                <span className="tw-cap">
                  <b>{def.name}</b>
                </span>
              </header>
              <p className="tw-info-what">{info.what}</p>
              <p className="tw-info-where">{info.where}</p>
              <p className="tw-info-label">How to use it</p>
              <ol className="tw-info-steps">
                {info.how.map((step, i) => (
                  <li key={step}>
                    <span className="tw-info-n" aria-hidden>
                      {i + 1}
                    </span>
                    {step}
                  </li>
                ))}
              </ol>
              {info.format ? (
                // Pulse: the format of its files, as an example and a few notes.
                <div className="tw-info-format">
                  <pre className="tw-info-example">{info.format.example.join('\n')}</pre>
                  {info.format.notes.map((n) => (
                    <p key={n} className="tw-info-where">
                      {n}
                    </p>
                  ))}
                </div>
              ) : null}
              {info.keys.length > 0 ? (
                <div className="tw-info-keys">
                  <Keycaps keys={info.keys} />
                </div>
              ) : null}
            </div>,
            host,
          )
        : null}
    </>
  );
}

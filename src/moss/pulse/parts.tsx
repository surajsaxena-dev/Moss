/**
 * The small parts of Pulse that the request page, the sheet and the room
 * share: its icons, the switch of the places, the address with the values of
 * the place as small glosses and its host as a strong part, a secret as a
 * masked chip, the status of an answer, the picks of the checks and the line
 * of the hosts that you allowed for the repo.
 */

import { Fragment, type ReactNode, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import type { CheckResult } from './checks.ts';
import { HIDDEN, partsOf } from './format.ts';
import { endHost, endingKey, type HostInfo, useHosts, useHostsOf, WORDS } from './net.ts';
import { setPlace, usePulse } from './run.ts';

const ICONS: Record<string, ReactNode> = {
  globe: (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M2.4 8h11.2M8 2.4c1.7 1.6 2.6 3.5 2.6 5.6S9.7 12 8 13.6M8 2.4C6.3 4 5.4 5.9 5.4 8s.9 4 2.6 5.6" />
    </>
  ),
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </>
  ),
  arrow: <path d="M3 8h9.5M9 4.5 12.5 8 9 11.5" />,
  check: <path d="m3.5 8.4 2.9 2.9 6.1-6.6" />,
  x: <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />,
  chev: <path d="m6 4 4 4-4 4" />,
  down: <path d="m4 6 4 4 4-4" />,
  diff: (
    <>
      <path d="M5 2.5v7M2 6h6M10 13.5h4" />
      <circle cx="12" cy="5" r="2" />
    </>
  ),
  clock: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2 1.3" />
    </>
  ),
  image: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="1.6" />
      <circle cx="6" cy="6.5" r="1.2" />
      <path d="m3 12 3.4-3.4 2.4 2.4 1.6-1.6 2.6 2.6" />
    </>
  ),
  history: (
    <>
      <path d="M2.9 8.6A5.2 5.2 0 1 0 4.4 4.4" />
      <path d="M2.6 2.6v2.6h2.6" />
      <path d="M8 5.4V8l1.9 1.2" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <path d="m10 10 3.5 3.5" />
    </>
  ),
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  /** The mark of Pulse: a thread that goes out and comes back. */
  pulse: (
    <>
      <circle cx="3.3" cy="4.8" r="1.6" />
      <path d="M4.9 4.8h6.3a3.2 3.2 0 0 1 0 6.4H4.6" />
      <circle cx="3.4" cy="11.2" r="1.6" fill="currentColor" stroke="none" />
    </>
  ),
};

/** An icon of Pulse, on a grid of 16. Each one is decorative: its text says what it is. */
export function PIcon({
  name,
  size = 12,
  stroke = 1.4,
}: {
  name: string;
  size?: number;
  stroke?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="pl-icon"
    >
      {ICONS[name]}
    </svg>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="pl-kbd">{children}</kbd>;
}

/** A caption: mono capitals. "<b>Answer</b> · JSON". */
export function Cap({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <span className={`pl-cap ${className}`}>{children}</span>;
}

/** The method of a request: small mono capitals in the hue. */
export function Method({ method }: { method: string | null }) {
  return <span className="pl-meth">{method ?? '–'}</span>;
}

/** A secret of the Rumi vault: never shown, a masked chip with a dashed edge (it lives outside the repo). */
export function SecretChip({
  name,
  prefix = false,
  dots = true,
}: {
  name: string;
  prefix?: boolean;
  dots?: boolean;
}) {
  return (
    <span
      className="pl-secret"
      title={`The secret ${name} of the vault. Moss never sees its value.`}
    >
      <PIcon name="lock" size={11} stroke={1.5} />
      <span>{prefix ? `secret:${name}` : name}</span>
      {dots ? (
        <span className="pl-secret-dots" aria-hidden>
          ••••••
        </span>
      ) : null}
    </span>
  );
}

/** A value of the place: the value, with its name as a small gloss above it. */
export function ValueGloss({ name, value }: { name: string; value: string | null }) {
  return (
    <span
      className={`pl-val ${value === null ? 'is-missing' : ''}`}
      title={`{{${name}}} from the place`}
    >
      <i>{name}</i>
      {value ?? `{{${name}}}`}
    </span>
  );
}

/**
 * The host of an address with the values of a place, as the URL parser reads
 * it ("api.shop.dev", "xn--…" for a name with other letters), or null.
 */
export function hostOfAddress(url: string, values: ReadonlyMap<string, string>): string | null {
  let text = '';
  for (const p of partsOf(url, values)) {
    if (p.kind === 'text') text += p.text;
    else if (p.kind === 'value') {
      if (p.value === null) return null;
      text += p.value;
    } else text += 'x';
  }
  if (HIDDEN.test(text)) return null;
  try {
    const u = new URL(text.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : null;
  } catch {
    return null;
  }
}

/**
 * The address of a request with the values of a place, and the host that it
 * goes to as its own strong part: GET  https://api.shop.dev/orders/1042  → api.shop.dev
 */
export function Address({
  method,
  url,
  values,
  size = 'big',
}: {
  method: string | null;
  url: string;
  values: ReadonlyMap<string, string>;
  size?: 'big' | 'small';
}) {
  const host = hostOfAddress(url, values);
  return (
    <span className={`pl-addr is-${size}`}>
      <Method method={method} />
      <span className="pl-url">
        {partsOf(url, values).map((p, i) =>
          p.kind === 'text' ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <Fragment key={i}>{p.text}</Fragment>
          ) : p.kind === 'value' ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <ValueGloss key={i} name={p.name} value={p.value} />
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <SecretChip key={i} name={p.name} />
          ),
        )}
      </span>
      {host ? (
        <span className="pl-addr-host" title={`The request goes to ${host}`}>
          <PIcon name="arrow" size={11} />
          <span className="pl-addr-hostname">{host}</span>
        </span>
      ) : null}
    </span>
  );
}

/** The headers of a request as one quiet line: a secret is a masked chip. */
export function HeadersLine({
  headers,
  values,
  plain = false,
}: {
  headers: ReadonlyArray<{ name: string; value: string }>;
  values: ReadonlyMap<string, string>;
  /**
   * The headers of an answer: plain text. A server writes them, so a
   * "{{name}}" in them never gets a value and never shows as a secret.
   */
  plain?: boolean;
}) {
  if (headers.length === 0) return null;
  return (
    <span className="pl-hdrs">
      {headers.map((h, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two headers can have one name
        <span key={i}>
          <b>{h.name}</b>
          {plain ? h.value : null}
          {(plain ? [] : partsOf(h.value, values)).map((p, j) =>
            p.kind === 'text' ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a value keep their order
              <Fragment key={j}>{p.text}</Fragment>
            ) : p.kind === 'value' ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a value keep their order
              <Fragment key={j}>{p.value ?? `{{${p.name}}}`}</Fragment>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a value keep their order
              <SecretChip key={j} name={p.name} />
            ),
          )}
        </span>
      ))}
    </span>
  );
}

/** 200 OK, 201 Created: the code in the color of its class, the word quiet. */
export function StatusWord({
  status,
  text,
  size = 'md',
}: {
  status: number;
  text: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const tone = status < 300 ? 'ok' : status < 500 ? 'warn' : 'bad';
  return (
    <span className={`pl-status is-${size}`}>
      <span className={`pl-code is-${tone}`}>{status}</span>
      {text ? <span className="pl-word">{text}</span> : null}
    </span>
  );
}

/** The pick of a check: a ring before it runs, the fill of the hue when it passes, red when it fails. */
export function CheckPick({
  n,
  state,
  small = false,
}: {
  n: number;
  state: 'ring' | 'ok' | 'bad';
  small?: boolean;
}) {
  return (
    <span className={`pl-pick is-${state} ${small ? 'is-small' : ''}`} aria-hidden>
      {n}
    </span>
  );
}

/** What a check found: "✓ 200", or "× got 47.70 · wanted 42.80". */
export function Got({ result }: { result: CheckResult }) {
  if (result.problem) return <span className="pl-got is-problem">{result.problem}</span>;
  if (result.ok)
    return (
      <span className="pl-got is-ok">
        <PIcon name="check" size={12} stroke={1.8} />
        {result.got}
      </span>
    );
  return (
    <span className="pl-got is-bad">
      <PIcon name="x" size={11} stroke={1.8} />
      got {result.got}
      {result.want ? <span className="pl-want">· wanted {result.want}</span> : null}
    </span>
  );
}

/**
 * The switch of the places of a repo: local · staging. The choice stays for
 * the repo. It rests while a set of the repo runs (its place stays). With no
 * "local" place, Pulse picks none by itself: the switch asks you to pick one.
 */
export function PlaceSwitch({ repoId }: { repoId: string }) {
  const places = usePulse((s) => s.places[repoId]);
  const place = usePulse((s) => s.place[repoId] ?? null);
  const running = usePulse((s) =>
    Object.values(s.sets).some((r) => r.repoId === repoId && r.running),
  );
  if (!places || places.length === 0) return null;
  return (
    <span className="pl-placewrap">
      {place === null ? (
        <span className="pl-pickplace" data-testid="pulse-pick-place">
          Pick a place
        </span>
      ) : null}
      <span
        className={`pl-places ${running ? 'is-still' : ''}`}
        title={running ? 'The place stays while the set runs' : 'The place of the values'}
      >
        {places.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={p === place}
            className={p === place ? 'is-on' : ''}
            onClick={() => setPlace(repoId, p)}
            disabled={running}
            title={running ? undefined : `Take the values from ${p}.values`}
            data-testid={`pulse-place-${p}`}
          >
            {p}
          </button>
        ))}
      </span>
    </span>
  );
}

/** A host for people: "localhost:8080", "api.shop.dev" (the origin is in its title). */
export function hostName(h: HostInfo): string {
  try {
    return new URL(h.host).host;
  } catch {
    return h.label;
  }
}

/** One host that you allowed for a repo, with its End: Rumi asks first. */
function HostItem({ host, repoId }: { host: HostInfo; repoId: string }) {
  const ending = useHosts((s) => s.ending === endingKey(repoId, host.host));
  return (
    <span className="pl-host">
      <PIcon name="globe" size={12} />
      <span className="pl-mono" title={host.host}>
        {hostName(host)}
      </span>
      <button
        type="button"
        className="pl-end"
        disabled={ending}
        onClick={() => void endHost(host.host, repoId)}
        title={`End the web requests of Moss to ${hostName(host)} for this repo. Moss asks you first.`}
        aria-label={`End the web requests to ${hostName(host)}`}
        data-testid={`pulse-end-${hostName(host)}`}
      >
        {ending ? <Wait activity="signin">{WORDS.waiting}</Wait> : 'End'}
      </button>
    </span>
  );
}

/** The hosts that you allowed for a repo, as one quiet line, each with its End. */
export function HostsLine({
  repoId,
  label = 'Hosts you allowed',
}: {
  repoId: string;
  label?: string;
}) {
  const hosts = useHostsOf(repoId);
  const support = useHosts((s) => s.support);
  if (support === 'old')
    return (
      <span className="pl-hosts">
        <Cap>{WORDS.old}</Cap>
      </span>
    );
  if (!hosts) return null;
  return (
    <span className="pl-hosts" data-testid="pulse-hosts">
      <Cap>{label}</Cap>
      {hosts.length === 0 ? (
        <span className="pl-hosts-none">None yet. Moss asks once for each host of this repo.</span>
      ) : null}
      {hosts.map((h) => (
        <HostItem key={h.host} host={h} repoId={repoId} />
      ))}
    </span>
  );
}

/** A button of Pulse with its keys. */
export function PButton({
  children,
  keys,
  onClick,
  lit = false,
  plain = false,
  disabled = false,
  title,
  testId,
}: {
  children: ReactNode;
  keys?: string;
  onClick(): void;
  lit?: boolean;
  plain?: boolean;
  disabled?: boolean;
  title?: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      className={`pl-btn ${lit ? 'is-lit' : ''} ${plain ? 'is-plain' : ''}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
      data-testid={testId}
    >
      {children}
      {keys ? <Kbd>{keys}</Kbd> : null}
    </button>
  );
}

/** A small state that a person can open and close, for the headers of an answer. */
export function useToggle(start = false): [boolean, () => void] {
  const [on, setOn] = useState(start);
  return [on, () => setOn((v) => !v)];
}

/**
 * The line of a request, to change where it stands: the method is a menu,
 * and a click on the address makes it a field. The page of a request and the
 * sheet of a pasted cURL use the same two.
 *
 * In the page, Send sends the line as you typed it (a try); the file keeps
 * its own line until you save (LineFoot).
 */
import { useRef, useState } from 'react';
import { partsOf } from '../format.ts';
import { usePulseUi } from '../front.ts';
import type { RequestInfo } from '../repo.ts';
import { saveEdit, sendShown } from './act.ts';
import { applyOps, type LineDraft, lineOps, lineText, shownLine } from './edits.ts';
import { Ico } from './icons.tsx';
import { patchPage, usePage } from './state.ts';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/** The address of a request: its values as soft chips, its secrets as masked chips, the query quiet. */
export function AddressText({ url, values }: { url: string; values: ReadonlyMap<string, string> }) {
  const parts = partsOf(url, values);
  let inQuery = false;
  return (
    <>
      {parts.map((p, i) => {
        if (p.kind === 'value')
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <span key={i} className="pr-vc" title={p.value ?? 'No value in this place'}>
              {`{{${p.name}}}`}
            </span>
          );
        if (p.kind === 'secret')
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <span key={i} className="pr-sec">
              <Ico name="lock" size={11} />
              {p.name}
            </span>
          );
        const q = p.text.indexOf('?');
        if (inQuery || q < 0)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
            <span key={i} className={inQuery ? 'pr-q' : ''}>
              {p.text}
            </span>
          );
        inQuery = true;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an address keep their order
          <span key={i}>
            {p.text.slice(0, q)}
            <span className="pr-q">{p.text.slice(q)}</span>
          </span>
        );
      })}
    </>
  );
}

/** The method, with the others behind it. */
export function MethodPick({
  method,
  onPick,
}: {
  method: string;
  onPick: (method: string) => void;
}) {
  return (
    <span className="pr-mth is-pick">
      {method}
      <select
        aria-label="Method"
        title="Change the method"
        value={method}
        onChange={(e) => onPick(e.target.value)}
        data-testid="pulse-method"
      >
        {(METHODS.includes(method) ? METHODS : [method, ...METHODS]).map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </select>
    </span>
  );
}

/**
 * The address. A click opens it as text, with the names of its values and
 * secrets; Return sends it, Esc puts back the text from before. A cURL that
 * you paste here opens as one.
 */
export function AddressField({
  url,
  values,
  onChange,
  onSend,
  onCurl,
}: {
  url: string;
  values: ReadonlyMap<string, string>;
  onChange: (url: string) => void;
  onSend: () => void;
  onCurl: (text: string) => void;
}) {
  // The field shows what you type, also when the address reads another way (a secret becomes its name).
  const [typing, setTyping] = useState<{ text: string; before: string } | null>(null);
  const back = useRef(false);
  if (!typing)
    return (
      <button
        // Esc gives the focus back to the address.
        ref={(el) => {
          if (el && back.current) el.focus();
          back.current = false;
        }}
        type="button"
        className="pr-adr"
        title={url ? `${url}\nClick to change it` : 'Write the address'}
        aria-label={`Address ${url}`}
        onClick={() => setTyping({ text: url, before: url })}
        data-testid="pulse-address"
      >
        {url ? (
          <AddressText url={url} values={values} />
        ) : (
          <span className="pr-q">https://api.example.com/items</span>
        )}
      </button>
    );
  return (
    <input
      // The click on the address asks for the field.
      // biome-ignore lint/a11y/noAutofocus: the field takes the place of the button that had the focus
      autoFocus
      className="pr-adr is-field"
      value={typing.text}
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="off"
      placeholder="https://api.example.com/items"
      aria-label="Address"
      onChange={(e) => {
        setTyping({ ...typing, text: e.target.value });
        onChange(e.target.value);
      }}
      onPaste={(e) => {
        const text = e.clipboardData.getData('text');
        if (!/^\s*curl(\.exe)?\s/i.test(text)) return;
        e.preventDefault();
        setTyping(null);
        onCurl(text);
      }}
      onBlur={() => setTyping(null)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          onSend();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onChange(typing.before);
          back.current = true;
          setTyping(null);
        }
      }}
      data-testid="pulse-address-field"
    />
  );
}

/** The method and the address of a request in its page. */
export function RequestLine({
  repoId,
  info,
  values,
}: {
  repoId: string;
  info: RequestInfo;
  values: ReadonlyMap<string, string>;
}) {
  const draft = usePage(repoId, info.path).line;
  const now = shownLine(info.doc, draft);
  const set = (next: Partial<LineDraft>) =>
    patchPage(repoId, info.path, { line: { ...now, ...next, was: lineText(info.doc) } });
  return (
    <>
      <MethodPick method={now.method} onPick={(method) => set({ method })} />
      <AddressField
        key={info.path}
        url={now.url}
        values={values}
        onChange={(url) => set({ url })}
        onSend={() => void sendShown(repoId, info.path)}
        onCurl={(text) => usePulseUi.setState({ curl: true, curlText: text })}
      />
    </>
  );
}

/** Under a line that you changed: what the file says, and the way to keep the new one. */
export function LineFoot({ repoId, info }: { repoId: string; info: RequestInfo }) {
  const draft = usePage(repoId, info.path).line;
  const ops = lineOps(info.doc, draft);
  if (ops.length === 0) return null;
  const drop = () => patchPage(repoId, info.path, { line: null });
  return (
    <div className="pr-lfoot" data-testid="pulse-line-foot">
      <span className="pr-dirty" aria-hidden />
      <span className="pr-lwas" title={lineText(info.doc)}>
        Send tries this one. The file keeps <span className="pr-mono">{lineText(info.doc)}</span>
      </span>
      <span className="pr-sp">
        <button type="button" className="pr-btn is-ghost is-sm" onClick={drop}>
          <Ico name="restore" size={11} />
          Put it back
        </button>
        <button
          type="button"
          className="pr-btn is-sm is-pri"
          onClick={() =>
            void saveEdit(repoId, info.path, (t) => applyOps(t, ops)).then((ok) => ok && drop())
          }
          data-testid="pulse-line-save"
        >
          Save to the file
        </button>
      </span>
    </div>
  );
}

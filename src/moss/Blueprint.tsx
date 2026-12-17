/**
 * Blueprint: a side view of Soul and Gusto (⌘7 in Gusto). It shows the type
 * at the caret (a class, an interface, an enum, a record or a struct), or
 * the module when the caret is in no type: its kind and its place, how
 * often it and each member are used, the tests of each method or function,
 * and the files that use it. A click on a member goes to it; a click on a
 * file opens it.
 *
 * - The members and the uses come from the language server of this
 *   computer for the file, through the code sense of reach.ts. The numbers
 *   load one by one, for each version of the text.
 * - The tests: a Java class has the test classes of the Java model; another
 *   file has the test files with the same name ("orders.test.ts",
 *   "test_orders.py", "orders_test.go"). A dot for each test, in the color
 *   of its last run in the test lanes.
 * - Without a language server, Blueprint shows a plain note.
 */

import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { NeedsConsent } from './bar/Needs.tsx';
import { BlueprintDrop } from './blueprint/Drop.tsx';
import { FileBlueprint, MultiBlueprint } from './blueprint/FileBlueprint.tsx';
import { type BlueprintMode, useBlueprintMode } from './blueprint/mode.ts';
import { useDev } from './devtools.ts';
import { openFile, stateOf } from './docs.ts';
import { languageOfPath, serverName, useCaret } from './Editor.tsx';
import {
  familyOf,
  firstType,
  type Member,
  membersOf,
  moduleMembers,
  packageOf,
  type SymbolNode,
  type TestMark,
  typeAt,
  typeWords,
} from './gustomodel.ts';
import { ideDef } from './ides.ts';
import { languageLabel } from './langtable.ts';
import { GetButtons, type GetOffer } from './languages/Get.tsx';
import { useLsp } from './lsp.ts';
import { Paper } from './Paper.tsx';
import { configsOf, runConfig } from './RunCapsule.tsx';
import {
  classTests,
  methodTests,
  type RefPlace,
  senseSymbols,
  senseUses,
  useSense,
  wantSymbols,
  wantUses,
} from './reach.ts';
import { type CodeTab, useCode } from './store.ts';

const KIND_LETTER: Record<Member['kind'], string> = {
  field: 'f',
  constructor: 'c',
  method: 'm',
  function: 'ƒ',
  variable: 'v',
  type: 'T',
};
const MAX_DOTS = 6;

/** The plain note of Blueprint when it has nothing to show, the consent that it needs, and what it offers to get. */
export function useNote(
  repoId: string,
  tab: CodeTab | null,
): { text: string; consent: 'write' | 'shell' | null; get?: GetOffer } | null {
  const lang = tab ? languageOfPath(tab.path) : null;
  const status = useLsp((s) => s.status[repoId]?.find((l) => l.language === lang));
  const open = useLsp((s) => (tab ? s.open[tab.id] : undefined));
  const why = useLsp((s) => (tab ? s.why[tab.id] : undefined));
  const note = (text: string, consent: 'write' | 'shell' | null = null, get?: GetOffer) => ({
    text,
    consent,
    ...(get ? { get } : {}),
  });
  if (!tab)
    return note('Open a file of code. Blueprint shows the class or the module at the caret.');
  if (!lang)
    return note(
      'Blueprint shows the classes and the functions of a file of code. This kind of file has no language server.',
    );
  if (open) return null;
  const java = lang === 'java';
  if (status && !status.server) {
    const offer = status.install;
    const words = java
      ? 'the Java language server'
      : `a language server for ${languageLabel(lang)}`;
    if (offer)
      return note(
        `Blueprint needs ${words}. Moss can get it for you: ${offer.sizeMB} MB, from the publisher.`,
        null,
        { id: offer.id, label: offer.label, button: `Get it · ${offer.sizeMB} MB`, language: lang },
      );
    return note(
      `Blueprint needs ${words} on this computer.${status.hint ? ` Install it with: ${status.hint}` : ''}`,
    );
  }
  if (status?.runtime) {
    const need = status.runtime.offer;
    return note(
      `The language server needs Java ${status.runtime.min} or later. ${
        status.runtime.have
          ? `This computer has Java ${status.runtime.have}.`
          : 'No Java is on this computer.'
      }${need ? ` Moss can get Java ${status.runtime.min} for the server only: ${need.sizeMB} MB.` : ''}`,
      null,
      need
        ? {
            id: need.id,
            label: need.label,
            button: `Get Java ${status.runtime.min}`,
            language: lang,
          }
        : undefined,
    );
  }
  if (status?.needs === 'write')
    return note('Allow changes for this repo. Then the language server reads its files.', 'write');
  if (status?.needs === 'shell')
    return note(
      `Allow terminals for this repo. ${serverName(status.label) ?? 'The language server'} can run code of the repo.`,
      'shell',
    );
  if (status?.state === 'failed')
    return note(
      `${serverName(status.label) ?? 'The language server'} stopped. ${status.message ?? ''}`.trim(),
    );
  if (why) return note(why);
  return note(
    java
      ? 'The Java language server starts. This can take a minute.'
      : `${serverName(status?.label) ?? 'The language server'} starts…`,
  );
}

/** "4 uses", "1 use", or a wait mark while the number loads. */
function usesWords(refs: RefPlace[] | null): string {
  if (!refs) return '…';
  return `${refs.length} ${refs.length === 1 ? 'use' : 'uses'}`;
}

function Dots({ marks }: { marks: TestMark[] }) {
  if (marks.length === 0) return null;
  const failed = marks.filter((m) => m === 'failed').length;
  const passed = marks.filter((m) => m === 'passed').length;
  const label = `${marks.length} ${marks.length === 1 ? 'test' : 'tests'}: ${passed} passed${failed ? `, ${failed} failed` : ''}`;
  return (
    <span className="gusto-dots" role="img" aria-label={label} title={label}>
      {marks.slice(0, MAX_DOTS).map((m, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the dots have no other identity
        <i key={i} className={`gusto-dot is-${m}`} />
      ))}
      {marks.length > MAX_DOTS ? (
        <span className="gusto-dots-more">+{marks.length - MAX_DOTS}</span>
      ) : null}
    </span>
  );
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** What Blueprint shows: a type, or the module (the file) when the caret is in no type. */
export interface Shown {
  tab: CodeTab;
  fresh: boolean;
  /** The type, or null for the module. */
  type: SymbolNode | null;
  name: string;
  words: string;
  place: string;
  lines: number;
  /** The place of the name, to go to it and to ask for its uses (a type only). */
  at: { line: number; character: number } | null;
  members: Member[];
  /** The key of the member at the caret. */
  here: string | null;
  /** The files that use it: the type, or any member of the module. Null while they load. */
  usedBy: Array<{ path: string; line: number }> | null;
  tests: Array<{ mark: TestMark }>;
}

/**
 * The model of Blueprint for the file in front: its note when it has
 * nothing to show, or what it shows (a type, or the module), "wait" while
 * the symbols load, "failed", or "none" for a file with no class and no
 * function. It asks for the symbols and the uses that it needs. The look
 * Threadwork shows the same model in its own panels (thread/Blueprint.tsx).
 */
export function useBlueprintModel(repoId: string): {
  tab: CodeTab | null;
  gusto: boolean;
  note: ReturnType<typeof useNote>;
  shown: Shown | 'none' | 'wait' | 'failed' | null;
} {
  const tab = useCode(
    (s) => s.tabs.find((t) => t.id === s.groupActive[s.focus] && t.repoId === repoId) ?? null,
  );
  const focus = useCode((s) => s.focus);
  const gusto = useCode((s) => ideDef(s.ide).flavor === 'java');
  const caretLine = useCaret((s) => s.pos[focus].line);
  const typedAt = useCaret((s) => s.typedAt);
  const rev = useSense((s) => s.rev);
  const lanes = useDev((s) => s.lanes[repoId]);
  const java = useDev((s) => s.java[repoId]);
  const note = useNote(repoId, tab);

  // Read the symbols again after a change (the request waits until the text stays).
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the text, of the sense or of the server reads the symbols again
  useEffect(() => {
    if (tab && !note) wantSymbols(tab);
  }, [tab, note, typedAt, rev]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev, lanes and java tell that the sense, the tests or the model changed
  const shown = useMemo((): Shown | 'none' | 'wait' | 'failed' | null => {
    if (!tab || note) return null;
    const sense = senseSymbols(tab.id);
    const state = stateOf(tab.id);
    if (!sense.tree || !state) return sense.failed ? 'failed' : 'wait';
    const tree = sense.tree;
    const doc = state.doc;
    const line0 = caretLine - 1;
    const fam = familyOf(tab.path);
    const type = typeAt(tree, line0) ?? (fam === 'java' ? firstType(tree) : null);
    const containing = (list: Member[]) =>
      list
        .filter(
          (m) =>
            m.kind !== 'field' &&
            m.kind !== 'variable' &&
            m.startLine <= line0 &&
            m.endLine >= line0,
        )
        .at(-1)?.key ?? null;
    if (type) {
      const members = membersOf(type, tree);
      const nameLine = Math.min(doc.lines, type.selection.start.line + 1);
      const declaration = doc.line(nameLine).text.slice(0, type.selection.start.character);
      const refs = senseUses(tab.id, `${type.name}#type`).refs;
      const usedBy = new Map<string, number>();
      for (const r of refs ?? [])
        if (r.path && r.path !== tab.path && !usedBy.has(r.path)) usedBy.set(r.path, r.line);
      return {
        tab,
        fresh: sense.fresh,
        type,
        name: type.name,
        words: typeWords(declaration, type.kind),
        place:
          fam === 'java'
            ? (packageOf(tree, doc.sliceString(0, 20_000)) ?? 'default package')
            : tab.path,
        lines: type.range.end.line - type.range.start.line + 1,
        at: type.selection.start,
        members,
        here: containing(members),
        usedBy: refs ? [...usedBy.entries()].map(([path, line]) => ({ path, line })) : null,
        tests: classTests(tab, type.name),
      };
    }
    const members = moduleMembers(tree, (n) => (n < doc.lines ? doc.line(n + 1).text : ''));
    if (members.length === 0) return 'none';
    const usedBy = new Map<string, number>();
    let known = 0;
    for (const m of members) {
      const refs = senseUses(tab.id, m.key).refs;
      if (refs) known++;
      for (const r of refs ?? [])
        if (r.path && r.path !== tab.path && !usedBy.has(r.path)) usedBy.set(r.path, r.line);
    }
    return {
      tab,
      fresh: sense.fresh,
      type: null,
      name: fileName(tab.path),
      words: 'module',
      place: folderOf(tab.path) || 'the top folder of the repo',
      lines: doc.lines,
      at: null,
      members,
      here: containing(members),
      usedBy:
        known === 0 && usedBy.size === 0
          ? null
          : [...usedBy.entries()].map(([path, line]) => ({ path, line })),
      tests: classTests(tab, null),
    };
  }, [tab, note, caretLine, rev, lanes, java]);

  // Ask for the uses of the type and of its members (the first rows first).
  useEffect(() => {
    if (!shown || typeof shown === 'string' || !shown.fresh) return;
    for (const m of [...shown.members].reverse())
      wantUses(shown.tab, { key: m.key, line: m.line, character: m.character });
    if (shown.type && shown.at)
      wantUses(shown.tab, { key: `${shown.type.name}#type`, ...shown.at });
  }, [shown]);

  return { tab, gusto, note, shown };
}

/** The note of Blueprint about the language server: the words, the consent and the "Get it" button. */
export function ServerNote({
  repoId,
  note,
  fallback,
}: {
  repoId: string;
  note: ReturnType<typeof useNote>;
  fallback?: ReactNode;
}) {
  return (
    <>
      <p className="rumi-moss-note" data-testid="blueprint-note">
        {note?.text ?? fallback}
      </p>
      {note?.consent ? (
        <div className="gusto-bp-consent">
          <NeedsConsent repoId={repoId} scope={note.consent} />
        </div>
      ) : null}
      {note?.get ? (
        <div className="gusto-bp-consent">
          <GetButtons offer={note.get} />
        </div>
      ) : null}
    </>
  );
}

/**
 * Blueprint: the view of several selected files, the outline of a file of any
 * kind (blueprint/FileBlueprint.tsx), or the view of the language server.
 * Files from Finder drop on it.
 */
export function Blueprint({ repoId }: { repoId: string }) {
  const model = useBlueprintModel(repoId);
  const mode = useBlueprintMode(repoId, model.tab, model.note, model.shown);
  if (mode.kind !== 'lsp')
    return (
      <ModeView repoId={repoId} mode={mode} note={model.note} path={model.tab?.path ?? null} />
    );
  return (
    <BlueprintDrop repoId={repoId} path={model.tab?.path ?? null}>
      <LspBlueprint repoId={repoId} model={model} />
    </BlueprintDrop>
  );
}

/** Several files, or the outline of a file: the part of Blueprint that does not need a language server. */
export function ModeView({
  repoId,
  mode,
  note,
  path,
}: {
  repoId: string;
  mode: Exclude<BlueprintMode, { kind: 'lsp' }>;
  note: ReturnType<typeof useNote>;
  path: string | null;
}) {
  return (
    <BlueprintDrop repoId={repoId} path={path}>
      <div className="gusto-bp" data-testid="blueprint">
        {mode.kind === 'many' ? (
          <MultiBlueprint repoId={repoId} paths={mode.paths} />
        ) : (
          <FileBlueprint repoId={repoId} path={mode.path} />
        )}
        {mode.kind === 'file' && mode.pattern && note ? (
          <ServerNote repoId={repoId} note={note} />
        ) : null}
      </div>
    </BlueprintDrop>
  );
}

function LspBlueprint({
  repoId,
  model,
}: {
  repoId: string;
  model: ReturnType<typeof useBlueprintModel>;
}) {
  const { gusto, note, shown } = model;
  const usedByRef = useRef<HTMLElement | null>(null);

  if (note || !shown || typeof shown === 'string')
    return (
      <div className="gusto-bp" data-testid="blueprint">
        <ServerNote
          repoId={repoId}
          note={note}
          fallback={
            shown === 'failed' ? (
              'The language server did not give the symbols of this file. Blueprint asks again after the next change.'
            ) : shown === 'none' ? (
              'This file has no class and no function.'
            ) : (
              <Wait activity="reading">Reading the symbols of the file…</Wait>
            )
          }
        />
      </div>
    );

  const v = shown;
  const ownerName = v.type?.name ?? null;
  const go = (line: number, character = 0) =>
    void openFile(repoId, v.tab.path, line + 1, character + 1);
  const failed = v.tests.filter((t) => t.mark === 'failed').length;
  const passed = v.tests.length > 0 && v.tests.every((t) => t.mark === 'passed');
  const pick = (kind: Member['kind']) => v.members.filter((m) => m.kind === kind);
  const groups: Array<[string, Member[]]> = v.type
    ? [
        ['Fields', pick('field')],
        [pick('constructor').length === 1 ? 'Constructor' : 'Constructors', pick('constructor')],
        ['Methods', pick('method')],
      ]
    : [
        ['Types', pick('type')],
        ['Functions', pick('function')],
        ['Variables', pick('variable')],
      ];
  // The run button of a main method: a tool of Gusto.
  const mainConfig =
    gusto && v.type
      ? configsOf(repoId).configs.find((c) => c.className.split('.').pop() === v.name)
      : undefined;
  const javaFile = familyOf(v.tab.path) === 'java';

  return (
    <div className="gusto-bp" data-testid="blueprint">
      <header className="gusto-bp-class">
        <button
          type="button"
          className="gusto-bp-name"
          onClick={() => (v.at ? go(v.at.line, v.at.character) : go(0))}
          title={`Go to ${v.name}`}
        >
          {v.name}
        </button>
        <p className="gusto-bp-kind" title={v.place}>
          {v.words} · {v.place}
        </p>
        <div className="gusto-bp-chips">
          <button
            type="button"
            className="gusto-chip"
            onClick={() =>
              usedByRef.current?.scrollIntoView({
                block: 'nearest',
                behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
                  ? 'auto'
                  : 'smooth',
              })
            }
            title="Show the files that use it"
          >
            used by {v.usedBy ? v.usedBy.length : '…'}
          </button>
          <button
            type="button"
            className={`gusto-chip ${failed ? 'is-err' : passed ? 'is-ok' : ''}`}
            onClick={() => useCode.setState({ panel: true, panelTab: 'tests' })}
            title={gusto ? 'Show the Tests panel (⌘4)' : 'Show the Tests panel'}
          >
            tests {v.tests.length}
            {failed ? ` · ${failed} ✕` : passed ? ' ✓' : ''}
          </button>
          <span className="gusto-chip is-static">
            {v.lines} {v.lines === 1 ? 'line' : 'lines'}
          </span>
        </div>
      </header>
      {groups.map(([title, list]) =>
        list.length === 0 ? null : (
          <section key={title} className="gusto-bp-section" aria-label={title}>
            <h4 className="gusto-bp-head">{title}</h4>
            <ul className="gusto-bp-list">
              {list.map((m) => {
                const refs = senseUses(v.tab.id, m.key).refs;
                const marks =
                  m.kind === 'method' || m.kind === 'function'
                    ? methodTests(v.tab, ownerName, m.name).map((t) => t.mark)
                    : [];
                const isMain =
                  !!mainConfig &&
                  m.kind === 'method' &&
                  m.name === 'main' &&
                  /^main\(String(\[\]|\.\.\.)\)$/.test(m.label);
                const typed = m.kind === 'field' || m.kind === 'variable';
                return (
                  <li key={m.key} className={`gusto-bp-row ${m.key === v.here ? 'is-here' : ''}`}>
                    <button
                      type="button"
                      className="gusto-bp-member"
                      onClick={() => go(m.line, m.character)}
                      title={`${m.full} · line ${m.line + 1}`}
                      aria-current={m.key === v.here ? 'true' : undefined}
                      data-testid={`blueprint-member-${m.name}`}
                    >
                      <span className={`gusto-kind is-${m.kind}`} aria-hidden>
                        {KIND_LETTER[m.kind]}
                      </span>
                      <span className="gusto-bp-sig">
                        {m.label}
                        {typed && m.type ? (
                          <span className="gusto-bp-type"> : {m.type}</span>
                        ) : null}
                      </span>
                      {isMain ? null : (
                        <span className={`gusto-bp-uses ${refs ? '' : 'is-wait'}`}>
                          {usesWords(refs)}
                        </span>
                      )}
                      <Dots marks={marks} />
                    </button>
                    {isMain && mainConfig ? (
                      <button
                        type="button"
                        className="gusto-bp-run"
                        aria-label={`Run ${mainConfig.label}`}
                        title={`Run ${mainConfig.label} (⌃R)`}
                        onClick={() => void runConfig(repoId, mainConfig, 'watch')}
                      >
                        <Glyph name="play" size={10} />
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ),
      )}
      <section
        ref={usedByRef}
        className="gusto-bp-section"
        aria-label="Used by"
        data-testid="blueprint-used-by"
      >
        <h4 className="gusto-bp-head">Used by</h4>
        {v.usedBy === null ? (
          <p className="gusto-bp-empty">
            <Wait activity="reading">Reading the uses of {v.name}…</Wait>
          </p>
        ) : v.usedBy.length === 0 ? (
          <p className="gusto-bp-empty">No other file uses {v.name}.</p>
        ) : (
          <ul className="gusto-bp-files">
            {v.usedBy.map((u) => {
              const name = fileName(u.path);
              return (
                <li key={u.path}>
                  <button
                    type="button"
                    className="gusto-bp-file"
                    onClick={() => void openFile(repoId, u.path, u.line + 1)}
                    title={u.path}
                  >
                    <Paper name={name} size={12} />
                    <span className="gusto-bp-file-name">
                      {javaFile ? name.replace(/\.(java|kt)$/, '') : name}
                    </span>
                    <span className="gusto-bp-file-dir">{folderOf(u.path)}</span>
                    <Glyph name="chevron-right" size={11} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

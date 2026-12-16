/**
 * Reach: in Soul and Gusto, a quiet line over each function and method of
 * a file. It tells the usages of the function, its tests, and the files and
 * the tests that a change of it reaches. A click on the usages or on the
 * reach lists them; a click on a row opens the file.
 *
 * This file also keeps the code sense of Reach and of Blueprint: the
 * symbols of a file and the references of its members, from the language
 * server of this computer for the file (jdtls for Java, TypeScript, Pyright,
 * gopls and the others).
 *
 * - Each answer is for one version of the text. After a change, the old
 *   numbers stay until the new ones come.
 * - Rumi sends two requests at a time at most, and only for the functions
 *   that you see (Reach) or for the type at the caret (Blueprint).
 * - The first level of the reach comes from the references. The server
 *   answers only for open files, so the second level (the files that refer
 *   to the files of the first level) comes from a search of the text: the
 *   class (Java), the module (scripts) or the package (Go).
 * - The tests of a Java class come from the Java model of the repo (its test
 *   classes). The tests of other files come from the test files with the
 *   same name ("orders.test.ts", "test_orders.py", "orders_test.go"): Rumi
 *   reads their text and finds the names of the tests. Nothing runs.
 * - Reach shows in the workbench IDEs (Soul and Gusto), not in Atman.
 * - In the look Threadwork, the lens is a pill at the end of the first line
 *   of its function ("5 places · 2 tests"). A click shows the function in
 *   the Reach panel of the look (useReachFocus), and the line of the caret
 *   takes the soft fill of the hue of the IDE.
 */
import { type Extension, Prec, StateEffect, StateField, type Text } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { kernel } from '@engine';
import { create } from 'zustand';
import { fonts } from '../design/index.ts';
import { placesOf } from './convert.ts';
import { javaTestsOf, loadJava, useDev } from './devtools.ts';
import { flushChange, openFile, stateOf } from './docs.ts';
import {
  familyOf,
  isTestFile,
  laneIndex,
  lensLine,
  lensPillWords,
  lensTargets,
  type Reach,
  reachOf,
  reachWords,
  referrerQuery,
  referrersFromHits,
  referrerWord,
  type SymbolNode,
  scanTests,
  symbolTree,
  type TestClassLike,
  type TestMark,
  type TestRef,
  testFilesFor,
  testMark,
  testSuiteOf,
  testsOfMethod,
  testWords,
  usageWords,
} from './gustomodel.ts';
import { ideDef } from './ides.ts';
import { isOpenInServer, lspRequest, useLsp } from './lsp.ts';
import { filesOf } from './Palette.tsx';
import { type CodeTab, useCode } from './store.ts';

// ---------------------------------------------------------------------------
// The code sense: symbols, references and reach, for each version of a text

/** A reference: a repo path, or the name of a file outside the repo. Lines are 0-based. */
export interface RefPlace {
  path: string | null;
  external: string | null;
  line: number;
  character: number;
}

interface Entry<T> {
  doc: Text;
  value: T | null;
  failed: boolean;
  at: number;
}

const symbols = new Map<string, Entry<SymbolNode[]>>();
const uses = new Map<string, Entry<RefPlace[]>>();
const reaches = new Map<string, Entry<Reach>>();
const symbolTimers = new Map<string, number>();
const symbolBusy = new Set<string>();

/** A change of the sense: the views read it again. */
export const useSense = create<{ rev: number }>(() => ({ rev: 0 }));
let bumpTimer = 0;
function bump(): void {
  if (bumpTimer) return;
  bumpTimer = window.setTimeout(() => {
    bumpTimer = 0;
    useSense.setState((s) => ({ rev: s.rev + 1 }));
  }, 40);
}

/** A failed answer is tried again after this time, for the same text. */
const RETRY_MS = 8000;

function fresh<T>(e: Entry<T> | undefined, doc: Text | undefined): boolean {
  if (!e || !doc || e.doc !== doc) return false;
  return !e.failed || Date.now() - e.at < RETRY_MS;
}

/** True for a file that is open in its language server. */
export function hasSense(tab: CodeTab): boolean {
  return isOpenInServer(tab.repoId, tab.path);
}

/** The symbols of a file: the newest answer (maybe for an older text), and whether it is for the text now. */
export function senseSymbols(tabId: string): {
  tree: SymbolNode[] | null;
  fresh: boolean;
  failed: boolean;
} {
  const e = symbols.get(tabId);
  return {
    tree: e?.value ?? null,
    fresh: fresh(e, stateOf(tabId)?.doc),
    failed: e?.failed ?? false,
  };
}

/**
 * Ask for the symbols of a file when the answer is not for the text now.
 * After a change, the request waits until the text stays the same for a
 * moment.
 */
export function wantSymbols(tab: CodeTab, wait = 600): void {
  const state = stateOf(tab.id);
  if (!state || !hasSense(tab)) return;
  const e = symbols.get(tab.id);
  if (fresh(e, state.doc) || symbolTimers.has(tab.id) || symbolBusy.has(tab.id)) return;
  const at = state.doc;
  symbolTimers.set(
    tab.id,
    window.setTimeout(
      () => {
        symbolTimers.delete(tab.id);
        const now = stateOf(tab.id)?.doc;
        if (!now) return;
        if (now !== at) wantSymbols(tab, wait);
        else void readSymbols(tab, now);
      },
      e ? wait : 0,
    ),
  );
}

async function readSymbols(tab: CodeTab, doc: Text): Promise<void> {
  symbolBusy.add(tab.id);
  try {
    flushChange(tab.id);
    const r = await lspRequest<unknown>(tab.repoId, tab.path, 'textDocument/documentSymbol', {});
    symbols.set(tab.id, { doc, value: symbolTree(r), failed: false, at: Date.now() });
  } catch {
    const old = symbols.get(tab.id)?.value ?? null;
    symbols.set(tab.id, { doc, value: old, failed: true, at: Date.now() });
  } finally {
    symbolBusy.delete(tab.id);
    bump();
  }
  const now = stateOf(tab.id)?.doc;
  if (now && now !== doc) wantSymbols(tab);
}

// A small queue: two requests at a time, the newest wishes first.
interface Job {
  key: string;
  run: () => Promise<void>;
}
const queue: Job[] = [];
const queued = new Set<string>();
let running = 0;
const MAX_RUNNING = 2;
const MAX_QUEUE = 200;

function enqueue(key: string, run: () => Promise<void>): void {
  if (queued.has(key)) return;
  queued.add(key);
  queue.unshift({ key, run });
  // Old wishes that did not start go away first.
  while (queue.length > MAX_QUEUE) {
    const old = queue.pop();
    if (old) queued.delete(old.key);
  }
  pump();
}

function pump(): void {
  while (running < MAX_RUNNING && queue.length > 0) {
    const job = queue.shift() as Job;
    queued.delete(job.key);
    running++;
    job
      .run()
      .catch(() => {})
      .finally(() => {
        running--;
        pump();
      });
  }
}

/** A place to ask the references of: a member, or a type (its key ends with "#type"). */
export interface SensePlace {
  key: string;
  line: number;
  character: number;
}

/** The references of a member: the newest answer, and whether it is for the text now. */
export function senseUses(tabId: string, key: string): { refs: RefPlace[] | null; fresh: boolean } {
  const e = uses.get(`${tabId}|${key}`);
  return { refs: e?.value ?? null, fresh: fresh(e, stateOf(tabId)?.doc) };
}

/**
 * Ask for the references of a member, for the text now. The place must come
 * from symbols of the text now (senseSymbols(...).fresh).
 */
export function wantUses(tab: CodeTab, place: SensePlace): void {
  const doc = stateOf(tab.id)?.doc;
  const k = `${tab.id}|${place.key}`;
  if (!doc || !hasSense(tab) || fresh(uses.get(k), doc)) return;
  enqueue(`u:${k}`, async () => {
    if (stateOf(tab.id)?.doc !== doc || fresh(uses.get(k), doc)) return;
    try {
      flushChange(tab.id);
      const r = await lspRequest<unknown>(tab.repoId, tab.path, 'textDocument/references', {
        position: { line: place.line, character: place.character },
        context: { includeDeclaration: false },
      });
      const refs = placesOf(r).map((p) => ({
        path: p.path,
        external: p.external,
        line: p.line,
        character: p.character,
      }));
      uses.set(k, { doc, value: refs, failed: false, at: Date.now() });
    } catch {
      uses.set(k, { doc, value: uses.get(k)?.value ?? null, failed: true, at: Date.now() });
    }
    bump();
  });
}

// The tests: the Java model, or the test files with the same name.

const javaAsked = new Set<string>();

/** The test classes of the Java model of a repo. The model loads once, when a view needs it. */
function javaModelTests(repoId: string): TestClassLike[] {
  const projects = useDev.getState().java[repoId];
  if (projects === undefined && !javaAsked.has(repoId)) {
    javaAsked.add(repoId);
    void loadJava(repoId);
  }
  return (projects ?? []).flatMap((p) => p.testClasses);
}

const repoFiles = new Map<string, { at: number; paths: string[] | null }>();

/** The files of a repo (from Go to File), or null while they load. */
function filesNow(repoId: string): string[] | null {
  const e = repoFiles.get(repoId);
  if (!e || Date.now() - e.at > 30_000) {
    repoFiles.set(repoId, { at: Date.now(), paths: e?.paths ?? null });
    filesOf(repoId).then(
      (paths) => {
        repoFiles.set(repoId, { at: Date.now(), paths });
        // A new list (not the one of the cache) can change the tests that the views show.
        if (paths !== e?.paths) bump();
      },
      () => {},
    );
  }
  return e?.paths ?? null;
}

const scans = new Map<
  string,
  {
    at: number;
    tests: Promise<Array<{ name: string; line: number }>>;
    done: Array<{ name: string; line: number }> | null;
  }
>();

/** The tests in a test file: the text is read (never run), and the names stay for a short time. */
function readTests(repoId: string, path: string): Promise<Array<{ name: string; line: number }>> {
  const k = `${repoId}:${path}`;
  const old = scans.get(k);
  if (old && Date.now() - old.at < 30_000) return old.tests;
  const tests = kernel
    .call<{ content: string; encoding: string }>('fs.read', { repoId, path, maxBytes: 512 * 1024 })
    .then((r) => (r.encoding === 'utf8' ? scanTests(path, r.content) : []))
    .catch(() => []);
  const entry: {
    at: number;
    tests: typeof tests;
    done: Array<{ name: string; line: number }> | null;
  } = {
    at: Date.now(),
    tests,
    done: old?.done ?? null,
  };
  scans.set(k, entry);
  void tests.then((list) => {
    const before = entry.done;
    entry.done = list;
    const same =
      before !== null &&
      before.length === list.length &&
      before.every((t, i) => t.name === list[i]?.name && t.line === list[i]?.line);
    if (!same) bump();
  });
  if (scans.size > 300) scans.delete(scans.keys().next().value as string);
  return tests;
}

/** The tests of a test file now (null while they load). */
function testsNow(repoId: string, path: string): Array<{ name: string; line: number }> | null {
  void readTests(repoId, path);
  return scans.get(`${repoId}:${path}`)?.done ?? null;
}

/**
 * The test classes (Java) or the test files (other languages) of a file,
 * or of a type of the file. For a file that is not Java, the tests are in
 * the test files with the same name.
 */
export function testClassesFor(tab: CodeTab, typeName: string | null): TestClassLike[] {
  if (familyOf(tab.path) === 'java') {
    javaModelTests(tab.repoId);
    const name = typeName ?? tab.path.slice(tab.path.lastIndexOf('/') + 1).replace(/\.\w+$/, '');
    return javaTestsOf(tab.repoId, name);
  }
  const files = filesNow(tab.repoId);
  if (!files) return [];
  return testFilesFor(tab.path, files).map((file) => ({
    className: testSuiteOf(file),
    file,
    methods: testsNow(tab.repoId, file) ?? [],
  }));
}

const laneIndexes = new WeakMap<object, ReturnType<typeof laneIndex>>();
const NO_LANES = {};

/** The index of the lanes of a repo (one for each version of the lanes). */
function lanesOf(repoId: string): ReturnType<typeof laneIndex> {
  const lanes = useDev.getState().lanes[repoId] ?? NO_LANES;
  let index = laneIndexes.get(lanes);
  if (!index) {
    index = laneIndex(lanes);
    laneIndexes.set(lanes, index);
  }
  return index;
}

/** The tests of a method or a function, with the state of their last runs. */
export function methodTests(
  tab: CodeTab,
  typeName: string | null,
  method: string,
): Array<TestRef & { mark: TestMark }> {
  const index = lanesOf(tab.repoId);
  return testsOfMethod(method, testClassesFor(tab, typeName)).map((t) => ({
    ...t,
    mark: testMark(index, t),
  }));
}

/** All the tests of a type (or of the file), with the state of their last runs. */
export function classTests(
  tab: CodeTab,
  typeName: string | null,
): Array<TestRef & { mark: TestMark }> {
  const index = lanesOf(tab.repoId);
  const out: Array<TestRef & { mark: TestMark }> = [];
  for (const c of testClassesFor(tab, typeName))
    for (const m of c.methods) {
      const t = { className: c.className, file: c.file, name: m.name, line: m.line };
      out.push({ ...t, mark: testMark(index, t) });
    }
  return out;
}

const searches = new Map<
  string,
  { at: number; hits: Promise<Array<{ path: string; text: string }>> }
>();

/** A text search of the repo, kept for a short time. */
function searchText(repoId: string, query: string): Promise<Array<{ path: string; text: string }>> {
  const k = `${repoId}|${query}`;
  const old = searches.get(k);
  if (old && Date.now() - old.at < 20_000) return old.hits;
  const hits = kernel
    .call<{ hits: Array<{ path: string; text: string }> }>(
      'fs.search',
      { repoId, query, regex: true, caseSensitive: true, maxHits: 400 },
      30_000,
    )
    .then((r) => r.hits)
    .catch(() => []);
  searches.set(k, { at: Date.now(), hits });
  if (searches.size > 60) searches.delete(searches.keys().next().value as string);
  return hits;
}

/** The reach of a method: the newest answer, and whether it is for the text now. */
export function senseReach(tabId: string, key: string): { reach: Reach | null; fresh: boolean } {
  const e = reaches.get(`${tabId}|${key}`);
  return { reach: e?.value ?? null, fresh: fresh(e, stateOf(tabId)?.doc) };
}

/** The tests in some test files of the reach (Java: the model; else the text of the files). */
async function reachTests(tab: CodeTab, files: readonly string[]): Promise<TestClassLike[]> {
  if (familyOf(tab.path) === 'java') return javaModelTests(tab.repoId);
  const tests = files.filter(isTestFile).slice(0, 20);
  return Promise.all(
    tests.map(async (file) => ({
      className: testSuiteOf(file),
      file,
      methods: await readTests(tab.repoId, file),
    })),
  );
}

/** Ask for the reach of a method. It needs the references of the method first. */
export function wantReach(tab: CodeTab, place: SensePlace): void {
  const doc = stateOf(tab.id)?.doc;
  const k = `${tab.id}|${place.key}`;
  if (!doc || fresh(reaches.get(k), doc)) return;
  const u = uses.get(k);
  if (!fresh(u, doc)) {
    wantUses(tab, place);
    return;
  }
  const refs = u?.value;
  if (!refs) return;
  enqueue(`r:${k}`, async () => {
    if (stateOf(tab.id)?.doc !== doc || fresh(reaches.get(k), doc)) return;
    const refFiles = refs.map((r) => r.path).filter((p): p is string => !!p);
    const targets = [...new Set(refFiles)]
      .filter((f) => f !== tab.path && !isTestFile(f))
      .map((f) => ({ file: f, word: referrerWord(f) ?? '' }))
      .filter((t) => t.word)
      .slice(0, 12);
    const query = referrerQuery(targets.map((t) => t.word));
    const hits = query ? await searchText(tab.repoId, query) : [];
    const referrers = referrersFromHits(hits, targets);
    const all = new Set([...refFiles, ...Object.values(referrers).flat()]);
    const ends = new Set([...all].filter(isTestFile));
    const reach = reachOf({
      file: tab.path,
      refFiles,
      referrers,
      testClasses: await reachTests(tab, [...all]),
      ends,
    });
    reaches.set(k, { doc, value: reach, failed: false, at: Date.now() });
    bump();
  });
}

/** True when the IDE in front is a workbench IDE (Soul or Gusto): they show Reach and Blueprint. */
export function workbenchInFront(): boolean {
  return ideDef(useCode.getState().ide).engine === 'workbench';
}

// ---------------------------------------------------------------------------
// The lens over each function and method

interface LensSpec {
  /** The start of the line that the lens stands over, or the end of the line of a pill. */
  pos: number;
  /** Threadwork: a pill at the end of the first line, not a line over the function. */
  pill: boolean;
  /** Threadwork: the Reach panel shows this function; its pill is filled. */
  on: boolean;
  /** The words of the pill. */
  pillText: string;
  key: string;
  /** The type of a method, or null for a function of the module. */
  type: string | null;
  name: string;
  /** The indent of the declaration, in columns. */
  indent: number;
  uses: string;
  usesReady: boolean;
  tests: string;
  testsTone: 'ok' | 'err' | 'none';
  reach: string | null;
}

interface LensCtx {
  tab: CodeTab;
  open(view: EditorView, kind: 'uses' | 'reach', spec: LensSpec): void;
}

const sameSpec = (a: LensSpec, b: LensSpec) =>
  a.pos === b.pos &&
  a.pill === b.pill &&
  a.on === b.on &&
  a.pillText === b.pillText &&
  a.key === b.key &&
  a.indent === b.indent &&
  a.uses === b.uses &&
  a.usesReady === b.usesReady &&
  a.tests === b.tests &&
  a.testsTone === b.testsTone &&
  a.reach === b.reach;

class LensWidget extends WidgetType {
  readonly spec: LensSpec;
  readonly ctx: LensCtx;
  constructor(spec: LensSpec, ctx: LensCtx) {
    super();
    this.spec = spec;
    this.ctx = ctx;
  }
  override eq(other: LensWidget): boolean {
    return sameSpec(other.spec, this.spec);
  }
  override get estimatedHeight(): number {
    return 19;
  }
  toDOM(view: EditorView): HTMLElement {
    const s = this.spec;
    if (s.pill) return this.pillDOM();
    const box = document.createElement('div');
    box.className = 'cm-gusto-reach';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', `Reach of ${s.name}`);
    box.style.paddingLeft = `${8 + s.indent * view.defaultCharacterWidth}px`;
    const usesB = document.createElement('button');
    usesB.type = 'button';
    usesB.className = `cm-gusto-reach-uses ${s.usesReady ? '' : 'is-wait'}`;
    usesB.textContent = s.uses;
    usesB.title = `Show the usages of ${s.name}`;
    usesB.dataset.testid = `reach-uses-${s.name}`;
    usesB.disabled = !s.usesReady;
    usesB.addEventListener('click', () => this.ctx.open(view, 'uses', s));
    const tests = document.createElement('span');
    tests.className = `cm-gusto-reach-tests is-${s.testsTone}`;
    tests.textContent = s.tests;
    box.append(usesB, tests);
    if (s.reach !== null) {
      const reachB = document.createElement('button');
      reachB.type = 'button';
      reachB.className = 'cm-gusto-reach-reach';
      reachB.title = `Show the files and the tests that a change of ${s.name} reaches`;
      reachB.dataset.testid = `reach-reach-${s.name}`;
      const ring = document.createElement('span');
      ring.className = 'cm-gusto-reach-ring';
      ring.setAttribute('aria-hidden', 'true');
      reachB.append(ring, document.createTextNode(s.reach));
      reachB.addEventListener('click', () => this.ctx.open(view, 'reach', s));
      box.append(reachB);
    }
    return box;
  }
  /** The pill of Threadwork: "● 5 places · 2 tests". A click shows the function in the Reach panel. */
  pillDOM(): HTMLElement {
    const s = this.spec;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `cm-tw-lens${s.on ? ' is-on' : ''}${s.usesReady ? '' : ' is-wait'}`;
    b.dataset.twLens = s.key;
    b.dataset.testid = `reach-pill-${s.name}`;
    b.title = `Show what a change of ${s.name} reaches, in the Reach panel`;
    b.setAttribute('aria-label', `Reach of ${s.name}: ${s.pillText}`);
    b.setAttribute('aria-pressed', s.on ? 'true' : 'false');
    const dot = document.createElement('i');
    dot.setAttribute('aria-hidden', 'true');
    b.append(dot, document.createTextNode(s.pillText));
    b.addEventListener('click', () =>
      useReachFocus.setState({ picked: { tabId: this.ctx.tab.id, key: s.key, at: Date.now() } }),
    );
    return b;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function lensDeco(specs: readonly LensSpec[], ctx: LensCtx): DecorationSet {
  return Decoration.set(
    specs.map((s) =>
      s.pill
        ? Decoration.widget({ widget: new LensWidget(s, ctx), side: 1 }).range(s.pos)
        : Decoration.widget({ widget: new LensWidget(s, ctx), block: true, side: -1 }).range(s.pos),
    ),
    true,
  );
}

/**
 * The focus of Reach in Threadwork: the function of the lens that you
 * clicked last, and the function that the Reach panel shows now (its pill
 * is filled).
 */
export const useReachFocus = create<{
  picked: { tabId: string; key: string; at: number } | null;
  shown: { tabId: string; key: string } | null;
}>(() => ({ picked: null, shown: null }));

/** True when the editor shows in the look Threadwork (its host is in a frame of Threadwork). */
function inThreadwork(view: EditorView): boolean {
  const root = view.root;
  const host = root instanceof ShadowRoot ? root.host : view.dom;
  return host.closest('.tw') !== null;
}

/** The columns of the indent of a line (a tab is 4 columns). */
function indentOf(text: string): number {
  let cols = 0;
  for (const ch of text) {
    if (ch === ' ') cols++;
    else if (ch === '\t') cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

/** The words of a lens from the sense now. */
function lensWords(
  tab: CodeTab,
  type: string | null,
  key: string,
  name: string,
): Pick<LensSpec, 'uses' | 'usesReady' | 'tests' | 'testsTone' | 'reach' | 'pillText'> {
  const u = senseUses(tab.id, key);
  const r = senseReach(tab.id, key);
  const t = testWords(methodTests(tab, type, name).map((x) => x.mark));
  return {
    uses: u.refs ? usageWords(u.refs.length) : 'usages …',
    usesReady: u.refs !== null,
    tests: t.text,
    testsTone: t.tone,
    reach: r.reach ? reachWords(r.reach) : null,
    pillText: lensPillWords(u.refs?.length ?? null, r.reach, familyOf(tab.path) === 'java'),
  };
}

/** True when the Reach panel of Threadwork shows this function of the tab. */
function isShown(tab: CodeTab, key: string): boolean {
  const shown = useReachFocus.getState().shown;
  return shown !== null && shown.tabId === tab.id && shown.key === key;
}

// The popover of a lens: the usages, or the reach.

interface TipSpec {
  kind: 'uses' | 'reach';
  spec: LensSpec;
  /** The popover opens over the lens when the lens is low in the editor. */
  above: boolean;
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

function tipRow(
  label: string,
  detail: string,
  onPick: (() => void) | null,
  mark?: TestMark,
): HTMLElement {
  const li = document.createElement('li');
  const el = document.createElement(onPick ? 'button' : 'span');
  el.className = 'cm-gusto-tip-row';
  if (el instanceof HTMLButtonElement) {
    el.type = 'button';
    el.addEventListener('click', () => onPick?.());
  }
  if (mark) {
    const dot = document.createElement('span');
    dot.className = `cm-gusto-dot is-${mark}`;
    dot.setAttribute('aria-hidden', 'true');
    el.append(dot);
  }
  const name = document.createElement('span');
  name.className = 'cm-gusto-tip-name';
  name.textContent = label;
  const where = document.createElement('span');
  where.className = 'cm-gusto-tip-detail';
  where.textContent = detail;
  el.append(name, where);
  li.append(el);
  return li;
}

function tipDom(view: EditorView, tab: CodeTab, tip: TipSpec, close: () => void): HTMLElement {
  const box = document.createElement('div');
  box.className = 'cm-gusto-tip';
  box.setAttribute('role', 'dialog');
  box.dataset.testid = tip.kind === 'uses' ? 'reach-usages' : 'reach-files';
  const head = document.createElement('p');
  head.className = 'cm-gusto-tip-head';
  const go = (path: string, line: number, character = 0) => {
    close();
    void openFile(tab.repoId, path, line + 1, character + 1);
  };
  const list = (title: string | null, rows: HTMLElement[]) => {
    if (title) {
      const sub = document.createElement('p');
      sub.className = 'cm-gusto-tip-sub';
      sub.textContent = title;
      box.append(sub);
    }
    const ul = document.createElement('ul');
    ul.append(...rows);
    box.append(ul);
  };
  const note = (text: string) => {
    const p = document.createElement('p');
    p.className = 'cm-gusto-tip-note';
    p.textContent = text;
    box.append(p);
  };
  const name = tip.spec.name;
  if (tip.kind === 'uses') {
    const refs = [...(senseUses(tab.id, tip.spec.key).refs ?? [])].sort(
      (a, b) => (a.path ?? '~').localeCompare(b.path ?? '~') || a.line - b.line,
    );
    head.textContent = `${usageWords(refs.length)} of ${name}`;
    box.append(head);
    if (refs.length === 0) note('No code of the repo uses it.');
    else
      list(
        null,
        refs
          .slice(0, 60)
          .map((r) =>
            r.path
              ? tipRow(`${fileName(r.path)}:${r.line + 1}`, folderOf(r.path), () =>
                  go(r.path as string, r.line, r.character),
                )
              : tipRow(r.external ?? 'A file outside the repo', 'outside the repo', null),
          ),
      );
  } else {
    const reach = senseReach(tab.id, tip.spec.key).reach;
    head.textContent = `A change of ${name} reaches`;
    box.append(head);
    if (!reach || reach.direct.length + reach.indirect.length === 0) note('No other file uses it.');
    else {
      const fileRows = (files: string[]) =>
        files.slice(0, 40).map((f) => tipRow(fileName(f), folderOf(f), () => go(f, 0)));
      if (reach.direct.length > 0) list('Files that use it', fileRows(reach.direct));
      if (reach.indirect.length > 0) list('Files that use those files', fileRows(reach.indirect));
      const index = lanesOf(tab.repoId);
      if (reach.tests.length > 0)
        list(
          'Tests',
          reach.tests
            .slice(0, 40)
            .map((t) =>
              tipRow(
                t.name,
                fileName(t.file),
                () => go(t.file, Math.max(0, t.line - 1)),
                testMark(index, t),
              ),
            ),
        );
    }
  }
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      view.focus();
    }
  });
  return box;
}

/**
 * The Reach lens of a file in the editor. It shows in the workbench IDEs
 * (Soul and Gusto) for a file that is open in its language server.
 */
export function reachLens(tab: CodeTab): Extension[] {
  const setLenses = StateEffect.define<LensSpec[]>();
  const setTip = StateEffect.define<TipSpec | null>();
  const ctx: LensCtx = {
    tab,
    open: (view, kind, spec) => {
      const box = view.scrollDOM.getBoundingClientRect();
      const at = view.coordsAtPos(Math.min(spec.pos, view.state.doc.length));
      const above = !!at && at.top > box.top + box.height * 0.5;
      view.dispatch({ effects: setTip.of({ kind, spec, above }) });
    },
  };
  const field = StateField.define<{ specs: LensSpec[]; deco: DecorationSet }>({
    create: () => ({ specs: [], deco: Decoration.none }),
    update(value, tr) {
      for (const e of tr.effects)
        if (e.is(setLenses)) return { specs: e.value, deco: lensDeco(e.value, ctx) };
      if (!tr.docChanged) return value;
      return {
        specs: value.specs.map((s) => ({ ...s, pos: tr.changes.mapPos(s.pos, -1) })),
        deco: value.deco.map(tr.changes),
      };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
  const tipField = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, tr) {
      for (const e of tr.effects) {
        if (!e.is(setTip)) continue;
        const tip = e.value;
        if (!tip) return null;
        const doc = tr.state.doc;
        const line = doc.lineAt(Math.min(tip.spec.pos, doc.length));
        // Over the lens, the popover stands on the line before it, so the lens stays in view.
        const before = tip.above && line.number > 1 ? doc.line(line.number - 1) : null;
        return {
          pos: before
            ? before.from + Math.min(before.length, tip.spec.indent)
            : Math.min(line.to, line.from + tip.spec.indent),
          above: tip.above,
          create: (view) => {
            const close = () => view.dispatch({ effects: setTip.of(null) });
            const dom = tipDom(view, tab, tip, close);
            return {
              dom,
              mount: () => dom.querySelector('button')?.focus({ preventScroll: true }),
            };
          },
        };
      }
      return tr.docChanged || tr.selection ? null : value;
    },
    provide: (f) => showTooltip.from(f),
  });

  const driver = ViewPlugin.fromClass(
    class {
      readonly view: EditorView;
      timer = 0;
      dead = false;
      readonly offs: Array<() => void>;
      constructor(view: EditorView) {
        this.view = view;
        this.offs = [
          useSense.subscribe(() => this.soon(30)),
          useCode.subscribe((s, b) => {
            if (s.ide !== b.ide) this.soon(0);
          }),
          useDev.subscribe((s, b) => {
            if (s.lanes !== b.lanes || s.java !== b.java) this.soon(60);
          }),
          useLsp.subscribe((s, b) => {
            if (s.open !== b.open) this.soon(60);
          }),
          useReachFocus.subscribe((s, b) => {
            if (s.shown !== b.shown) this.soon(0);
          }),
        ];
        // At once: a state that comes from another IDE drops its lenses before the next frame.
        queueMicrotask(() => this.sync());
      }
      update(u: ViewUpdate): void {
        if (u.docChanged) this.soon(700);
        else if (u.viewportChanged) this.soon(120);
      }
      soon(ms: number): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.sync(), ms);
      }
      destroy(): void {
        this.dead = true;
        window.clearTimeout(this.timer);
        for (const off of this.offs) off();
      }
      put(specs: LensSpec[]): void {
        const now = this.view.state.field(field).specs;
        if (now.length === specs.length && now.every((s, i) => sameSpec(s, specs[i] as LensSpec)))
          return;
        this.view.dispatch({ effects: setLenses.of(specs) });
      }
      sync(): void {
        if (this.dead) return;
        const view = this.view;
        if (!workbenchInFront() || !hasSense(tab) || stateOf(tab.id) !== view.state) {
          this.put([]);
          return;
        }
        wantSymbols(tab);
        const sense = senseSymbols(tab.id);
        if (!sense.tree) {
          this.put([]);
          return;
        }
        const pill = inThreadwork(view);
        if (!sense.fresh) {
          // An answer for an older text: keep the places, and give the lenses the newest words.
          const old = view.state.field(field).specs;
          this.put(
            old.some((s) => s.pill !== pill)
              ? []
              : old.map((s) => ({
                  ...s,
                  ...lensWords(tab, s.type, s.key, s.name),
                  on: pill && isShown(tab, s.key),
                })),
          );
          return;
        }
        const doc = view.state.doc;
        const { from, to } = view.viewport;
        const specs: LensSpec[] = [];
        for (const { type, member } of lensTargets(sense.tree)) {
          if (member.line >= doc.lines) continue;
          const start = Math.max(0, Math.min(member.startLine, member.line));
          const head = Array.from(
            { length: member.line - start },
            (_, i) => doc.line(start + i + 1).text,
          );
          const at = start + lensLine(head, 0, member.line - start);
          const line = doc.line(at + 1);
          // A pill stands at the end of the line with the name of the function.
          const nameLine = doc.line(member.line + 1);
          const place = { key: member.key, line: member.line, character: member.character };
          if (line.from >= from && line.from <= to) {
            wantUses(tab, place);
            wantReach(tab, place);
          }
          specs.push({
            pos: pill ? nameLine.to : line.from,
            pill,
            on: pill && isShown(tab, member.key),
            key: member.key,
            type,
            name: member.name,
            indent: indentOf(line.text),
            ...lensWords(tab, type, member.key, member.name),
          });
        }
        specs.sort((a, b) => a.pos - b.pos);
        // Two functions on one line (rare) keep one lens.
        this.put(specs.filter((s, i) => i === 0 || (specs[i - 1] as LensSpec).pos !== s.pos));
      }
    },
  );

  const closeKey = Prec.high(
    keymap.of([
      {
        key: 'Escape',
        run: (v) => {
          if (!v.state.field(tipField, false)) return false;
          v.dispatch({ effects: setTip.of(null) });
          return true;
        },
      },
    ]),
  );

  return [field, tipField, driver, closeKey, lensTheme, threadFinish];
}

/**
 * The finish of the editor in Threadwork: the class "cm-tw" on an editor
 * whose host is in a frame of Threadwork, the line of the caret in the soft
 * fill of the hue, and the look of the pills. The colors of the hue (--hue…)
 * come into the shadow root of the editor from the frame.
 */
const threadFinish: Extension = [
  EditorView.editorAttributes.of((view) => (inThreadwork(view) ? { class: 'cm-tw' } : null)),
  EditorView.baseTheme({
    '&.cm-tw .cm-activeLine': {
      backgroundColor: 'var(--hue-soft)',
      boxShadow: 'none',
    },
    '&.cm-tw .cm-activeLineGutter': {
      backgroundColor: 'var(--hue-soft)',
      color: 'var(--hue)',
    },
    '.cm-tw-lens': {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      height: '19px',
      margin: '0 0 0 14px',
      padding: '0 8px 0 7px',
      border: 'none',
      borderRadius: '6px',
      background: 'color-mix(in srgb, var(--hue) 12%, transparent)',
      color: 'var(--moss-ink2)',
      cursor: 'pointer',
      fontFamily: fonts.mono,
      fontSize: '10.5px',
      fontWeight: '600',
      lineHeight: '19px',
      verticalAlign: '1px',
      whiteSpace: 'nowrap',
      userSelect: 'none',
      transition: 'background-color 200ms ease, color 200ms ease',
    },
    '.cm-tw-lens i': {
      width: '6px',
      height: '6px',
      flexShrink: '0',
      borderRadius: '99px',
      background: 'currentColor',
      opacity: '0.7',
    },
    '.cm-tw-lens:hover': { color: 'var(--moss-ink)' },
    '.cm-tw-lens.is-on': { background: 'var(--hue-fill)', color: 'var(--hue-ink)' },
    '.cm-tw-lens.is-wait': { color: 'var(--moss-ink3)' },
    '.cm-tw-lens:focus-visible': { outline: '2px solid var(--hue)', outlineOffset: '1px' },
    '@media (prefers-reduced-motion: reduce)': { '.cm-tw-lens': { transition: 'none' } },
  }),
];

/**
 * The look of the lens and of its popover. The editor is in a shadow root:
 * the --moss-* colors of the IDE come into it from the root of Moss.
 */
const lensTheme = EditorView.baseTheme({
  '.cm-gusto-reach': {
    display: 'flex',
    alignItems: 'center',
    gap: '14px',
    height: '19px',
    paddingRight: '18px',
    color: 'var(--moss-ink3)',
    fontFamily: fonts.ui,
    fontSize: '11px',
    lineHeight: '19px',
    whiteSpace: 'nowrap',
    userSelect: 'none',
  },
  '.cm-gusto-reach button': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '0',
    border: 'none',
    background: 'none',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
  },
  '.cm-gusto-reach-uses:hover:not(:disabled)': {
    color: 'var(--moss-ink)',
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
  },
  '.cm-gusto-reach-uses.is-wait': { color: 'var(--moss-ink4)', cursor: 'default' },
  '.cm-gusto-reach-tests.is-ok': { color: 'var(--moss-ok)' },
  '.cm-gusto-reach-tests.is-err': { color: 'var(--moss-err)' },
  '.cm-gusto-reach-tests.is-none': { color: 'var(--moss-ink4)' },
  '.cm-gusto-reach .cm-gusto-reach-reach': {
    height: '17px',
    padding: '0 8px 0 6px',
    borderRadius: '6px',
    background: 'color-mix(in srgb, var(--moss-ok) 11%, transparent)',
    color: 'var(--moss-ok)',
    fontWeight: '550',
    transition: 'background 140ms ease',
  },
  '.cm-gusto-reach .cm-gusto-reach-reach:hover': {
    background: 'color-mix(in srgb, var(--moss-ok) 19%, transparent)',
  },
  '.cm-gusto-reach-ring': {
    width: '7px',
    height: '7px',
    border: '1.5px solid currentColor',
    borderRadius: '99px',
  },
  '.cm-gusto-reach button:focus-visible, .cm-gusto-tip-row:focus-visible': {
    outline: '2px solid color-mix(in srgb, var(--moss-accent) 70%, transparent)',
    outlineOffset: '1px',
    borderRadius: '5px',
  },
  '.cm-gusto-tip': {
    minWidth: '260px',
    maxWidth: '420px',
    maxHeight: '280px',
    overflowY: 'auto',
    padding: '8px 6px 6px',
    fontFamily: fonts.ui,
    fontSize: '12px',
  },
  '.cm-gusto-tip ul': { margin: '0', padding: '0', listStyle: 'none' },
  '.cm-gusto-tip-head': {
    margin: '0 6px 6px',
    color: 'var(--moss-ink)',
    fontWeight: '650',
  },
  '.cm-gusto-tip-sub': {
    margin: '8px 6px 3px',
    color: 'var(--moss-ink3)',
    fontSize: '10.5px',
    fontWeight: '650',
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
  },
  '.cm-gusto-tip-note': { margin: '2px 6px 4px', color: 'var(--moss-ink3)' },
  '.cm-gusto-tip-row': {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 6px',
    border: 'none',
    borderRadius: '7px',
    background: 'none',
    color: 'var(--moss-ink)',
    font: 'inherit',
    textAlign: 'left',
  },
  'button.cm-gusto-tip-row': { cursor: 'pointer' },
  'button.cm-gusto-tip-row:hover': {
    background: 'color-mix(in srgb, var(--moss-ink) 7%, transparent)',
  },
  '.cm-gusto-tip-name': { fontFamily: fonts.mono, fontSize: '11.5px', whiteSpace: 'nowrap' },
  '.cm-gusto-tip-detail': {
    minWidth: '0',
    flex: '1',
    overflow: 'hidden',
    color: 'var(--moss-ink3)',
    fontSize: '11px',
    textAlign: 'right',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  '.cm-gusto-dot': {
    width: '7px',
    height: '7px',
    flexShrink: '0',
    borderRadius: '99px',
    background: 'var(--moss-ink4)',
  },
  '.cm-gusto-dot.is-passed': { background: 'var(--moss-ok)' },
  '.cm-gusto-dot.is-failed': { background: 'var(--moss-err)' },
  '.cm-gusto-dot.is-unknown': {
    background: 'transparent',
    boxShadow: 'inset 0 0 0 1.5px var(--moss-ink4)',
  },
});

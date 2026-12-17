// The debuggers of extensions. Enigma starts a run: the extension makes its configuration complete, the tasks
// before it run, and the adapter of the extension starts here, behind the fence. Enigma then speaks the Debug
// Adapter Protocol with it, and each message goes through this file.
'use strict';

const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { CancellationTokenSource, Disposable, EventEmitter, Uri } = require('./base.cjs');
const { Wire } = require('./wire.cjs');
const T = require('./types.cjs');

/** The requests of extensions have numbers from here: those of Enigma stay below. */
const OWN = 1e9;
/** The events of the protocol. Another one belongs to the extension. */
const KNOWN = new Set(`breakpoint capabilities continued exited initialized invalidated loadedSource memory module output process
  progressEnd progressStart progressUpdate stopped terminated thread`.split(/\s+/));

/** A word of a command line, as a shell reads it. */
const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

const texts = (env) => Object.fromEntries(Object.entries(env ?? {}).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => [k, String(v)]));

/** End a process and what it started. */
function kill(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const group = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {}
  };
  group('SIGTERM');
  const late = setTimeout(() => group('SIGKILL'), 1500);
  child.once('exit', () => clearTimeout(late));
}

class Debug {
  constructor(host) {
    this.host = host;
    this.on = Object.fromEntries(['start', 'end', 'active', 'custom'].map((k) => [k, new EventEmitter()]));
    /** By type; "*" is for every type. */
    this.providers = new Map();
    this.trackers = new Map();
    this.factories = new Map();
    /** The runs of Enigma, by its key. */
    this.runs = new Map();
    /** What extensions want to start: Enigma asks for it by its key, and again for a restart of yours. */
    this.wanted = new Map();
    /** The terminals of programs, by name: the next run of the same name takes the place. */
    this.terminals = new Map();
  }
  get active() {
    return [...this.runs.values()].filter((r) => r.on).at(-1)?.session;
  }

  // ---- What extensions register ----

  provider(type, provider, trigger) {
    return this.join(this.providers, type, { provider, trigger: trigger ?? 1 });
  }
  tracker(type, factory) {
    return this.join(this.trackers, type, factory);
  }
  join(map, type, one) {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(one);
    return new Disposable(() => map.get(type).delete(one));
  }
  factory(type, factory) {
    this.factories.set(type, factory);
    return new Disposable(() => this.factories.get(type) === factory && this.factories.delete(type));
  }
  of(map, type) {
    return [...(map.get(type) ?? []), ...(map.get('*') ?? [])];
  }
  /** The extension that has a debugger of a type, and its entry in the manifest. */
  owner(type) {
    for (const x of this.host.extensions.values()) {
      const d = [].concat(x.manifest.contributes?.debuggers ?? []).find((e) => e?.type === type);
      if (d && x.state !== 'failed') return { x, d };
    }
    return null;
  }

  // ---- A run ----

  /** The configurations for a new launch.json. */
  async first(type) {
    const own = this.owner(type);
    if (!own) return [];
    await this.wake(own.x, type, 'onDebugInitialConfigurations');
    const out = [];
    for (const { provider, trigger } of this.of(this.providers, type))
      if (trigger === 1) out.push(...((await provider.provideDebugConfigurations?.(this.folder(), new CancellationTokenSource().token)) ?? []));
    if (out.length) return out;
    return Array.isArray(own.d.initialConfigurations) ? own.d.initialConfigurations : [];
  }
  folder() {
    const { root } = this.host;
    return root ? { uri: Uri.file(root), name: path.basename(root), index: 0 } : undefined;
  }
  async wake(x, type, ...more) {
    const { host } = this;
    await host.wake('onDebug', `onDebugResolve:${type}`, `onDebugAdapterProtocolTracker:${type}`, ...more);
    if (x.state === 'waiting' || x.state === 'starting') await host.activate(x, `onDebug:${type}`).catch(() => {});
    if (x.state === 'failed') throw new Error(`${x.name} did not start: ${x.error}`);
  }

  async open(p) {
    const asked = p.wanted ? this.wanted.get(p.wanted) : { config: p.config, tasks: p.tasks, after: p.after, inputs: p.inputs };
    if (!asked) throw new Error('The extension does not want this any more.');
    const run = { key: p.session, source: new CancellationTokenSource(), children: new Set(), known: new Map(), own: new Map(), next: OWN, on: false, send: null, close: null, trackers: [] };
    this.runs.set(p.session, run);
    const live = () => {
      if (run.source.token.isCancellationRequested) throw new Error('The start was stopped.');
    };
    try {
      const { config, x, d } = await this.complete(run, asked);
      live();
      for (const t of asked.tasks ?? []) await this.task(run, t, asked, config);
      live();
      run.after = (asked.after ?? []).map((t) => () => this.task(run, t, asked, config));
      run.session = this.session(run, config, asked.parent);
      await this.connect(run, config, x, d);
      live();
      run.on = true;
      this.on.start.fire(run.session);
      this.on.active.fire(run.session);
      asked.done?.(true);
      return config;
    } catch (error) {
      asked.done?.(false);
      this.close(run, error);
      // A stop came while the adapter started.
      this.cut(run);
      throw error;
    }
  }

  /** The configuration after the extension had it, with the values of its variables. */
  async complete(run, asked) {
    let config = { name: 'Debug', request: 'launch', ...asked.config };
    const { token } = run.source;
    // An extension can give the work to another of its debuggers: the new type has its say too.
    for (let turn = 0; ; turn++) {
      const { type } = config;
      const own = this.owner(type);
      if (!own) throw new Error(`No extension has a debugger for "${type}".`);
      await this.wake(own.x, type);
      const through = async (step) => {
        for (const { provider } of this.of(this.providers, type)) {
          if (!provider[step]) continue;
          const next = await provider[step](this.folder(), config, token);
          if (!next) throw new Error(`${own.x.name} did not start the program.`);
          config = next;
        }
      };
      await through('resolveDebugConfiguration');
      if (config.type !== type && turn < 4) continue;
      config = await this.fill(config, run, asked, own.d, config);
      await through('resolveDebugConfigurationWithSubstitutedVariables');
      return { config, ...own };
    }
  }

  /** Put the values of variables into every text: "${workspaceFolder}/app". */
  async fill(value, run, asked, d, config) {
    if (typeof value === 'string') {
      let out = '';
      let last = 0;
      for (const m of value.matchAll(/\$\{([^{}]+)\}/g)) {
        if (!run.known.has(m[1])) run.known.set(m[1], await this.variable(m[1], run, asked, d, config));
        out += value.slice(last, m.index) + (run.known.get(m[1]) ?? m[0]);
        last = m.index + m[0].length;
      }
      return out + value.slice(last);
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      const out = [];
      for (const v of value) out.push(await this.fill(v, run, asked, d, config));
      return out;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await this.fill(v, run, asked, d, config);
    return out;
  }
  /** The value of a variable, or undefined for one that Moss does not know: its text stays. */
  async variable(name, run, asked, d, config) {
    const { host } = this;
    const [kind, ...rest] = name.split(':');
    const of = rest.join(':');
    const asks = async (value) => {
      const v = await value;
      if (v === undefined || v === null) throw new Error('You closed the question, so nothing started.');
      return String(v);
    };
    switch (kind) {
      case 'env':
        return process.env[of] ?? '';
      case 'config': {
        const v = host.settings.get(of);
        if (v === undefined || v === null || typeof v === 'object') throw new Error(`The setting ${of} has no value to put in "\${${name}}".`);
        return String(v);
      }
      case 'command':
        return asks(host.execute(d?.variables?.[of] ?? of, [config]));
      case 'input': {
        const i = (asked.inputs ?? []).find((x) => x?.id === of);
        if (!i) throw new Error(`The file names the input "${of}", and does not say what it is.`);
        if (i.type === 'command') return asks(host.execute(i.command, i.args === undefined ? [] : [i.args]));
        if (i.type === 'pickString') {
          const items = (i.options ?? []).map((o) => (typeof o === 'string' ? { label: o, value: o } : o));
          return asks(host.window.pick(items, { placeHolder: i.description }, run.source.token).then((x) => x?.value));
        }
        return asks(host.window.input({ prompt: i.description, value: i.default, password: i.password === true }, run.source.token));
      }
    }
    const root = host.root ?? '';
    switch (name) {
      case 'workspaceFolder':
      case 'workspaceRoot':
      case 'cwd':
        return root;
      case 'workspaceFolderBasename':
        return path.basename(root);
      case 'userHome':
        return process.env.HOME ?? '';
      case 'pathSeparator':
      case '/':
        return path.sep;
      case 'execPath':
        return process.execPath;
    }
    if (!/^(file|relativeFile|lineNumber|selectedText)/.test(name)) return undefined;
    const editor = host.window.active;
    const file = editor?.document.uri.scheme === 'file' ? editor.document.fileName : null;
    if (!file) throw new Error(`It is for the file in front ("\${${name}}"). Open the file, and start it again.`);
    const dir = path.dirname(file);
    return {
      file, fileDirname: dir, fileBasename: path.basename(file), fileBasenameNoExtension: path.basename(file, path.extname(file)), fileExtname: path.extname(file), fileWorkspaceFolder: root, fileDirnameBasename: path.basename(dir),
      relativeFile: path.relative(root, file), relativeFileDirname: path.relative(root, dir) || '.', lineNumber: String(editor.selection.active.line + 1), selectedText: editor.document.getText(editor.selection),
    }[name];
  }

  /** A task of tasks.json that goes before or after the program. Its output shows with the one of the run. */
  async task(run, raw, asked, config) {
    const t = await this.fill(raw, run, asked, null, config);
    const word = (a) => (a && typeof a === 'object' ? String(a.value) : String(a));
    const args = (t.args ?? []).map(word);
    const name = t.label ?? word(t.command ?? 'task');
    if (!t.command) return;
    const line = [word(t.command), ...args.map(quote)].join(' ');
    this.say(run, `${line}\n`);
    const options = { cwd: path.resolve(this.host.root ?? '/', t.options?.cwd ?? '.'), env: { ...process.env, ...texts(t.options?.env) }, stdio: ['ignore', 'pipe', 'pipe'], detached: true };
    const child = t.type === 'process' ? spawn(word(t.command), args, options) : spawn('/bin/zsh', ['-c', line], options);
    run.children.add(child);
    child.stdout.on('data', (b) => this.say(run, b.toString('utf8'), 'stdout'));
    child.stderr.on('data', (b) => this.say(run, b.toString('utf8'), 'stderr'));
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    run.children.delete(child);
    if (code !== 0) throw new Error(`The task "${name}" failed (exit code ${code ?? 'none'}), so the program did not start.`);
  }

  // ---- The adapter ----

  async connect(run, config, x, d) {
    const own = { ...d, ...(process.platform === 'darwin' ? d.osx : d.linux) };
    const there = (p) => (p.startsWith('.') || !path.isAbsolute(p) ? path.join(x.dir, p) : p);
    const runtime = own.runtime && (own.runtime === 'node' ? process.execPath : own.runtime.startsWith('.') ? there(own.runtime) : own.runtime);
    const program = own.program && there(own.program);
    const named = runtime || program ? new T.DebugAdapterExecutable(runtime ?? program, [...(runtime ? [...(own.runtimeArgs ?? []), ...(program ? [program] : [])] : []), ...(own.args ?? [])]) : undefined;
    const factory = this.factories.get(config.type);
    const a = (await factory?.createDebugAdapterDescriptor(run.session, named)) ?? named;
    if (!a) throw new Error(`${x.name} gave no debug adapter.`);
    for (const f of this.of(this.trackers, config.type)) {
      const t = await f.createDebugAdapterTracker(run.session);
      if (t) run.trackers.push(t);
    }
    this.track(run, 'onWillStartSession');
    const heard = (m) => this.heard(run, m);
    const over = (way) => {
      const wire = new Wire(way, way, heard);
      way.on('error', (error) => this.close(run, error));
      way.on('close', () => this.close(run));
      run.send = (m) => wire.write(m);
      run.close = () => way.destroy();
      return new Promise((resolve, reject) => {
        way.once('connect', resolve);
        way.once('error', reject);
      });
    };
    if (a instanceof T.DebugAdapterServer) return over(net.connect(a.port, a.host ?? '127.0.0.1'));
    if (a instanceof T.DebugAdapterNamedPipeServer) return over(net.connect(a.path));
    if (a instanceof T.DebugAdapterInlineImplementation) {
      const it = a.implementation;
      it.onDidSendMessage(heard);
      run.send = (m) => it.handleMessage(m);
      run.close = () => it.dispose?.();
      return;
    }
    const child = spawn(a.command, a.args ?? [], { cwd: a.options?.cwd ?? this.host.root ?? undefined, env: { ...process.env, ...texts(a.options?.env) }, stdio: 'pipe', detached: true });
    const wire = new Wire(child.stdout, child.stdin, heard);
    child.stdin.on('error', () => {});
    let last = '';
    child.stderr.on('data', (b) => {
      last = (last + b.toString('utf8')).slice(-2000);
    });
    child.once('exit', (code) => {
      this.track(run, 'onExit', code ?? undefined, undefined);
      // What it wrote at the end says why it fell.
      if (code && last.trim()) this.say(run, last, 'stderr');
      this.close(run);
    });
    run.send = (m) => wire.write(m);
    run.close = () => kill(child);
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (error) => reject(new Error(`The debugger of ${x.name} did not start: ${error.message}`)));
    });
  }
  track(run, step, ...args) {
    for (const t of run.trackers)
      try {
        t[step]?.(...args);
      } catch (error) {
        this.host.failed(null, error, 'debugger');
      }
  }

  // ---- The messages ----

  toEnigma(run, message) {
    this.host.send('moss/debugHeard', { session: run.key, message });
  }
  say(run, output, category = 'console') {
    if (!run.key) return this.host.log(null, 'Moss', output);
    this.toEnigma(run, { seq: 0, type: 'event', event: 'output', body: { category, output } });
  }
  /** What an extension writes into the console of its program. */
  print(text) {
    const run = [...this.runs.values()].filter((r) => r.on).at(-1);
    if (run) this.say(run, String(text));
  }
  /** A message of Enigma for the adapter. */
  tell(key, message) {
    const run = this.runs.get(key);
    if (!run?.send) return;
    this.track(run, 'onWillReceiveMessage', message);
    run.send(message);
  }
  /** A message of the adapter. */
  heard(run, m) {
    if (!this.runs.has(run.key) || !m || typeof m !== 'object') return;
    this.track(run, 'onDidSendMessage', m);
    if (m.type === 'response' && run.own.has(m.request_seq)) {
      const done = run.own.get(m.request_seq);
      run.own.delete(m.request_seq);
      return m.success ? done.resolve(m.body) : done.reject(new Error(m.message ?? m.body?.error?.format ?? 'The debugger said no.'));
    }
    if (m.type === 'request') return void this.reverse(run, m);
    if (m.type === 'event' && !KNOWN.has(m.event)) this.on.custom.fire({ session: run.session, event: m.event, body: m.body });
    this.toEnigma(run, m);
  }
  ask(run, command, args) {
    if (!run.send || !this.runs.has(run.key)) return Promise.reject(new Error('The program does not run now.'));
    const seq = run.next++;
    return new Promise((resolve, reject) => {
      run.own.set(seq, { resolve, reject });
      const message = { seq, type: 'request', command, arguments: args };
      this.track(run, 'onWillReceiveMessage', message);
      run.send(message);
    });
  }
  /** Something that the adapter wants from Moss. */
  async reverse(run, m) {
    const answer = (x) => run.send?.({ seq: run.next++, type: 'response', request_seq: m.seq, command: m.command, success: true, ...x });
    const p = m.arguments ?? {};
    try {
      if (m.command === 'runInTerminal') {
        const name = p.title || run.session.name;
        this.terminals.get(name)?.dispose();
        const t = this.host.window.terminal({ name, cwd: p.cwd || undefined, env: p.env }, undefined, undefined, undefined);
        this.terminals.set(name, t);
        t.show(true);
        t.sendText((p.args ?? []).map((a) => (p.argsCanBeInterpretedByShell ? a : quote(a))).join(' '));
        return answer({ body: {} });
      }
      if (m.command === 'startDebugging') {
        const ok = await this.start({ ...p.configuration, request: p.request ?? 'launch' }, { parentSession: run.session });
        return answer(ok ? { body: {} } : { success: false, message: 'Moss did not start it.' });
      }
      answer({ success: false, message: 'Moss does not support this request.' });
    } catch (error) {
      answer({ success: false, message: String(error?.message ?? error) });
    }
  }

  /** The run ended: the adapter fell, Enigma let it go, or the extension wants it. */
  close(run, error) {
    if (this.runs.get(run.key) !== run) return;
    this.runs.delete(run.key);
    run.source.cancel();
    if (error) this.track(run, 'onError', error);
    this.track(run, 'onWillStopSession');
    for (const c of run.children) kill(c);
    for (const { reject } of run.own.values()) reject(new Error('The program ended.'));
    run.own.clear();
    this.cut(run);
    this.host.send('moss/debugEnded', { session: run.key });
    if (!run.on) return;
    this.on.end.fire(run.session);
    this.on.active.fire(this.active);
    // A task after the program has no run any more: its words go into the log.
    run.key = null;
    (async () => {
      for (const t of run.after ?? []) await t();
    })().catch((e) => this.host.failed(null, e, 'after the program'));
  }

  /** End the adapter, once. */
  cut(run) {
    const end = run.close;
    run.close = run.send = null;
    try {
      end?.();
    } catch {}
  }

  // ---- What extensions hold and start ----

  session(run, config, parent) {
    const me = this;
    return {
      id: run.key, type: config.type, name: config.name, workspaceFolder: this.folder(), configuration: config, parentSession: parent,
      customRequest: (command, args) => me.ask(run, command, args),
      getDebugProtocolBreakpoint: async () => undefined,
    };
  }
  /** Start a configuration of an extension, or one of launch.json by its name. True when it started. */
  async start(what, options) {
    if (typeof what === 'string') return Boolean(await this.host.ask('debug', { name: what }));
    if (!what?.type) return false;
    const key = `w${this.host.nextId++}`;
    const parent = options?.parentSession ?? (options?.customRequest ? options : undefined);
    // The screens say at once if they start it, and the run says later how that went.
    return new Promise((done) => {
      if (this.wanted.size >= 50) this.wanted.delete(this.wanted.keys().next().value);
      this.wanted.set(key, { config: { ...what, ...(options?.noDebug ? { noDebug: true } : {}) }, parent, done });
      this.host.ask('debug', { key, name: what.name ?? what.type, debugger: what.type }).then((ok) => {
        if (!ok && this.wanted.delete(key)) done(false);
      });
    });
  }
  /** Enigma let a run go. */
  ended(key) {
    const run = this.runs.get(key);
    if (run) this.close(run);
  }
  async stop(session) {
    for (const run of [...this.runs.values()]) {
      if (!run.on || (session && run.session !== session)) continue;
      const bye = this.ask(run, 'disconnect', { terminateDebuggee: run.session.configuration.request !== 'attach' });
      await Promise.race([bye.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
      this.close(run);
    }
  }
  end() {
    for (const run of [...this.runs.values()]) this.close(run);
  }
}

module.exports = { Debug, quote };

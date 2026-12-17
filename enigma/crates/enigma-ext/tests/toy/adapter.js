// A debug adapter that runs a file line by line: `name = 3`, `print(name)`, `fail(text)`.
const fs = require('node:fs');
const path = require('node:path');

let buffer = Buffer.alloc(0);
let seq = 1;
let lines = [];
let at = 0;
let config = {};
let launch = null;
const marks = new Map();
const vars = new Map();

const send = (m) => {
  const body = Buffer.from(JSON.stringify({ seq: seq++, ...m }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const event = (name, body) => send({ type: 'event', event: name, body });
const answer = (r, body) => send({ type: 'response', request_seq: r.seq, command: r.command, success: true, body });
const refuse = (r, message) => send({ type: 'response', request_seq: r.seq, command: r.command, success: false, message });
const value = (text) => (vars.has(text.trim()) ? vars.get(text.trim()) : text.trim());
const stop = (reason, text) => event('stopped', { reason, threadId: 1, allThreadsStopped: true, text });

function end(code) {
  event('exited', { exitCode: code });
  event('terminated');
}
/** Run until a breakpoint, or only one line. */
function go(one) {
  for (let first = true; ; first = false) {
    if (at >= lines.length) return end(0);
    const here = (marks.get(config.program) ?? []).includes(at + 1);
    if (!first && one) return stop('step');
    if (!first && here) return stop('breakpoint');
    const line = lines[at];
    const set = /^\s*(\w+) = (.*)$/.exec(line);
    const call = /^\s*(print|fail)\((.*)\)\s*$/.exec(line);
    if (set) vars.set(set[1], value(set[2]));
    if (call?.[1] === 'print') event('output', { category: 'stdout', output: `${value(call[2])}\n` });
    if (call?.[1] === 'fail') {
      event('output', { category: 'stderr', output: `${value(call[2])}\n` });
      return end(1);
    }
    at++;
  }
}

const does = {
  initialize: (r) => answer(r, { supportsConfigurationDoneRequest: true }),
  launch(r) {
    config = r.arguments;
    if (!fs.existsSync(config.program)) return refuse(r, `There is no file ${path.basename(config.program)}.`);
    lines = fs.readFileSync(config.program, 'utf8').split('\n');
    launch = r;
    event('initialized');
  },
  setBreakpoints(r) {
    const wanted = (r.arguments.breakpoints ?? []).map((b) => b.line);
    marks.set(r.arguments.source.path, wanted);
    answer(r, { breakpoints: wanted.map((line) => ({ verified: true, line })) });
  },
  setExceptionBreakpoints: (r) => answer(r, {}),
  configurationDone(r) {
    answer(r, {});
    answer(launch, {});
    event('linesReady', { count: lines.length });
    event('output', { category: 'console', output: `${config.greeting}; count ${config.count}; ${config.seen === config.program}\n` });
    if ((marks.get(config.program) ?? []).includes(1)) stop('breakpoint');
    else go(false);
  },
  threads: (r) => answer(r, { threads: [{ id: 1, name: 'main' }] }),
  stackTrace: (r) => answer(r, { stackFrames: [{ id: 1, name: 'main', line: at + 1, column: 1, source: { path: config.program } }], totalFrames: 1 }),
  scopes: (r) => answer(r, { scopes: [{ name: 'Locals', variablesReference: 1, expensive: false }] }),
  variables: (r) => answer(r, { variables: [...vars].map(([name, v]) => ({ name, value: v, type: 'number', variablesReference: 0 })) }),
  evaluate: (r) => (vars.has(r.arguments.expression) ? answer(r, { result: vars.get(r.arguments.expression), type: 'number', variablesReference: 0 }) : refuse(r, `${r.arguments.expression} has no value here`)),
  continue(r) {
    answer(r, { allThreadsContinued: true });
    go(false);
  },
  next(r) {
    answer(r, {});
    go(true);
  },
  disconnect(r) {
    answer(r, {});
    process.exit(0);
  },
};

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf('\r\n\r\n');
    if (head < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.toString('latin1', 0, head))[1]);
    if (buffer.length < head + 4 + length) return;
    const r = JSON.parse(buffer.toString('utf8', head + 4, head + 4 + length));
    buffer = buffer.subarray(head + 4 + length);
    if (does[r.command]) does[r.command](r);
    else refuse(r, `no ${r.command}`);
  }
});

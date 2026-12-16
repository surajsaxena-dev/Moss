// A tiny language server for the tests. It speaks LSP over stdio.
let buffer = Buffer.alloc(0);
const send = (m) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...m }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const diag = (uri, message) =>
  send({
    method: 'textDocument/publishDiagnostics',
    params: {
      uri,
      diagnostics: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
          severity: 1,
          message,
          source: 'fake',
        },
      ],
    },
  });
let lastUri = '';
// The texts of the open files, for the answers that need the text (rename, signature help).
const texts = new Map();
const WORD = /[A-Za-z0-9_$]/;
/** The word at a place of a text: its start and its end in the line, and the word. */
function wordAt(text, pos) {
  const line = text.split('\n')[pos.line] ?? '';
  let a = Math.min(pos.character, line.length);
  let b = a;
  while (a > 0 && WORD.test(line[a - 1])) a--;
  while (b < line.length && WORD.test(line[b])) b++;
  return a === b ? null : { start: a, end: b, word: line.slice(a, b) };
}
const range = (line, a, b) => ({ start: { line, character: a }, end: { line, character: b } });
const sibling = (uri, name) => uri.replace(/[^/]+$/, name);
/** Each whole-word match of a word in a text, as a range. */
function matches(text, word) {
  const out = [];
  text.split('\n').forEach((line, n) => {
    const re = new RegExp(`(?<![A-Za-z0-9_$])${word.replace(/\$/g, '\\$')}(?![A-Za-z0-9_$])`, 'g');
    for (const m of line.matchAll(re)) out.push(range(n, m.index, m.index + word.length));
  });
  return out;
}
function handleSymbols(m) {
  const uri = m.params?.textDocument?.uri ?? '';
  const text = texts.get(uri) ?? '';
  const pos = m.params?.position;
  const w = pos ? wordAt(text, pos) : null;
  switch (m.method) {
    case 'textDocument/prepareRename':
      send({
        id: m.id,
        result: w ? { range: range(pos.line, w.start, w.end), placeholder: w.word } : null,
      });
      return true;
    case 'textDocument/rename': {
      if (!w) {
        send({ id: m.id, result: null });
        return true;
      }
      const edits = matches(text, w.word).map((r) => ({ range: r, newText: m.params.newName }));
      const other = text.includes('RENAME-ALSO')
        ? [{ range: range(0, 0, w.word.length), newText: m.params.newName }]
        : [];
      if (text.includes('FILE-RENAME')) {
        send({
          id: m.id,
          result: {
            documentChanges: [
              { textDocument: { uri, version: null }, edits },
              { kind: 'rename', oldUri: uri, newUri: sibling(uri, `${m.params.newName}.java`) },
            ],
          },
        });
      } else {
        const changes = { [uri]: edits };
        if (other.length > 0) changes[sibling(uri, 'Helper.java')] = other;
        send({ id: m.id, result: { changes } });
      }
      return true;
    }
    case 'textDocument/signatureHelp': {
      // The call that the caret is in: the last "(" that is not closed, and the commas after it.
      const before = (text.split('\n')[pos.line] ?? '').slice(0, pos.character);
      let open = -1;
      const stack = [];
      for (let i = 0; i < before.length; i++) {
        if (before[i] === '(') stack.push(i);
        else if (before[i] === ')') stack.pop();
      }
      open = stack.length > 0 ? stack[stack.length - 1] : -1;
      if (open < 0) {
        send({ id: m.id, result: null });
        return true;
      }
      const commas = (before.slice(open + 1).match(/,/g) ?? []).length;
      send({
        id: m.id,
        result: {
          signatures: [
            {
              label: 'total(price: number, qty: number): number',
              documentation: { kind: 'markdown', value: 'The total of an order.' },
              parameters: [
                { label: 'price: number' },
                { label: 'qty: number', documentation: 'How many.' },
              ],
            },
          ],
          activeSignature: 0,
          activeParameter: Math.min(commas, 1),
        },
      });
      return true;
    }
    case 'textDocument/implementation': {
      const many = w?.word === 'run';
      const places = [{ uri: sibling(uri, 'Helper.java'), range: range(0, 6, 12) }];
      if (many) places.push({ uri, range: range(1, 2, 8) });
      send({ id: m.id, result: places });
      return true;
    }
    case 'textDocument/typeDefinition':
      send({ id: m.id, result: [{ uri: sibling(uri, 'Helper.java'), range: range(0, 6, 12) }] });
      return true;
    case 'textDocument/prepareCallHierarchy':
      send({
        id: m.id,
        result: w
          ? [
              {
                name: w.word,
                kind: 6,
                detail: 'Main',
                uri,
                range: range(pos.line, 0, 40),
                selectionRange: range(pos.line, w.start, w.end),
                data: { word: w.word },
              },
            ]
          : null,
      });
      return true;
    case 'callHierarchy/incomingCalls':
      send({
        id: m.id,
        result: [
          {
            from: {
              name: 'checkout',
              kind: 12,
              uri: sibling(m.params.item.uri, 'Helper.java'),
              range: range(0, 0, 30),
              selectionRange: range(0, 6, 14),
            },
            fromRanges: [],
          },
          {
            from: {
              name: 'report',
              kind: 6,
              uri: m.params.item.uri,
              range: range(2, 0, 30),
              selectionRange: range(2, 4, 10),
            },
            fromRanges: [],
          },
        ],
      });
      return true;
    case 'callHierarchy/outgoingCalls':
      send({
        id: m.id,
        result: [
          {
            to: {
              name: 'round',
              kind: 6,
              uri: sibling(m.params.item.uri, 'Helper.java'),
              range: range(0, 0, 30),
              selectionRange: range(0, 12, 17),
            },
            fromRanges: [],
          },
        ],
      });
      return true;
    default:
      return false;
  }
}
function handle(m) {
  if (m.method === 'textDocument/didOpen')
    texts.set(m.params.textDocument.uri, m.params.textDocument.text);
  else if (m.method === 'textDocument/didChange')
    texts.set(m.params.textDocument.uri, m.params.contentChanges?.at(-1)?.text ?? '');
  if (m.id !== undefined && m.method && handleSymbols(m)) return;
  if (m.method === 'initialize') {
    send({
      id: m.id,
      result: {
        capabilities: {
          hoverProvider: true,
          definitionProvider: true,
          textDocumentSync: 1,
          renameProvider: { prepareProvider: true },
          signatureHelpProvider: { triggerCharacters: ['(', ','] },
          implementationProvider: true,
          typeDefinitionProvider: true,
          callHierarchyProvider: true,
        },
      },
    });
  } else if (m.method === 'textDocument/didOpen') {
    lastUri = m.params.textDocument.uri;
    diag(lastUri, `opened ${m.params.textDocument.text.length}`);
    // The Vue server asks its client for the answers of a TypeScript server.
    if (m.params.textDocument.text.includes('ASK-TSSERVER'))
      send({ method: 'tsserver/request', params: [[41, '_vue:projectInfo', {}], 'junk'] });
    send({ id: 'srv1', method: 'workspace/applyEdit', params: { edit: { changes: {} } } });
  } else if (m.id === 'srv1') {
    diag(lastUri, `applyEdit ${JSON.stringify(m.result)}`);
  } else if (m.method === 'tsserver/response') {
    diag(lastUri, `tsserver ${JSON.stringify(m.params)}`);
  } else if (m.method === 'textDocument/didChange') {
    diag(m.params.textDocument.uri, `changed v${m.params.textDocument.version}`);
  } else if (m.method === 'textDocument/hover') {
    send({
      id: m.id,
      result: {
        contents: {
          kind: 'markdown',
          value: `hover at ${m.params.position.line}:${m.params.position.character}`,
        },
      },
    });
  } else if (m.method === 'textDocument/definition') {
    const inRepo = m.params.textDocument.uri.replace(/[^/]+$/, 'other.fake');
    send({
      id: m.id,
      result: [
        {
          uri: inRepo,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
        },
        {
          targetUri: 'file:///usr/lib/types/outside.d.fake',
          targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
        // A server that names a path itself: the kernel must not take it as a checked path.
        {
          uri: 'file:///usr/lib/types/x.fake',
          path: '../../etc/passwd',
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      ],
    });
  } else if (m.method === 'shutdown') {
    send({ id: m.id, result: null });
  } else if (m.method === 'exit') {
    process.exit(0);
  } else if (m.id !== undefined && m.method) {
    send({ id: m.id, error: { code: -32601, message: 'no' } });
  }
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf('\r\n\r\n');
    if (head < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
    if (buffer.length < head + 4 + len) return;
    const body = buffer.subarray(head + 4, head + 4 + len).toString();
    buffer = buffer.subarray(head + 4 + len);
    handle(JSON.parse(body));
  }
});

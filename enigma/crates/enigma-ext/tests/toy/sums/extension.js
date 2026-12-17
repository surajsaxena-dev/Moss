// A toy notebook: each part of the file between blank lines is a cell, one that starts with "#" is a text.
// Its kernel knows sums, "bars 3 5 2", "wait" (until you stop it) and "fail".
const vscode = require('vscode');
const { NotebookCellData, NotebookCellKind, NotebookCellOutput, NotebookCellOutputItem, NotebookData, NotebookEdit } = vscode;

const read = (bytes) => {
  const cells = new TextDecoder().decode(bytes).split(/\n\n+/).filter((t) => t.trim());
  return new NotebookData(
    cells.map((t) => {
      const [text, result] = t.trim().split('\n=> ');
      if (text.startsWith('#')) return new NotebookCellData(NotebookCellKind.Markup, text, 'markdown');
      const cell = new NotebookCellData(NotebookCellKind.Code, text, 'sums');
      if (result) cell.outputs = [new NotebookCellOutput([NotebookCellOutputItem.text(result)])];
      return cell;
    }),
  );
};
const write = (data) => {
  const result = (c) => c.outputs?.[0]?.items.find((i) => i.mime === 'text/plain');
  return new TextEncoder().encode(`${data.cells.map((c) => c.value + (result(c) ? `\n=> ${new TextDecoder().decode(result(c).data)}` : '')).join('\n\n')}\n`);
};

exports.activate = (context) => {
  const log = vscode.window.createOutputChannel('Sums');
  const bars = vscode.notebooks.createRendererMessaging('sums-bars');
  let order = 0;
  const run = async (cells, notebook, kernel) => {
    for (const cell of cells) {
      const go = kernel.createNotebookCellExecution(cell);
      go.executionOrder = ++order;
      go.start(Date.now());
      const text = cell.document.getText().trim();
      try {
        if (text === 'fail') throw new TypeError('No sum here');
        if (text === 'wait') {
          await go.appendOutput(new NotebookCellOutput([NotebookCellOutputItem.stdout('waiting\n')]));
          await new Promise((done) => go.token.onCancellationRequested(done));
          go.end(undefined, Date.now());
          continue;
        }
        const numbers = text.match(/\d+/g).map(Number);
        const items = [NotebookCellOutputItem.text(String(numbers.reduce((a, b) => a + b, 0)))];
        if (text.startsWith('bars')) items.unshift(NotebookCellOutputItem.json({ numbers, path: 'kept as it is' }, 'application/vnd.sums.bars+json'));
        await go.replaceOutput([new NotebookCellOutput(items)]);
        go.end(true, Date.now());
      } catch (error) {
        await go.replaceOutput(new NotebookCellOutput([NotebookCellOutputItem.error(error)]));
        go.end(false, Date.now());
      }
    }
  };
  const book = vscode.notebooks.createNotebookController('sums', 'sums-book', 'Sums', run);
  book.supportedLanguages = ['sums', 'plaintext'];
  const other = vscode.notebooks.createNotebookController('sums-any', 'jupyter-notebook', 'Sums for Jupyter', run);
  const say = (what) => (n) => log.appendLine(`${what} ${n.uri.path.split('/').pop()} ${n.getCells().map((c) => `${c.kind}:${c.document.languageId}`).join(' ')}`);
  context.subscriptions.push(
    book, other,
    vscode.workspace.registerNotebookSerializer('sums-book', { deserializeNotebook: read, serializeNotebook: write }),
    vscode.workspace.onDidOpenNotebookDocument(say('open')),
    vscode.workspace.onDidSaveNotebookDocument(say('saved')),
    vscode.workspace.onDidCloseNotebookDocument(say('closed')),
    book.onDidChangeSelectedNotebooks((e) => log.appendLine(`kernel ${e.selected}`)),
    vscode.workspace.onDidChangeNotebookDocument((e) => {
      for (const c of e.contentChanges) log.appendLine(`cells ${c.range.start}-${c.range.end} -${c.removedCells.length} +${c.addedCells.length}`);
      for (const c of e.cellChanges) if (c.document) log.appendLine(`text ${c.cell.index} ${c.document.getText()}`);
    }),
    bars.onDidReceiveMessage(({ message }) => {
      log.appendLine(`pressed ${message.pressed}`);
      bars.postMessage({ heard: message.pressed });
    }),
    vscode.languages.registerHoverProvider({ notebookType: 'sums-book', language: 'sums' }, { provideHover: () => new vscode.Hover('a sum') }),
    vscode.commands.registerCommand('sums.new', async () => {
      const made = await vscode.workspace.openNotebookDocument('sums-book', new NotebookData([new NotebookCellData(NotebookCellKind.Code, '1 + 1', 'sums')]));
      await vscode.window.showNotebookDocument(made);
    }),
    vscode.commands.registerCommand('sums.total', async () => {
      const { notebook } = vscode.window.activeNotebookEditor;
      const edit = new vscode.WorkspaceEdit();
      const all = notebook.getCells().flatMap((c) => (c.kind === NotebookCellKind.Code ? (c.document.getText().match(/\d+/g) ?? []) : []));
      edit.set(notebook.uri, [NotebookEdit.insertCells(notebook.cellCount, [new NotebookCellData(NotebookCellKind.Code, all.join(' + '), 'sums')])]);
      log.appendLine(`added ${await vscode.workspace.applyEdit(edit)} ${notebook.cellCount}`);
    }),
  );
};

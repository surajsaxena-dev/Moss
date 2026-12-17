/**
 * End to end: an extension that runs its code in Moss (enigma-ext, host/), on the dev server.
 *
 * The pretend extension "Helper" uses what most extensions use: problems, completions, a formatter, text
 * in the editor, a message, a list, a field, a page, a tree, the status, a key, a setting and a log.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Extension, PretendGallery } from './gallery.ts';
import {
  type Env,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  PANES,
  shot,
  startEnv,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = `${LOOK?.pastel ? 'pastel' : 'dark'}${LOOK?.width ? `-${LOOK.width}` : ''}`;

const MAIN = `
const vscode = require('vscode');
exports.activate = (context) => {
  const log = vscode.window.createOutputChannel('Helper');
  log.appendLine('Helper is ready');
  const found = vscode.languages.createDiagnosticCollection('helper');
  const shade = vscode.window.createTextEditorDecorationType({
    after: { margin: '0 0 0 2em', color: new vscode.ThemeColor('editorWarning.foreground') },
  });
  const look = (doc) => {
    const out = [];
    for (let i = 0; i < doc.lineCount; i++) {
      const at = doc.lineAt(i).text.indexOf('FIXME');
      if (at >= 0) out.push(new vscode.Diagnostic(new vscode.Range(i, at, i, at + 5), 'Something to fix', vscode.DiagnosticSeverity.Warning));
    }
    found.set(doc.uri, out);
    for (const e of vscode.window.visibleTextEditors)
      if (e.document === doc) e.setDecorations(shade, out.map((d) => ({ range: d.range, renderOptions: { after: { contentText: 'Helper: ' + d.message } } })));
  };
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
  status.name = 'Helper';
  status.text = '$(check) Helper is on';
  status.command = 'helper.status';
  status.show();
  const ts = { language: 'typescript' };
  const greeting = () => vscode.workspace.getConfiguration('helper').get('greeting');
  context.subscriptions.push(
    log, found, status,
    vscode.workspace.onDidChangeTextDocument((e) => look(e.document)),
    vscode.workspace.onDidOpenTextDocument(look),
    vscode.window.onDidChangeActiveTextEditor((e) => e && look(e.document)),
    vscode.languages.registerCompletionItemProvider(ts, {
      provideCompletionItems() {
        const item = new vscode.CompletionItem('zhelper', vscode.CompletionItemKind.Function);
        item.detail = 'From Helper';
        item.insertText = new vscode.SnippetString('zhelper(\${1:name})');
        item.additionalTextEdits = [vscode.TextEdit.insert(new vscode.Position(0, 0), "import { zhelper } from 'helper';\\n")];
        return [item];
      },
    }),
    vscode.languages.registerDocumentFormattingEditProvider('markdown', {
      provideDocumentFormattingEdits: (doc) => [vscode.TextEdit.replace(new vscode.Range(0, 0, doc.lineCount, 0), doc.getText().trim().replace(/\\n{2,}/g, '\\n\\n') + '\\n')],
    }),
    vscode.commands.registerCommand('helper.status', () => vscode.window.showInformationMessage('Pressed the status')),
    vscode.commands.registerCommand('helper.greet', async () => {
      const go = await vscode.window.showInformationMessage(greeting() + ' from Helper', 'Choose a fruit');
      if (!go) return;
      const fruit = await vscode.window.showQuickPick([
        { label: 'Apple', description: 'red' }, { label: 'Banana', description: 'yellow' }, { label: 'Cherry', detail: 'Small and sweet' },
      ], { placeHolder: 'A fruit' });
      if (!fruit) return;
      const many = await vscode.window.showInputBox({ prompt: 'How many ' + fruit.label + '?', value: '2', validateInput: (t) => (/^\\d+$/.test(t) ? undefined : 'A number, please') });
      if (many === undefined) return;
      const sure = await vscode.window.showWarningMessage('Buy ' + many + ' ' + fruit.label + '?', { modal: true, detail: 'This is only a test.' }, 'Buy');
      log.appendLine('answer: ' + sure);
      vscode.window.setStatusBarMessage(String(sure));
    }),
    vscode.commands.registerCommand('helper.search', () => { vscode.window.showErrorMessage('Failed to find ripgrep'); }),
    vscode.commands.registerCommand('helper.preview', () => {
      const panel = vscode.window.createWebviewPanel('helper', 'Helper Page', vscode.ViewColumn.Beside, { enableScripts: true });
      panel.webview.onDidReceiveMessage((m) => panel.webview.postMessage('got ' + m));
      panel.webview.html = '<body style="color: var(--vscode-foreground)"><h1 id="t">Hello page</h1><button id="b">Send</button><script>const api = acquireVsCodeApi(); b.onclick = () => api.postMessage("a press"); addEventListener("message", (e) => { t.textContent = e.data; });</script></body>';
    }),
    vscode.window.registerTreeDataProvider('helper.notes', {
      getTreeItem: (n) => {
        const item = new vscode.TreeItem(n.name, n.kids ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon(n.kids ? 'folder' : 'file');
        item.description = n.note;
        return item;
      },
      getChildren: (n) => (n ? n.kids : [{ name: 'First', note: '2 notes', kids: [{ name: 'One' }, { name: 'Two' }] }, { name: 'Last' }]),
    }),
  );
  for (const d of vscode.workspace.textDocuments) look(d);
};
`;

const helper: Extension = {
  id: 'acme.helper',
  name: 'Helper',
  description: 'Helps in many small ways.',
  downloads: 2_400_000,
  color: [70, 130, 200],
  contributes: {
    commands: [
      { command: 'helper.greet', title: 'Greet', category: 'Helper' },
      { command: 'helper.preview', title: 'Open the Page', category: 'Helper' },
      { command: 'helper.search', title: 'Search', category: 'Helper' },
    ],
    keybindings: [{ command: 'helper.preview', key: 'ctrl+alt+u', mac: 'cmd+alt+u' }],
    views: { explorer: [{ id: 'helper.notes', name: 'Helper Notes' }] },
    configuration: {
      title: 'Helper',
      properties: {
        'helper.greeting': { type: 'string', default: 'Hello', description: 'The first word.' },
        'helper.loud': { type: 'boolean', default: false, description: 'Say it louder.' },
        'helper.size': { type: 'string', enum: ['small', 'large'], default: 'small' },
      },
    },
  },
  more: { main: './main.js', activationEvents: ['onStartupFinished'] },
  files: { 'main.js': MAIN },
  readme: '# Helper\n\nIt helps.\n',
};

/** Moss with the pretend gallery and a project. Every other program has no file to come from. */
async function start(name: string) {
  const env = await startEnv({
    name,
    hooks: ({ base }) => {
      const g = new PretendGallery(base);
      g.publish(helper);
      g.answer({ sort: 'downloadCount' }, [helper.id]);
      g.answer({ query: 'helper' }, [helper.id]);
      return { ext: g.hooks(), lsp: { download: { files: {} } } };
    },
  });
  const { root } = makeShopRepo(env.base);
  writeFileSync(join(root, 'note.ts'), '// FIXME later\n');
  const { repo } = await env.engine.mount(root);
  return { env, repo };
}

let env: Env;

beforeAll(async () => {
  ({ env } = await start('exthost'));
});

afterAll(async () => {
  await env?.stop();
});

async function open(at = env) {
  const context = await at.browser.newContext(withLook({ viewport: { width: 1440, height: 900 } }));
  const page = await context.newPage();
  const problems = await openPage(at, page, theme, { [PANES]: '{}' });
  const moss = await openMoss(page, 'soul');
  return { context, page, problems, moss };
}

/** The commands of the extension are in the palette: it runs. */
const runs = async (moss: Locator) => {
  await moss.page().keyboard.press('Meta+Shift+p');
  await moss.getByTestId('code-palette-input').fill('>Helper');
  await moss.getByTestId('code-palette').getByText('Helper: Greet').waitFor({ timeout: 20_000 });
  await moss.page().keyboard.press('Escape');
  await moss.getByTestId('code-palette').waitFor({ state: 'detached' });
};

const command = async (moss: Locator, title: string) => {
  await moss.page().keyboard.press('Meta+Shift+p');
  await moss.getByTestId('code-palette-input').fill(`>${title}`);
  await moss.getByTestId('code-palette').getByText(title).first().waitFor();
  await moss.page().keyboard.press('Enter');
};

describe('An extension with code', () => {
  it('installs, and runs when the project allows it', async () => {
    const { context, page, problems, moss } = await open();
    await page.keyboard.press('Meta+Shift+KeyX');
    await moss.getByTestId('store-search').fill('helper');
    await moss.getByTestId(`ext-card-${helper.id}`).first().locator('.mx-card-open').click();
    await shot(page, `exthost-before-${tag}`);
    await moss.getByTestId(`ext-get-${helper.id}`).click();
    await moss.getByTestId(`ext-have-${helper.id}`).waitFor();
    // Code needs the two consents of the project: changes, and terminals.
    for (const words of ['change files', 'terminal']) {
      const ask = moss.getByRole('dialog').filter({ hasText: words }).last();
      await ask.getByRole('button', { name: 'Allow for this repo' }).click();
    }
    const dialogs = await env.dialogs();
    expect(dialogs.some((d) => d.message.includes('It has code'))).toBe(true);
    await expect
      .poll(() => moss.getByTestId('ext-code').textContent(), { timeout: 20_000 })
      .toContain('It runs in this project.');
    await moss.getByTestId('ext-settings').click();
    await moss.getByTestId('ext-form').getByLabel('Greeting').fill('Good day');
    await page.keyboard.press('Enter');
    await shot(page, `exthost-page-${tag}`);
    await moss.getByTestId('store-close').click();
    await runs(moss);
    await noProblems(page, problems);
    await context.close();
  });

  it('asks with a message, a list, a field and a question', async () => {
    const { context, page, problems, moss } = await open();
    await runs(moss);
    await command(moss, 'Helper: Greet');
    const note = moss.getByTestId('ext-note');
    await note.getByText('Good day from Helper').waitFor();
    await shot(page, `exthost-note-${tag}`);
    await note.getByRole('button', { name: 'Choose a fruit' }).click();
    const input = moss.getByTestId('ext-quick-input');
    await input.waitFor();
    await shot(page, `exthost-list-${tag}`);
    await page.keyboard.type('cher');
    await moss.getByTestId('ext-quick').getByText('Small and sweet').waitFor();
    await page.keyboard.press('Enter');
    await moss.getByText('How many Cherry?').waitFor();
    await input.fill('many');
    await moss.getByText('A number, please').waitFor();
    await shot(page, `exthost-field-${tag}`);
    await input.fill('3');
    await page.keyboard.press('Enter');
    const ask = moss.getByTestId('ext-ask');
    await ask.getByText('Buy 3 Cherry?').waitFor();
    await shot(page, `exthost-ask-${tag}`);
    await ask.getByRole('button', { name: 'Buy', exact: true }).click();
    await ask.waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });

  it('finds problems, completes, and draws in the text', async () => {
    const { context, page, problems, moss } = await open();
    await runs(moss);
    await command(moss, 'Go to File…');
    await moss.getByTestId('code-palette-input').fill('note.ts');
    await moss.getByTestId('code-palette').getByText('note.ts').first().waitFor();
    await page.keyboard.press('Enter');
    const editor = moss.locator('.cm-content').first();
    await editor.getByText('Helper: Something to fix').waitFor();
    await shot(page, `exthost-editor-${tag}`);
    await editor.click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.type('zhel');
    await moss.locator('.cm-tooltip-autocomplete').getByText('zhelper').waitFor();
    // A list that came a moment ago does not take Enter yet (75 ms).
    await page.waitForTimeout(150);
    await page.keyboard.press('Enter');
    await expect.poll(() => editor.textContent()).toContain("import { zhelper } from 'helper';");
    await expect.poll(() => editor.textContent()).toContain('zhelper(name)');
    await noProblems(page, problems);
    await context.close();
  });

  it('shows a page, a tree, the status and its log', async () => {
    const { context, page, problems, moss } = await open();
    await runs(moss);
    await page.keyboard.press('Meta+Alt+KeyU');
    const frame = moss
      .getByTestId('ext-pane')
      .frameLocator('[data-testid="ext-frame"]')
      .frameLocator('#f');
    await frame.getByText('Hello page').waitFor();
    await frame.getByRole('button', { name: 'Send' }).click();
    await frame.getByText('got a press').waitFor();
    await moss.getByTestId('pins-views').click();
    await moss.getByRole('menuitem', { name: 'Helper Notes' }).click();
    const tree = moss.getByTestId('ext-tree-helper.notes');
    await tree.getByText('First').click();
    await tree.getByText('Two').waitFor();
    await shot(page, `exthost-page-tree-${tag}`);
    await moss.getByTestId('ext-pane').getByRole('button', { name: 'Close Helper Page' }).click();
    await moss.getByTestId('ext-pane').waitFor({ state: 'detached' });
    await moss.getByTestId('moss-status-more').click();
    await moss.getByTestId('status-extension').getByText('Helper is on').waitFor();
    await shot(page, `exthost-status-${tag}`);
    await moss.getByTestId('status-extension').getByRole('button').click();
    await moss.getByTestId('ext-note').getByText('Pressed the status').waitFor();
    await command(moss, 'View: Show the Output');
    await moss.getByTestId('output-of').selectOption({ label: 'Helper' });
    await moss.getByTestId('code-output').getByText('Helper is ready').waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('says why a program that it needs did not come, and offers it again', async () => {
    const { env: own, repo } = await start('exttool');
    try {
      await own.engine.grant(repo.id, 'write');
      await own.engine.grant(repo.id, 'shell');
      await own.engine.call('ext.install', { id: helper.id });
      const { page, problems, moss } = await open(own);
      await runs(moss);
      await command(moss, 'Helper: Search');
      const note = moss.getByTestId('ext-note');
      const press = (name: string) => note.getByRole('button', { name }).click();
      await press('Get ripgrep');
      await note.getByText('Moss could not get ripgrep.').waitFor();
      await note.getByText('The test has no file').waitFor();
      await shot(page, `exthost-get-${tag}`);
      await press('Try again');
      // The button goes and comes back: it failed again.
      await expect.poll(async () => (await own.dialogs()).length).toBe(3);
      await press('Try again');
      // A fourth dialog in one minute does not show. The offer stays for later.
      await note.getByText('this Mac has none').waitFor();
      await note.getByRole('button', { name: 'Get ripgrep' }).waitFor();
      await noProblems(page, problems);
    } finally {
      await own.stop();
    }
  });
});

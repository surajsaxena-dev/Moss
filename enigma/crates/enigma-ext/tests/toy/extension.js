// The extension half of a toy debugger: it makes a configuration complete, and listens.
const vscode = require('vscode');

exports.activate = (context) => {
  const log = vscode.window.createOutputChannel('Lines');
  context.subscriptions.push(
    vscode.commands.registerCommand('lines.count', () => '3'),
    vscode.commands.registerCommand('lines.run', async () => {
      const ok = await vscode.debug.startDebugging(undefined, { type: 'lines', request: 'launch', name: 'The open file', program: vscode.window.activeTextEditor.document.fileName });
      log.appendLine(`started ${ok}`);
    }),
    vscode.debug.registerDebugConfigurationProvider('lines', {
      resolveDebugConfiguration: (folder, config) => {
        if (config.program === 'none') throw new Error('Lines needs a file.');
        return { greeting: `hello from ${folder.name}`, ...config };
      },
      resolveDebugConfigurationWithSubstitutedVariables: (_, config) => ({ ...config, seen: config.program }),
    }),
    vscode.debug.registerDebugAdapterTrackerFactory('lines', {
      createDebugAdapterTracker: () => ({ onDidSendMessage: (m) => m.type === 'event' && m.event === 'stopped' && log.appendLine(`stopped: ${m.body.reason}`) }),
    }),
    vscode.debug.onDidStartDebugSession((s) => log.appendLine(`session ${s.name}`)),
    vscode.debug.onDidTerminateDebugSession((s) => log.appendLine(`end of ${s.name}`)),
    vscode.debug.onDidReceiveDebugSessionCustomEvent((e) => log.appendLine(`custom ${e.event}`)),
  );
};

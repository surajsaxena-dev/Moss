# Moss 1.0: the test plan

Moss 1.0 is a standalone Mac IDE. Its engine, **Enigma**, is written in Rust. Its screens are TypeScript and React, shown by the Mac's own WebKit. Rumi is no longer part of Moss.

A feature counts as **working** only when all three layers below pass for it. A feature that hasn't passed is listed under "Not working yet" in the release notes, with the reason. Nothing is called done from reading the code alone.

## The three layers

1. **Enigma, in Rust.** `cargo test --workspace` and `cargo clippy --workspace --all-targets -- -D warnings`.
   - Each call has a test of its happy path and a test of a refusal: a path that leaves the project, a missing consent, bad arguments.
   - Tests use real files, real git and real processes (shells, language servers, debug adapters, Jupyter kernels) where the Mac has them. A test whose tool is missing is reported as skipped, never as passed.
2. **The screens, in a browser.** `pnpm typecheck`, `pnpm lint`, `pnpm test` (the unit tests) and `pnpm e2e`.
   - The e2e tests drive Moss in Chrome against the real Enigma, through its dev server.
   - Each e2e test also fails on any page error or any violation of the content security policy.
   - Every e2e file of Moss 0.4 runs. None is skipped in the release.
3. **Moss.app itself.** The built app, launched from its DMG on this Mac, and checked by hand with screenshots:
   - opens and reopens where you left off;
   - survives sleep, a quit and a relaunch;
   - shows no lock screen and no Rumi text;
   - keeps its Keychain items and its data folder under Moss's own names.

## What each area must do

| Area | What must work | Layers |
|---|---|---|
| Projects | Open a folder (menu, ⌘O, drop on the window or the Dock), Open Recent, a new project, clone from an address, remove from the list, reopen the last one at launch | 1, 2, 3 |
| Consents | "Allow changes" and "Allow terminals" ask once per project in a native dialog; taking one back stops what needs it | 1, 2, 3 |
| Files | Tree, open, edit, save, save conflicts, new file and folder, rename, move to trash and restore, copy, drop files in, search and replace across files, .gitignore respected, changes on disk show live | 1, 2 |
| Drafts | Unsaved changes come back after a quit, encrypted at rest | 1, 2, 3 |
| Editor | Every language Moss colors, tabs and splits, find, Blueprint, Orbit | 2 |
| Language servers | Errors and hints while you type, Go to Definition, rename with a preview, quick fixes, signature help, the Languages sheet (found, get it, remove) | 1, 2 |
| Terminals | Shells in the project, several at once, resize, scrollback, command marks, stop on revoke | 1, 2 |
| Git | Status, diff, stage, unstage, commit (with the commit guard), amend, branches, switch, merge preview, merge, rebase, conflicts, fetch, pull, push, undo, blame, history, graph looks | 1, 2 |
| Debugger | Node, Python, Go and Java: breakpoints, stepping, stack, variables, evaluate, exceptions, profiles | 1, 2 |
| Tests | Test lanes: list, run, stop, results over runs | 1, 2 |
| Notebooks | Atman console and variables, Zeal cells and outputs, interrupt and restart | 1, 2 |
| Assistants | Claude, ChatGPT and Antigravity: sign-in inside Moss, models, every thinking level per model, the four modes enforced by Enigma, changes kept or skipped, commands that ask, accounts, proof runs, the security check | 1, 2 |
| Pulse | Requests to hosts you allow, secrets from the Keychain, scripts in their sandbox, signatures | 1, 2 |
| Gauge and checks | Env doctor, Gauge, reach of a change, Java model, deploy files | 1, 2 |
| VS Code | Your installed VS Code in a frame | 1, 2, 3 |
| Moss.app | No Rumi, no lock, native menus, window position remembered, Close hides and the Dock reopens, Quit stops every child process | 3 |
| Security | The CSP holds, paths can't leave a project, the IPC allows one call only, the sealed store's key stays in the Keychain, no secret in logs | 1, 2, 3 |

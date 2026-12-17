# Moss 1.0: release notes in progress

This file collects, part by part, what changed from Moss 0.4 (on Rumi) and what isn't there yet. The final release notes come from it.

## Changed on purpose

- Moss is a standalone app. Its engine, Enigma, is written in Rust. There's no Rumi, no Node.js and no lock screen.
- You can open and edit every file of a project, including `.env` and other secret files, as in any editor. Moss still never writes into `.git` except through git.
- Git uses your own sign-in (the credential helper, for example the macOS Keychain) and your own `user.name` and `user.email`. Fetch, pull, push and the other remote actions need "Allow changes" and "Allow terminals", as the Git sheet already says. Hooks still run only with "Allow terminals".
- Git keeps the links of a project as links, also before you allow terminals. (Rumi wrote them as plain files, so git then showed them as changed.) Moss's own file calls still never follow a link out of the project.
- Git profiles and their tokens are gone: Moss uses your normal git setup.
- Each save writes a new file and renames it into place, so a crash never leaves half a file. The file's mode is kept.
- Search in files uses Rust's regular expressions, with ripgrep's engine. Lookaround (`(?=…)`) and backreferences (`\1`) are not supported. A pattern that uses them shows an error.
- A long search stops after 25 seconds and shows what it found, marked as cut off.
- Folders whose names start with a dot, such as `.github`, show up in search and in the file list. `.git` stays hidden.

- Dropping a folder on the Moss window doesn't open it as a project any more: drop it on the Moss icon in the Dock, or use ⌘O, Open Recent or the start screen. Dragging and dropping inside the window works: moving files in the tree, a branch onto another to merge, and files from the Finder into a project or the assistant. (Tauri's window drop takes every drag away from the page, so Moss leaves drags to WebKit.)
- Moss.app 1.0.0 is 62 MB (the Electron app was 212 MB): 35 MB is Moss with all of Enigma, 23 MB the bundled TypeScript 7 compiler. Its DMG is 24.7 MB. The release build keeps full speed (thin LTO, symbols stripped), not the smallest size.

- The key that encrypts your unsaved drafts stays in your login Keychain, readable only by Moss. Moss.app has an ad-hoc signature, so after each new version macOS asks once to let Moss read it: click Always Allow. (Your choice, 2026-12-16.)
- Pulse scripts run in QuickJS, not V8: no `Intl`, and error texts differ. A script stops after 1 second and 64 MB.
- The notebook helper and the debug helper are named `_moss_*` and `moss_*`.

- The local cloud uses Floci images that were checked on Docker Hub on 2026-12-16: `floci/floci:2.7.0`, `floci/floci-az:0.20.0`, `floci/floci-gcp:0.16.0` and `floci/floci-oci:0.9.0`. Their ports listen on 127.0.0.1 only.
- The GCP and Oracle Cloud emulators have no web console yet (checked: `/_floci/ui` answers 404), so "Open its console" is off for those two.
- Containers that you start with the local cloud keep running when Moss quits: they are yours. Stop them from Gusto.

- Settings › Assistants shows one assistant at a time, chosen by its tab, instead of three stacked cards as board 35 drew. (Your choice, 2026-12-16.)
- A copy of an assistant session starts in Ask, whatever the mode of its parent (board 34).

- Gusto opens to its launch path. Its workbench (Blueprint, Reach, run configurations, test lanes, quick fixes, Find Anything, the debugger, Gauge and the IntelliJ keys) is Gusto's code view: the Launch/Code switch, the bottom bar, the palette, or opening a file brings it.
- Launch runs are kept per project in the browser storage of Moss, with secret-looking values taken out of the output first.

- The window is calm: the top bar has the Moss mark (Home), the project with its branch chip, one IDE pill and Search. Every feature is an icon in one bottom bar (Explore, Make, Check, Connect), with the IDE's own extras, tooltips with their keys, counts and a working thread. The old left rail, room tabs and top switches are gone; each control's job moved (see the window section of the README).
- Moss asks for a consent in its own sheet first, then macOS asks in its dialog.
- Your installed VS Code shows in a frame from 127.0.0.1, ports 7340 to 7349 only (the CSP allows those and nothing else).
- Motion follows board 43: every loader and spinner is a thinking orb (its state says what Moss is doing: reading, thinking, writing, running, connecting). A beam rings what runs now, a gooey pill moves between the choices of the bar, the Gusto tabs and the assistant's modes, and Gusto's Run all and the local cloud's Start and Stop are metal buttons. The four libraries (thinking-orbs, border-beam, liquid-gooey, metal-fx; MIT) load only when shown, are patched to work with Moss's strict CSP, and are listed in the notices. Reduce Motion stills them, except the orbs, which keep turning, and the ring around what runs, which fades in and out. Reduce Transparency takes their glow away.
- The side view holds your pinned views, the same in every IDE: Files, Open files, Changes and Timeline at first. You fold, move, size and unpin them. (Your request, 2026-12-16.)
- The panes beside the code (Blueprint, Reach, Variables, Plots, the loom, the console) start hidden, so the editor has the window. Their icons show them. Variables and Plots are two panes now. Text, rows and tabs are smaller. (Your request, 2026-12-16.)
- New: the extension store, over Open VSX, with search, kinds, a page for each extension, an install from an address or a .vsix file, and Ask assistant. Color themes, file icons and snippets of VS Code extensions work. (Your request, 2026-12-16.)
- New: extensions run their code. One Node.js process for each project, behind a fence of macOS, gives them the API of VS Code: problems, completions, hover texts, fixes, formatters, text in the editor, lenses, lists, fields, messages, views, pages, terminals, settings and keys. Forty-five of the most used ones are tried one by one in Moss with a real project, and the store marks them "Works in Moss". (Your request, 2026-12-17.)
- New in Pulse: the method, the address and every part of a pasted cURL change in place. An answer shows as JSON, a table, one of five charts, a picture or CSV lines, also large in front; Similar finds other charts of the same data, requests and earlier answers with the same fields, and pictures; a value, an error or a picture can go to a search of the web in your own browser. (Your request, 2026-12-17.)
- Pulse and the side view take the size of a small window: smaller rows, charts that fit their place, and Files gets the room that the short lists do not need. (Your request, 2026-12-17.)
- A page or a view of an extension opens only when you did something with the extension. A welcome page comes as a note, so the editor keeps its room.
- A theme of an extension stays chosen while the extension is off, and comes back with it. Removing the extension forgets it.
- Fixed: Moss shows the errors of TypeScript and JavaScript in the editor and in Problems. Its TypeScript server gives them only when it is asked, and Moss never asked.
- Fixed: the help over the first lines of a file opens below them; before, the top of the editor cut it off. It has the colors of the theme, and the notes beside a completion show.
- Fixed: a palette that you open right after a file keeps the focus. Before, the file took it, and Enter went into the text.
- New: the keys of Vim. The Vim extension turns them on; Moss has the keys itself (`@replit/codemirror-vim`), because the extension needs each key before the editor has it. Its own code doesn't run. (Your yes, 2026-12-17.)
- New: the code colors of extensions (TextMate grammars), for languages that Moss has no colors for: CSV, Prisma, go.mod, requirements.txt. (Your yes, 2026-12-17.)
- New: the debuggers of extensions, for the configurations of `.vscode/launch.json`. A native dialog shows the exact command the first time, and again when it changes. Tried with the Python debugger of Microsoft in a real project: breakpoints, steps, values, the pause at an error, and a program in a terminal. (Your yes, 2026-12-17.)
- New: the notebooks of extensions open in Zeal. Their kernels run the cells, also of an `.ipynb` when you choose one, and their renderers draw outputs in a frame. Tried with REST Book and with the Plotly charts of Jupyter Notebook Renderers. (Your yes, 2026-12-17.)
- New: ⇧⌘P opens the commands in Zeal and Atman too. Before, the key did nothing there. File: Save is in the list too.
- Fixed: the loaders keep turning when Reduce Motion is on in macOS. Before, each one stood on one frame, so Moss looked stuck. (Your request, 2026-12-18.)
- Fixed: the list of terminals beside a terminal has its rows and its line again. Before, it had no style.
- Fixed: you can type on after a save. Before, the editor lost the focus at each ⌘S.
- Fixed: the three window buttons stand on the middle of the top bar, in one row with the mark and the project. (Your picture, 2026-12-17.)
- Fixed: while a program runs under the debugger, its buttons stand inside the top bar. Before, the bar cut their top edge. In a window of 900 px the name of the project stays and Search gets smaller, so nothing leaves the window.
- Fixed: when an extension needs ripgrep or Node.js and the download fails, a note says why and has a "Try again" button. Before, the view of the extension only stayed empty. When Moss shows no more dialogs for a minute, the offer stays.
- Fixed: ⌘↩ in the sheet of a pasted cURL sends again after Moss saved its secret. Before, the field with the name of the secret went off while you were in it, and it took every key.
- Moss finds the Rust of Homebrew (rustup), also for its own Rust help.
- A reload right after a change of room comes back to the right room: the page tells Enigma its place when it goes away. Before, a change in the last 0.4 seconds was lost.
- New in Pulse: files of your Mac. A body of one line `< ./path` sends a file, a form part is `name < ./path`, and a pasted cURL keeps `-d @file`, `--data-binary @file`, `--json @file`, `-F name=@file` and `-T file`. "Send a file…", "Upload as a form…" and "+ Add a file…" choose one in Finder. Enigma reads the file when it sends: a file of the project goes as it is; a file outside it needs a dialog that names it, once for each project, and the list of hosts shows it with End. 100 MB at most; a link is never followed. (Your request, 2026-12-18.)
- New in Pulse: Untracked. The rail lists the requests that git doesn't track yet. Its "+" makes a request to try in an `untracked` folder beside the places, out of the sets; "Keep in git" moves it out and stages it. (Your request, 2026-12-18: "a separate untracked category to test".)
- New in Pulse: Delete for a request, a set, a station and a collection (to the trash of the project, with Undo), ✕ and Esc to close the page of a request, and ✕ to close Pulse.
- Fixed: Assist in Pulse asks you to sign in when Claude Code is signed out, and runs the sign-in in its own card; then your question goes on by itself. Before, its button opened the assistant panel, which doesn't show in the Pulse room. (Your request, 2026-12-18.)
- Fixed: after a sign-in, every read of the account is fresh. Before, a deep read refreshed only itself, so Pulse could still see "signed out" for 30 seconds.
- THIRD-PARTY-NOTICES.txt lists the 328 Rust crates in Moss.app too (from `cargo metadata`, Apple silicon, only what the app links), with each license file once. 20 crates ship no license file: for those it gives the standard text of the license Moss uses (MIT, BSD-3-Clause or MPL-2.0) with the authors of the crate, and the source address of each MPL-2.0 crate. A build of the app stops if a crate's notice can't be given.
- New: your own assistants. The + after the beads of the panel, or Settings › Assistants › Your own, adds a program of the Agent Client Protocol (`initialize`, `session/new` or `session/load`, `session/prompt`, `fs/read_text_file`, `fs/write_text_file`, `session/request_permission`; no terminal of Moss) or a model behind an address with the chat API of OpenAI. Each one is a profile of the provider "own", with its own bead, chat and consent for each repo. Adding or changing a program shows its command in a dialog; a change of the program or the address ends its consents. A program's reads, changes and commands go through the guard, the change cards and the approvals; a permission is never "always". What a program does by itself is outside Moss: it runs with your rights. A model's address is https, or http on this Mac only; its key goes to that address only. Relay and Duet keep Moss's three assistants. (Your request, 2026-12-18: "Used Can Add Any Assistant of there own or Connect".)
- Dropped with no replacement: the "old values" count in Zeal's cell summary, the Build and Tests time chips (the thread and the badges show the state), and the path crumb of Threadwork (the tab and Search show the file).

## Not there yet, or known limits

- Of the extensions, these parts don't work yet: keys of two steps (⌘K ⌘X), and a sign-in through VS Code. Vue (Official) needs the TypeScript extension of VS Code; Moss has its own help for Vue. The store says "Coming soon" where it knows.
- Of `launch.json`, these parts don't work yet: compounds (several programs at once), a task that never ends by itself (a watcher), and the tasks that only an extension knows. The line under Program, or the run itself, says so.
- Not tried, because this Mac misses their tools: the debuggers for PHP (Xdebug), Ruby (rdbg), Dart, Bash (bash 4) and C++. CodeLLDB gets its debugger from GitHub at its first start, and macOS asks for the rights of a developer tool: not tried either.
- In the notebooks of extensions, these parts aren't there yet: the buttons and status lines that an extension adds to a cell, its completions and problems inside a cell, and a restart of its kernel. While an output that an extension draws has the focus, the keys of Moss don't work: click a cell first. A notebook with more than 1,999 cells doesn't open.
- The keys of Vim are in files, not in the cells of a notebook. The settings of the Vim extension and a `.vimrc` aren't read.
- An extension's grammar colors only files that Moss has no colors for. Grammars that go into other languages (a block in Markdown) and file patterns (`**/*.in`) aren't used.
- Hover help shows as words: the links and the HTML looks of an extension's help don't show.
- Passwords that an extension keeps are only in memory: you sign in again after a restart.
- Go's extension isn't tried: Go is not on this Mac. Angular's isn't either: the test project has no Angular.
- The store shows Open VSX, not Microsoft's marketplace (its terms allow only Microsoft's own products). An extension that is only there can be installed from its .vsix file.
- The semantic colors of a theme aren't used.
- An extension doesn't update by itself. The store shows "Update" when it has seen a newer version in a list or on the extension's page.
- Terminal output doesn't hide the values of your vault secrets, as in Moss 0.4. Debug runs, test runs, notebook output and container logs do.
- The assistants were tested against stand-ins for Claude Code, Codex and the Antigravity CLI, never against the real programs in a live session (that would spend your plan). Ultracode stays off: its sub-agents can't yet be shown to go through Enigma's checks.
- Assistants never read secret files like `.env`, though you can open them in the editor: what an assistant reads goes to its provider.
- The security check never reads secret files like `.env` in the working tree (a gitignored `.env` is the normal safe case); a secret file that git tracks is still a finding.
- The local cloud talks to Docker through your Docker context (the one that Docker Desktop, Colima, OrbStack or Kiri sets with `docker context use`), and finds `docker compose` in your Docker settings. A `DOCKER_HOST` that only your shell profile sets doesn't reach it: Moss opened from Finder doesn't get it.
- The assistant beside each Gusto step is tested with a stand-in assistant only.
- Ship's `deploy.sh --target local` and the proposed Dockerfiles have not been run end to end yet; their syntax is checked, and the real-cloud targets are proven to only print.
- In a narrow window, a side pane can fold before it has to. One fit rule serves every look, and it allows for the widest frame (Strata's, 90 px). Measured: in Constellation a pane folds up to 107 px early, in Threadwork 77 px, in Strata 17 px. No look scrolls sideways.
- Go debugging is tested only against a stand-in for Delve, and Maven, Jest and Gradle test runs only through their command lines and parsers: Go, Delve and Maven are not on this Mac.
- Your installed VS Code in a frame is tested with stand-in programs, and in the browser test against the dev server (the frame loads). It hasn't been tried in Moss.app yet.
- A save doesn't keep extended attributes, ACLs or hard links of the old file.
- The trash of a project stays on disk after the project leaves the list. Nothing cleans it up yet.
- The scan of a project lives in memory, so Moss scans each project once again after a restart.
- Language servers that run on Node (YAML, JSON, HTML, CSS, Bash, Docker and others that Moss can get) need Node on your Mac. Without it, the Languages sheet says so and suggests `brew install node`.
- On a Mac without Apple's developer tools, starting clangd or sourcekit-lsp shows Apple's install dialog, as before.

## Integration decisions

- TypeScript and JavaScript: Moss.app bundles the native TypeScript 7 compiler (`tsc --lsp --stdio`, 23.6 MB, Apache-2.0) as its built-in language server. Checked on 2026-12-16: it answers `initialize` with completion, hover, signature help, definitions, references and quick fixes.
- One HTTP client for all of Enigma: reqwest with rustls and aws-lc-rs (TLS 1.3, and X25519MLKEM768 where the server offers it). Checked on 2026-12-16 with a rustls probe: registry.npmjs.org gave TLS 1.3 with X25519MLKEM768, github.com TLS 1.3 with X25519, releases.hashicorp.com TLS 1.3 with secp384r1.
- SECURITY.md is rewritten for Moss 1.0 and Enigma.
- Ship Moss.app with `pnpm app:release`: it builds, seals (the tamper lock) and signs the app and its DMG. `pnpm app:build` makes an app with no lock. Building needs your publisher key file in `~/.config/moss`.
- Terminal output goes only to the windows that show that terminal (`Bus::publish_to`).
- The edits of a file reach its language server in order, and a request (completion, hover, signature help, rename and the rest) waits for the edits before it. Enigma runs the calls of a window side by side, so before, a request could overtake an edit and get an answer for the old text, for example the wrong parameter in signature help.
- The keys and the size of a terminal reach it in order, one terminal at a time, so fast typing or a long paste never arrives mixed.
- The runs of a kernel start in the order you send them: in the console, with Run line in the editor, or with Shift+Enter through the cells of a notebook, `x = 1` and then `print(x)` never run the other way round. The cells of one Run (Run all, Run below) go together, so a Run of one cell that comes during them waits.
- Unsaved drafts already went in order. All of these now share one small queue in the engine client (src/engine/turns.ts); a call with nothing before it still goes at once.
- The metal buttons (Gusto's Run all steps, the local cloud's Start and Stop) always show. The library hid them until WebGL drew its first frame, so on a Mac where that frame never came, the button itself was gone; now the light just comes over the button when it's ready.
- The commit guard stops a commit that has the value of one of your vault secrets, as in Moss 0.4, also in its URL, JSON, HTML, hex and base64 forms. It never shows the value. Both the commit sheet and `git.commit` check.
- The events of an assistant turn and the output of a notebook reach the screens in the order of their numbers, also when two parts of Enigma send at once. Before, a screen could drop one of them (the text of an assistant reply between two tool steps, for example).
- A bug in one call of Enigma fails only that call; Moss keeps running (no `panic = "abort"` in the release build).
- Moss.app takes its PATH from your login shell, and raises its open-file limit at start, so tools and file watching work when it's opened from Finder.

## Per part (tests that pass)

All Rust tests of the workspace together (2026-12-18): 1220 pass, 0 fail, 2 ignored (one needs the network, one is a check by hand). Clippy with `-D warnings` is clean on the whole workspace.

| Part | Tests | Clippy |
|---|---|---|
| Enigma core | 12 | clean |
| Terminals | 34 (real sh, zsh and bash) | clean |
| Files, search, drafts, scan, watcher | 60 | clean |
| Language servers (discovery, running, installs) | 74 (fake server, real clangd, real downloads over rustls) | clean |
| Git (status to push, conflicts, undo, clone, new project, commit guard with the vault) | 79 (real git, real remotes) | clean |
| Debugger, profiles, test runs | 124 (real Node, Python, Java, pytest, vitest) | clean |
| Notebooks (Jupyter, own ZMTP) | 41 (real ipykernel 6.31 and 7.1) | clean |
| Pulse requests and scripts, vault, VS Code | 91 | clean |
| Dev checks (env doctor, Gauge, reach, Java model, security check) | 286 (checked against Rumi's own output on real projects) | clean |
| Assistants (Claude, ChatGPT, Antigravity; modes, levels, accounts, proof runs, relay, Pulse proposals) | 195 (stand-in CLIs; the session tests also passed 40 of 40 runs with 8 copies in parallel) | clean |
| Gusto screens (boards 40, 41, preview sheet) | 112 unit tests; 11 browser tests against the real engine, in Dark and Pastel, accessibility audit clean | lint clean |
| Assistant screens (board v4) | in the 1267 unit tests; read live against your installed CLIs: Claude 14 models, Codex 19, Antigravity 4 | lint clean |
| Extension store and the code of extensions (2026-12-18) | 24 in Rust; the conversions of themes, icons, snippets and code colors and the drawing in the unit tests; 31 browser tests with a pretend gallery and pretend extensions, most of them in Dark and Pastel; 46 checks with 45 real extensions in a real project, each on the screen (on request: `e2e/real.e2e.test.ts`); tried by hand against the real Open VSX | clean |
| Run engine: tasks, ports, containers, Gusto's launch plan, local cloud, Ship files | 103 (one real Docker run of the Floci AWS emulator) | clean |
| The whole engine: every module starts; the commit guard stops a vault value through the real calls | 2 | clean |
| Moss.app shell and tamper lock (Ed25519 + ML-DSA-65 over all 114 files) | 70 (one byte changed in the bundled tsc stops the app: proven on the real app); 2 more for the place of the window buttons | clean |
| Dev server (with the test hooks of the browser tests) | 20 | clean |
| Screens (unit tests) | 1370 | typecheck and lint clean |

## Browser tests against Enigma (2026-12-16)

All 19 e2e files run in Chrome against the real engine (the dev server), with the screens built fresh from the current code: 115 of 116 pass in the normal run. The 116th starts the local AWS emulator in real Docker, so it runs on request (`MOSS_E2E_DOCKER=1`): it passed too, from the screens, Start to Running to Stop, with Docker through Kiri, and left no container behind.
- On 2026-12-17, with the panes, the extension store, the code of extensions and their debuggers: 177 of 178 pass in the normal run; the 178th is the one that needs real Docker. One of them found the dead ⌘↩ of the pasted cURL in the last whole run, and passes since the fix. The 44 checks with real extensions run on request, because their files are not in this repo: all pass. The check of Todo Tree took a ripgrep that was on the Mac already, because the download server of GitHub did not answer that day.
- On 2026-12-18, with the notebooks of extensions and the loaders that turn with Reduce Motion: all 184 of the normal run pass, and all 46 checks with real extensions.
- The assistant tests run Claude Code's stand-in, never the real program, with a test home folder: no real `~/.claude`, `~/.codex` or Antigravity setting is read.
- Found and fixed on the way: the screens didn't subscribe to the events of test runs and debug runs, so the test lanes stayed on "Running" and the debugger on "Starting…".
- Every test ends with a check that no Content Security Policy violation and no console error happened.

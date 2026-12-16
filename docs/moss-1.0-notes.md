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
- Motion follows board 43: every loader and spinner is a thinking orb (its state says what Moss is doing: reading, thinking, writing, running, connecting). A beam rings what runs now, a gooey pill moves between the choices of the bar, the Gusto tabs and the assistant's modes, and Gusto's Run all and the local cloud's Start and Stop are metal buttons. The four libraries (thinking-orbs, border-beam, liquid-gooey, metal-fx; MIT) load only when shown, are patched to work with Moss's strict CSP, and are listed in the notices. Reduce Motion stills them; Reduce Transparency takes their glow away.
- Dropped with no replacement: the "old values" count in Zeal's cell summary, the Build and Tests time chips (the thread and the badges show the state), and the path crumb of Threadwork (the tab and Search show the file).

## Not there yet, or known limits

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

All Rust tests of the workspace together (2026-12-16): 1188 pass, 0 fail, 2 ignored (one needs the network, one is a check by hand). Clippy with `-D warnings` is clean on the whole workspace.

| Part | Tests | Clippy |
|---|---|---|
| Enigma core | 12 | clean |
| Terminals | 34 (real sh, zsh and bash) | clean |
| Files, search, drafts, scan, watcher | 60 | clean |
| Language servers (discovery, running, installs) | 73 (fake server, real clangd, real downloads over rustls) | clean |
| Git (status to push, conflicts, undo, clone, new project, commit guard with the vault) | 79 (real git, real remotes) | clean |
| Debugger, profiles, test runs | 122 (real Node, Python, Java, pytest, vitest) | clean |
| Notebooks (Jupyter, own ZMTP) | 41 (real ipykernel 6.31 and 7.1) | clean |
| Pulse requests and scripts, vault, VS Code | 91 | clean |
| Dev checks (env doctor, Gauge, reach, Java model, security check) | 286 (checked against Rumi's own output on real projects) | clean |
| Assistants (Claude, ChatGPT, Antigravity; modes, levels, accounts, proof runs, relay, Pulse proposals) | 195 (stand-in CLIs; the session tests also passed 40 of 40 runs with 8 copies in parallel) | clean |
| Gusto screens (boards 40, 41, preview sheet) | 112 unit tests; 11 browser tests against the real engine, in Dark and Pastel, accessibility audit clean | lint clean |
| Assistant screens (board v4) | in the 1267 unit tests; read live against your installed CLIs: Claude 14 models, Codex 19, Antigravity 4 | lint clean |
| Run engine: tasks, ports, containers, Gusto's launch plan, local cloud, Ship files | 103 (one real Docker run of the Floci AWS emulator) | clean |
| The whole engine: every module starts; the commit guard stops a vault value through the real calls | 2 | clean |
| Moss.app shell and tamper lock (Ed25519 + ML-DSA-65 over all 114 files) | 70 (one byte changed in the bundled tsc stops the app: proven on the real app) | clean |
| Dev server (with the test hooks of the browser tests) | 20 | clean |
| Screens (unit tests) | 1267 | typecheck and lint clean |

## Browser tests against Enigma (2026-12-16)

All 19 e2e files run in Chrome against the real engine (the dev server), with the screens built fresh from the current code: 115 of 116 pass in the normal run. The 116th starts the local AWS emulator in real Docker, so it runs on request (`MOSS_E2E_DOCKER=1`): it passed too, from the screens, Start to Running to Stop, with Docker through Kiri, and left no container behind.
- The assistant tests run Claude Code's stand-in, never the real program, with a test home folder: no real `~/.claude`, `~/.codex` or Antigravity setting is read.
- Found and fixed on the way: the screens didn't subscribe to the events of test runs and debug runs, so the test lanes stayed on "Running" and the debugger on "Starting…".
- Every test ends with a check that no Content Security Policy violation and no console error happened.

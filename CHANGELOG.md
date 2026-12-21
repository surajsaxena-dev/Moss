# Changes

## 1.1.1

- **Proof runs tell the truth.** A stopped run, a command that failed and a browser check that did
  not end well never show as passed, whatever their test counts say: the counts are a detail. A
  command that ends well with no test results shows "The command succeeded", not a pass, and a late
  update can't change how a run ended.
- **A proof belongs to its change.** Each run keeps a receipt of what it tested: the kept hunks on
  their base, the checks, the project and the toolchain. A pass shows only while the receipt still
  matches; after a change of a hunk, the project or the toolchain, or with an unsaved edit, it shows
  Out of date. A result never allows a write: the write keeps its own consent.
- **An approval ends with its consent.** A command that you allowed "for this chat" asks again
  after "Allow terminals" ends and comes back. Before, it ran again without asking.
- **Checks in one command.** `node scripts/check.mjs` runs the type check, the lint, the unit tests,
  the Rust tests, clippy and the browser tests, and reports each as passed, failed or skipped, with
  the tests that it skipped: a skip is never a pass. A GitHub workflow that runs it is proposed
  behind a manual gate. [The permission matrix](docs/permission-matrix.md) and
  [the checks](docs/checks.md) list what each test protects, the recovery fixtures and the live
  canaries that are not run.
- **The public docs match the release.** The README, the guide and SECURITY.md describe the four
  modes of the assistants (Keep and Auto write changes), what an assistant program can do outside
  the checks of Moss, how to update 1.1.0 by hand, and how the tamper lock differs from Apple's
  notarization. The "private alpha" label is gone.

## 1.1.0

Moss 1.1 opens Gusto to a launch path, can update itself, takes assistants of your own, and sends
files of your Mac from Pulse.

- **Updates.** Moss › Check for Updates…, and a look once a day that Moss › Check for Updates
  Automatically turns off. An update installs only when you click Install and Restart, and only
  when both of its signatures (Ed25519 and ML-DSA-65) and the seal of the new app hold with the
  keys of the Moss that you have. Any failure leaves Moss as it was. This build has no address of
  updates yet, so it looks for none.
- **Your own assistants.** The + after the assistants in the panel, or Settings › Assistants › Your
  own, adds a program of the Agent Client Protocol or a model behind an address with the chat API
  of OpenAI (one on your Mac, or a service with a key). Each one gets its own bead, chat and
  consent, and what it asks of Moss goes through the same checks. A program runs as you.
- **Sign in first.** An assistant that is not signed in asks you to sign in first, in the panel and
  in Pulse, then goes on with your question by itself.
- **Gusto's launch path.** Gusto opens to six steps from a fresh clone to a running app: Read,
  Prepare, Build, Test, Run locally and Ship. Each step has a ring for its state, a run or stop
  button, the next thing to do and Ask. A console under them has Plan, Output, Logs, Docker and
  Preview, and a status bar shows the last run, the failures, the app that is up, the local cloud
  and what the assistant spent.
- **Preview.** Run locally shows the running app in a sandboxed frame that opens only `localhost`
  and `127.0.0.1`; Moss never shows itself in it. In Moss.app, the pages of extensions, the preview
  and code-server load in their frames.
- **The assistant beside the work.** Explain, Fix and Ask on a step or on the local cloud open the
  assistant with the step as context, which you can take away. "What was sent" shows the whole
  question. The panel has Stop, sessions that are kept and grouped, Markdown answers and MCP
  servers, and each question costs fewer tokens: the turn shows the old cost struck through and
  what you saved.
- **Local cloud.** One click deploys it, and the local services have plain names. Moss reads the
  buckets, queues, topics, tables and secrets that your code needs from Terraform, CloudFormation,
  serverless.yml, the AWS CDK, the calls of the SDKs and the settings, says how sure it is of each
  one and where it found it, and makes them in the local cloud as the last step of a deploy. The
  assistant can check the list and keep `scripts/local-cloud-init.sh` in step.
- **Find Anything.** ⌘T finds a class, a function or a method in the whole project, and ⇧⌘O or
  ⌘F12 in the file in front, from one index that Enigma keeps up to date. A result opens at its
  line.
- **Extensions.** One that keeps your sign-in (Claude Code, only its signed build from Open VSX)
  runs in a room of its own, whose fence opens that sign-in and nothing else.
- **Pulse.** Requests send files of your Mac: a body file, the files of a form, and the files of a
  cURL (`@file`, `-F name=@file`, `-T`); a file outside the project asks first. Untracked requests
  to try have their own place in the rail. A request, a set and Pulse itself can be deleted or
  closed.
- **Notebooks of extensions.** Notebooks that an extension adds open with its kernels and its
  renderers.
- **Motion.** One thinking orb for every loader, also with Reduce Motion, where it keeps turning
  slowly.
- **For the builder.** `pnpm app:keys` makes the publisher keys once and never replaces them.
  `pnpm app:release` also packs the update: a zip of the app and its signed `moss-update.json`.
  THIRD-PARTY-NOTICES.txt lists every Rust crate in the app.
- **License.** The proprietary license now covers the Mac app and its updates, with no Rumi Store.

## 1.0.0

Moss 1.0 is a Mac app of its own. It needs no Rumi, no Node.js and no lock screen.

- **Enigma.** The engine of Moss is new, written in Rust, and runs inside Moss.app: files, search,
  git, terminals, language servers, debuggers, notebooks, Pulse, the assistants and extensions.
  Moss.app is 62 MB (the Electron app was 212 MB), and its disk image 24.7 MB.
- **A calm window.** The top bar has the mark, the project, one IDE pill and Search. Every feature
  is an icon of one bottom bar. The side view holds the views that you pin, the panes beside the
  code start hidden, and text, rows and tabs are smaller, so the editor has the window.
- **Extensions.** A store over Open VSX, with search, a page for each extension, an install from
  an address or a .vsix file, and Ask assistant. Themes, file icons, snippets, code colors, Vim keys,
  and the code of extensions behind a sandbox of macOS: problems, completions, formatters, views and
  debuggers of `launch.json`.
- **Pulse.** The method, the address and each part of a pasted cURL change in place. Answers show
  as JSON, a table, five charts, a picture or CSV, with Similar and a search of the web.
- **Assistants.** Claude Code, Codex and the Antigravity CLI, each with its own sign-in.
- **Your git, your files.** Git uses your own sign-in and settings. You can open every file,
  `.env` included. Each save writes a new file and renames it into place.
- **Security.** TLS 1.3 with X25519MLKEM768 first for every connection of Enigma, the vault and the
  key of the drafts in your login Keychain, and a tamper lock that checks every file of Moss.app at
  each start against Ed25519 and ML-DSA-65 signatures. See SECURITY.md.

Known limits are listed in `docs/moss-1.0-notes.md`.

## 0.4.1

- **Moss Desktop starts again.** The 0.4.0 app left out a part that its kernel needs, so the
  kernel did not start. The build now loads the whole kernel before it packs the app, so a missing
  part stops the build and never reaches your Mac.
- **A fixed runtime.** Moss Desktop builds its kernel from one fixed release (runtime.lock.json),
  never from the newest code, so a change elsewhere cannot break Moss.
- **The opening screen.** The mark of Moss opens the app: the leaves unfurl, then sway while Moss
  starts, over the name and "Opening Moss". When the start fails, the mark rests and the reason
  shows under it. Reduce motion keeps the leaves still.
- **Moss speaks for itself.** The text of Moss names Moss and its kernel, in its own window and
  in each host.

## 0.4.0

Moss 0.4.0 needs Rumi 0.4.0 or later: the assistant panels use the group of calls "panels".

- **Panes.** Each pane (the side view, the tools, the panel and the assistant) docks at the left,
  the right or the foot. Drag its grip, use its ⋯ menu, or press ⌃⌥ and an arrow. Two panes at one
  place share it as tabs. You change the size of each place with a drag of its border.
- **Layouts.** Focus, Balanced and Wide, and layouts of your own: Save, Reset, the cards of the
  status bar, the palette and Settings. Each IDE keeps its places and sizes in each look.
- **Narrow windows.** A side folds and its chip shows it again. A pane with no room opens as a
  sheet. The status bars drop their low items whole, and the top bar of Gusto keeps Run and Debug.
- **Languages.** Language servers for more languages, a server for Java and for Kotlin, and a
  "Get it" for each server that Moss can install. Rumi checks the SHA-256 of each download.
- **Git sheet.** The Git sheet opens from the bottom bar: stage, commit, push, pull (merge or
  rebase, with your changes kept), branches, a merge preview, and three looks of the graph.
- **Files.** Blueprint and Orbit for each file, and file actions: new file, new folder, rename,
  duplicate, move and delete. Drop files from Finder into the tree.
- **Pulse.** Collections with versions and snapshots, paste a cURL, scripts in a sealed context,
  signatures, places found in the code, and the agent of Rumi in Pulse. Results wait in "Changes to write"
  until you save them.
- **Assistant panels.** The agent of Rumi, ChatGPT (Codex) and Antigravity, each with its own consent for each
  repo. Each change comes as a card that you keep or skip; each command asks first. Sessions,
  Relay, Duet, proof runs, profiles, budgets and the usage of each model.
- **Security check.** The packages of the repo (with OSV.dev), the updates of the assistant tools
  and the assistant extensions of the room, with the command of each fix.
- **The new mark.** A block of glass with the two leaves of Moss, in the app, in Rumi and as the
  icon of Moss Desktop.
- **Look and access.** A glint on the buttons, "Follow the system" follows the Mac, deeper pastel
  colours, and checks of Reduce motion, Reduce transparency and the keys in each new part.
- **Updates.** DOMPurify 3.4.17, Vite 8.3.5 and Electron 44.9.3, for the advisories of the
  security check.

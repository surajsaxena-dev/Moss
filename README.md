<div align="center">

<a href="docs/media/moss-1.1-tour.mp4">
  <img src="app/icons/128x128@2x.png" alt="The Moss mark: a block of glass that holds two leaves" width="128">
</a>

# Moss

**Four IDEs in one calm Mac app.**

Moss reads your project and opens it in the IDE that fits: code in **Soul**, data in **Atman**,
notebooks in **Zeal**, and a fresh clone to a running app in **Gusto**. Its engine, **Enigma**, is
written in Rust and runs inside the app. No server and no Electron: projects open read-only, and
assistants, hosts and extensions each ask before they get anything.

[![Version 1.1.1](https://img.shields.io/badge/version-1.1.1-34c27a?style=flat-square)](CHANGELOG.md)
[![Download: GitHub Releases](https://img.shields.io/badge/download-GitHub%20Releases-7c5cff?style=flat-square)](../../releases/latest)
[![macOS 13+](https://img.shields.io/badge/macOS-13%2B-1f2328?style=flat-square&logo=apple&logoColor=white)](#install)
[![Apple silicon](https://img.shields.io/badge/Apple%20silicon-arm64-1f2328?style=flat-square)](#install)
[![Engine: Rust](https://img.shields.io/badge/engine-Rust-b7410e?style=flat-square&logo=rust&logoColor=white)](#architecture)
[![Shell: Tauri 2](https://img.shields.io/badge/shell-Tauri%202-24c8db?style=flat-square&logo=tauri&logoColor=white)](#architecture)
[![License: source-available](https://img.shields.io/badge/license-source--available-555?style=flat-square)](#license)

**[Download for Mac](../../releases/latest)** ·
[Watch the tour](docs/media/moss-1.1-tour.mp4) ·
[What's new](#whats-new-in-11) ·
[Guide](docs/guide.md) ·
[Changelog](CHANGELOG.md) ·
[Security](SECURITY.md)

</div>

---

## The tour

<a href="docs/media/moss-1.1-tour.mp4">
  <img src="docs/media/moss-1.1-tour-preview.webp" width="100%"
       alt="Moss 1.1 tour: four workspaces in one window, open a file and see what it uses, follow the connections, preview a rename across files">
</a>

<p align="center">
  <b><a href="docs/media/moss-1.1-tour.mp4">▶ Watch the full tour</a></b> · 2 min 24 s · 720p MP4 with sound · 9.4 MB
</p>

## What's new in 1.1

- **Gusto's launch path.** Six steps from a fresh clone to a running app: Read, Prepare, Build,
  Test, Run locally and Ship. Each step shows its state, runs on its own and has Ask. A console
  under the steps has Plan, Output, Logs, Docker and Preview.
- **A live preview.** Run locally shows your running app in a sandboxed frame that opens
  `localhost` only.
- **The assistant beside the work.** Explain, Fix and Ask on a step attach it as context. "What was
  sent" shows the whole question, and each turn shows what Moss saved by trimming the noise out of it.
- **Your own assistants.** Add any program that speaks the Agent Client Protocol, or any model
  behind an OpenAI-compatible address, Ollama and LM Studio included. They go through the same checks.
- **Updates that check twice.** Moss › Check for Updates… installs only when both signatures
  (Ed25519 and ML-DSA-65) and the seal of the new app hold. Any failure leaves Moss as it was.
  The 1.1.0 build has no update address, so it looks for none: [update it by hand](#install).
- **Sign in first.** An assistant that is not signed in asks you to sign in, then goes on with your
  question by itself.
- **Pulse sends files.** Body files, form files and the files of a pasted cURL. A file outside the
  project asks first.
- **Extensions that keep your sign-in** run in a sandboxed room of their own.
- **Notebooks of extensions** open in Zeal with their kernels and renderers.

Everything is in the [changelog](CHANGELOG.md).

## Four IDEs, one window

| IDE | Made for | What you get |
| --- | --- | --- |
| **Soul** | Code in any language | Files, search, changes and a panel one key away. Blueprint outlines any file; Orbit shows what a file uses and what uses it. |
| **Atman** | Data and scripts | Run one line and see the value. Variables, plots and help stand next to the code. |
| **Zeal** | Notebooks | Code, notes and charts on one page. Each cell keeps its output. `.ipynb` and the notebooks of extensions. |
| **Gusto** | Large codebases | A launch path from clone to running app, a local cloud, and a code view with Reach, run configurations and test lanes. |

Moss Home picks one IDE for the whole project and says why in plain words; a repo with more than
one language gets parts. Switch IDEs with the pill at the top or ⌃⌘M, and the file in front comes
with you. Every IDE has the same two bars: a quiet top bar and one bottom bar with every feature as
an icon.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/media/moss-1.1-tour.mp4"><img src="docs/media/tour/soul.jpg" alt="Soul: open a file and see what it uses"></a>
      <p><b>Open a file. See what it uses.</b><br>Orbit traces imports in both directions, and Blueprint outlines JSON, SQL, Markdown, pictures and more.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/media/moss-1.1-tour.mp4"><img src="docs/media/tour/atman.jpg" alt="Atman: run one line of Python and see the value"></a>
      <p><b>Run one line of Python. See the value.</b><br>Atman keeps the variables, the plots and the help beside the code.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/media/moss-1.1-tour.mp4"><img src="docs/media/tour/gusto-launch.jpg" alt="Gusto: the launch path from setup to a passing test"></a>
      <p><b>From setup to a passing test.</b><br>Gusto's launch path reads, prepares, builds, tests, runs and ships, one step at a time.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/media/moss-1.1-tour.mp4"><img src="docs/media/tour/local-cloud.jpg" alt="The local cloud: emulate cloud services on your Mac"></a>
      <p><b>Emulate cloud services on your Mac.</b><br>Copies of AWS, Azure, Google Cloud and Oracle Cloud in Docker, on 127.0.0.1 only. No account needed.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/media/moss-1.1-tour.mp4"><img src="docs/media/tour/pulse.jpg" alt="Pulse: paste a cURL and edit the request"></a>
      <p><b>Paste a cURL. Edit the request.</b><br>Pulse keeps web requests as plain <code>.http</code> files in your repo. The token stays in the Keychain.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/media/moss-1.1-tour.mp4"><img src="docs/media/tour/assistants.jpg" alt="Duet: one question to two assistants"></a>
      <p><b>One question. Two assistants.</b><br>Claude Code, Codex, the Antigravity CLI or your own. Each change is a card that you keep or skip.</p>
    </td>
  </tr>
</table>

## Features

**Write and read code**
- Language servers for [30 languages](docs/guide.md#languages), with "Get it" for the ones Moss can install. A rename shows its preview first.
- [Blueprint and Orbit](docs/guide.md#files-blueprint-orbit-and-file-actions) for every file, not only for code.
- [Panes that dock](docs/guide.md#panes) at the left, the right or the foot, layouts (Focus, Balanced, Wide and your own) and a [side view of your pins](docs/guide.md#the-side-view-your-pins).
- Seven looks (Threadwork, Tide, Strata, Constellation, Folio, Loom, Lens), each in Dark or Pastel, with a hue for each IDE.

**Run, debug and test**
- One debugger for Node, Python, Go and Java, plus debuggers from extensions through `launch.json`.
- Test lanes, Gauge and Jupyter kernels for Atman and Zeal.
- [Gusto's launch path](docs/guide.md#gusto-the-launch-path), the [local cloud](docs/guide.md#the-local-cloud) and a live preview of your app.

**Web requests with [Pulse](docs/guide.md#pulse-web-requests-in-the-repo)**
- Requests are `.http` files that git keeps. Collections, versions, snapshots, checks and scripts in a sealed QuickJS context.
- Answers as JSON, a table, five kinds of chart, a picture or CSV, with Similar and Diff.
- Secrets live in the vault. Enigma adds each value only for a host that you allowed, and masks it in the answer.

**[Git](docs/guide.md#git) without leaving the window**
- One sheet for stage, commit, push and pull, with three looks of the history: Braid, Tideline and Pleats.
- Merge by dragging a branch onto another, a preview before anything changes, and a conflicts view.
- A commit guard that stops a commit with a secret in it.

**[Extensions](docs/guide.md#extensions) from Open VSX**
- Themes, file icons, snippets, code colors, formatters, linters, language extensions and Vim keys.
- 45 popular extensions are marked **Works in Moss** after a test in a real project.
- Their code runs in a macOS sandbox, after your yes. Moss checks each file's SHA-256 and signature first.

**[Assistants](docs/guide.md#the-assistant-panels) in the mode that you pick**
- Claude Code, Codex and the Antigravity CLI, which you install yourself, and your own ACP programs or models.
- Relay (plan, write, review), Duet (two at once), proof runs, budgets and usage by model.
- **Plan** writes and runs nothing. **Ask** shows each change as a card, and each command asks you. **Keep** writes each change as it comes, and you can undo it. **Auto** writes too, and runs `git status`, `git diff`, `ls` and `grep` without asking.
- Each assistant program runs as you. Moss checks what it asks of Moss, not what it does by itself: [what Moss does not check](docs/guide.md#what-moss-does-not-check).

**Private by design** ([SECURITY.md](SECURITY.md))
- Each project opens read-only. "Allow changes" and "Allow terminals" each ask in a dialog of your Mac.
- The vault and the key of your unsaved drafts (AES-256-GCM) live in your login Keychain.
- Every connection of Enigma uses TLS 1.3 and offers X25519MLKEM768 first.
- A tamper lock checks every file of Moss.app at each start against Ed25519 and ML-DSA-65 signatures.

## Install

**You need** a Mac with Apple silicon and macOS 13 Ventura or later. The disk image is about 27 MB.

1. Download the newest `Moss_<version>_aarch64.dmg` from [Releases](../../releases/latest).
2. Open it and drag Moss to Applications.
3. The first time, Control-click Moss in Applications, choose Open, then click Open. On macOS 15 and
   later the dialog can have no Open button: open System Settings › Privacy & Security and click
   Open Anyway for Moss. You do this once.

Moss.app has an ad-hoc signature and is not notarized by Apple, so after each new version macOS asks
once to let Moss read its key in your login Keychain: click Always Allow.

**First steps.** Open a folder with ⌘O, the start screen, or by dropping it on the Moss icon in the
Dock. The project opens read-only until you allow changes. The [guide](docs/guide.md#use-the-app)
has the rest.

**Update by hand.** The 1.1.0 build has no update address, so it doesn't look for updates. For a
new version:

1. Quit Moss (⌘Q).
2. Download the new disk image from [Releases](../../releases/latest), open it and drag Moss to
   Applications. Choose Replace.
3. Open Moss. macOS asks for the first start again (step 3 above), and once to let Moss read its key
   in your login Keychain: click Always Allow.

Your projects, settings and drafts stay: they live in `~/Library/Application Support/dev.moss.ide`,
not in the app. To check a download, compare `shasum -a 256` of the file with the SHA-256 that
GitHub lists for it on the release page.

**Updates in the app.** A build that has an update address finds new versions itself: Moss › Check
for Updates…, and once a day unless you turn off Moss › Check for Updates Automatically. It installs
only when you click Install and Restart, and only after both signatures, the SHA-256 and the seal of
the new app hold.

## Build from source

**You need** a Mac with Apple silicon and Apple's command line tools, Node 22.18 or later (24.7 or
later for `pnpm app:release`), pnpm 11, and Rust (rustup, stable).

```sh
pnpm install
pnpm dev        # the screens, on http://127.0.0.1:7378
pnpm app:dev    # in a second terminal: Moss.app from its source
```

| Command | What it does |
| --- | --- |
| `pnpm app:dev` | Starts Moss.app from its source, with the screens from `pnpm dev`. |
| `pnpm app:build` | Builds Moss.app and its disk image, with no tamper lock. |
| `pnpm app:release` | Builds, seals and signs Moss.app, makes its disk image, then packs the signed update. |
| `pnpm app:keys` | Makes the publisher keys, once. It never replaces a key file that exists. |

The app lands in `target/release/bundle/macos/Moss.app` and the disk image in
`target/release/bundle/dmg/`. A release needs the publisher keys in `~/.config/moss/publisher.key`.
Each Moss that you ship trusts only the keys that it was built with, so keep an offline copy of
that file. Set `MOSS_UPDATE_FEED=https://…/moss-update.json` to give a release its update address.

Build from source only to check Moss or to prepare a contribution: [the license](#license) doesn't
allow sharing a build or using one in place of a release. Tests, checks and the layout of the code
are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Architecture

```
Moss.app ─ one Tauri 2 process
├── The screens    TypeScript + React 19, in the Mac's own WebKit
│                  one command to the engine, strict CSP with Trusted Types
└── Enigma         Rust, in the same process
    ├── enigma-fs · enigma-git · enigma-term · enigma-lsp · enigma-debug
    ├── enigma-jupyter · enigma-net (Pulse) · enigma-run (launch path, local cloud)
    └── enigma-assist (assistants) · enigma-ext (extensions) · enigma-dev · enigma-core
```

| Layer | Built with |
| --- | --- |
| App shell | Tauri 2, WebKit |
| Engine | Rust 2024, Tokio, rustls (TLS 1.3, post-quantum key exchange), ripgrep's search engine, QuickJS |
| Screens | React 19, TypeScript 7, Zustand, CodeMirror 6, xterm.js, Shiki, Tailwind CSS 4 |
| Build and tests | Vite 8, Vitest, Biome, Cargo, Playwright Core with Chrome |

## Documentation

| Read | For |
| --- | --- |
| [The Moss guide](docs/guide.md) | Every part of Moss, one section each |
| [SECURITY.md](SECURITY.md) | What Moss protects, how, and what no app can protect |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |
| [Moss 1.0 notes](docs/moss-1.0-notes.md) | Decisions and known limits |
| [Moss.app notes](app/README.md) | The tamper lock, the signatures and the build of the app |
| [Approved designs](docs/design/moss-1.0/README.md) | The design boards of Moss 1.0 |

## FAQ

<details>
<summary><b>Is Moss open source?</b></summary>

No. Moss is source-available: its code is public so that you can read it, check its security and
help, but it is not open source. You may not copy it, share it, change its protections or present it
as your own. [License](#license) has the short version, and [LICENSE](LICENSE) the full terms.
</details>

<details>
<summary><b>Does my code leave my Mac?</b></summary>

Only through something that you allowed. Enigma goes out for language servers, the extension store, the security check,
Pulse requests to hosts that you allowed, git, and the assistants that you turn on for a repo. Each
assistant asks for its own consent for each repo, and "What leaves your Mac" lists the files that
it read through Moss. Codex reads files with its own commands, and those reads are not on that list.
The full list is in [SECURITY.md](SECURITY.md#the-network).
</details>

<details>
<summary><b>Which assistants work with Moss?</b></summary>

Claude Code, Codex and the Antigravity CLI, which you install and sign in to yourself; Moss bundles
none of them. You can also add a program that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) or a model behind an OpenAI-compatible
address.
</details>

<details>
<summary><b>What should I know before I install?</b></summary>

Moss comes from [GitHub Releases](../../releases/latest) as one disk image,
`Moss_<version>_aarch64.dmg`, for Macs with Apple silicon and macOS 13 or later. Know its limits:

- Apple has not notarized it, so macOS asks you to confirm the first start ([Install](#install)).
- A build with no update address, as 1.1.0 is, does not update itself: install a new version by
  hand ([Install](#install)).
- Masking covers only the secrets in Moss's vault. Terminal output is not masked yet, and neither
  are the files that an assistant reads: they go to its provider as they are.

[SECURITY.md](SECURITY.md#what-no-app-can-protect) and the [Moss 1.0 notes](docs/moss-1.0-notes.md)
list the rest.
</details>

<details>
<summary><b>Does Moss run on Intel Macs?</b></summary>

No. Moss 1.1 is built for Apple silicon (arm64) only.
</details>

<details>
<summary><b>Why does macOS warn me the first time?</b></summary>

Moss.app has an ad-hoc signature, not a Developer ID, and Apple has not notarized it. Its own tamper
lock checks every file of the app at each start. [Install](#install) shows the one-time step.
</details>

## Contributing

Bug reports, ideas and reports about extensions are welcome: [open an issue](../../issues/new/choose).
Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start, and follow the
[Code of Conduct](CODE_OF_CONDUCT.md). A pull request is welcome after we agree on the change in an
issue; by sending one you accept the Contributions section of [LICENSE](LICENSE).

**Found a security problem?** Don't open a public issue. [SECURITY.md](SECURITY.md#report-a-problem)
says how to report it.

## License

Moss is **source-available, not open source**. All rights reserved. The
[Moss Source-Available License](LICENSE) gives the full terms; in short:

| You may | You may not |
| --- | --- |
| Read the code, check its security and report problems | Copy any part of it into another project, product or service |
| Install the official releases and use Moss for your own work | Share, sell or host Moss, a build of it or a changed version |
| Build it on your own Mac to check it or to prepare a pull request | Remove or get around the tamper lock, signatures or license checks |
| Fork it on GitHub to send a pull request | Present Moss or its code as your own, or use its name and mark |
| | Train or evaluate an AI model on its code, docs or artwork |

For anything else, ask first: [open an issue](../../issues/new/choose). The open-source packages in
Moss keep their own licenses; each build lists them in `THIRD-PARTY-NOTICES.txt` in the app.

## Acknowledgments

Moss stands on the work of many open-source projects, among them [Tauri](https://tauri.app),
[CodeMirror](https://codemirror.net), [xterm.js](https://xtermjs.org), [Shiki](https://shiki.style),
[React](https://react.dev), [Tokio](https://tokio.rs), [rustls](https://github.com/rustls/rustls),
[ripgrep](https://github.com/BurntSushi/ripgrep), [QuickJS](https://bellard.org/quickjs/),
[Open VSX](https://open-vsx.org), [OSV.dev](https://osv.dev) and the Floci cloud emulators, and the
motion libraries thinking-orbs, border-beam, liquid-gooey and metal-fx.

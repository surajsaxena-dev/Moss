# Security

Moss reads your code, runs it, and works with AI assistants on your Mac. This file says what Moss protects, how it protects it, and what no app can protect.

Moss is one Mac app:
- **The engine** is Enigma, written in Rust, inside Moss.app.
- **The screens** are TypeScript and React, shown by the Mac's own WebKit.

There is no other server, no Node.js runtime and no browser engine of its own.

## How the parts talk

- **One door.** The screens reach the engine through a single command, `enigma_call`. Moss.app's capability file allows that command, moving and zooming the window, and listening to the engine's events. Every other command of the app framework is refused (checked in a probe build).
- **A strict page.** The page runs under a content security policy that allows only its own scripts and styles: no `eval`, no inline styles, no network of its own, and Trusted Types for every HTML string. The only frames it may show are your own VS Code, on 127.0.0.1, ports 7340 to 7349. Moss records each violation, and its browser tests fail on any.
- **Arguments are checked.** Every call names its arguments exactly. An unknown field, a wrong type or a bad path is refused before any work starts.
- **Contained failures.** A failure in one call fails only that call; Moss keeps running.

## Your projects

- **Paths stay in their project.** Every path from the screens is resolved inside the project's folder, also through symbolic links. A path that leaves the folder is refused. The `.git` folder changes only through git.
- **Read-only until you allow more.** A project opens read-only. "Allow changes" lets Moss write its files. "Allow terminals" lets terminals, tasks, debuggers, kernels and git hooks run in it. Moss asks in its own sheet, then macOS asks in a native dialog. At most three dialogs show in a minute. You can take each consent back, and what needs it stops.
- **Saves don't lose data.** A save writes a new file and renames it into place, keeps the file's mode, and refuses to overwrite a change made outside Moss since you opened the file.
- **Deletes can be undone.** A removed file goes to Moss's trash for that project, from where Undo brings it back.
- **Git without surprises.** Until you allow terminals, git runs no hook, filter, textconv, external diff or merge driver of the project. Addresses with transport helpers (`ext::`) or hidden characters are refused. The commit guard blocks a staged secret, a file over 50 MB and conflict markers.

## Secrets at rest

- **Encrypted drafts and private data.** Your unsaved drafts and Moss's private data are encrypted with AES-256-GCM. The 256-bit key lives in your login Keychain (`dev.moss.enigma`), readable only by Moss. Each record is bound to its place, so a record cannot be moved to another one.
- **The vault.** The secrets that you give Moss (API keys, tokens of web requests) live in your Keychain (`dev.moss.enigma.vault`). Saving one needs a dialog. No call of the screens ever gets a value back.
- **Masked output.** The values of your vault are masked in the output of debug runs, test runs, proof runs, notebooks and container logs, in web answers, and in what you send to an assistant: your words, the lines that you select and the text files that you drop.
  - Masking covers only the values in Moss's vault, each of at least 6 characters, and only where they show as they are. A secret that is not in the vault, or a value that is cut, encoded or split, is not found.
  - Not masked: terminals, the editor, the files that an assistant reads and the output of its commands, a dropped image or other binary file, and the audit log of the Auto mode.

## The network

Enigma talks to the network only for these, each with its own rules:

| What | Rules |
|---|---|
| Language server downloads | Only after a dialog, only from a fixed list of hosts, with the size and SHA-256 that Moss knows. Archives are unpacked safely: no `..`, no absolute path, no link that leaves, no special file. npm servers install from a lock file, checked package by package, with no script. |
| The extension store | Only while you use the store. It asks `open-vsx.org` and `openvsx.eclipsecontent.org`, and no other host. A question has the words that you typed and the kind that you opened, nothing of your projects. The pictures of the store come through Enigma too. An address of a .vsix file that you paste goes to the host in it, over https only. |
| The security check of a project | Only after you allow it. It sends package names, ecosystems and versions to OSV.dev, nothing else. |
| Web requests of Pulse | Only to hosts that you allowed for that project. No redirects followed, no cookies kept, no proxy. A secret goes only to a host that you allowed it for. |
| Git fetch, pull, push and clone | Through your own git and its sign-in. |
| Assistants | Through their own programs (Claude Code, Codex, the Antigravity CLI), with their own sign-in, not through Enigma. What goes to the provider: your words, the lines and files that you give it, the files that it reads, the output of its commands, and the name and path of the repo. Moss keeps a sealed record for each day of what went where: the provider, the model, the tokens and the paths of the files that went through Moss, but no text. |

**Quantum-safe key exchange.**
- All of Enigma's own connections use rustls with TLS 1.3. They offer the hybrid post-quantum key exchange X25519MLKEM768 first.
- On 2026-12-16 registry.npmjs.org negotiated it. github.com chose X25519, because it does not offer the hybrid yet.
- AES-256 keeps the strength of a 128-bit key against a quantum computer.

## Programs that Moss runs

- **No shell for Moss's own commands.** Commands that Moss builds itself start with argument lists. Terminals run your login shell, and tasks of your project run there, with a clean environment.
- **Moss decides what an assistant asks of it.** A change and a command of an assistant come to Enigma, and the mode of the session decides. An assistant never writes a file itself.
  - Plan writes nothing and runs nothing.
  - Ask shows each change as a card and asks for each command.
  - Keep writes changes as they come, undoably. Commands still ask. It needs "Allow changes".
  - Auto also runs a fixed list of read-only commands (`git status`, `git diff`, `ls`, `grep`) with checked arguments, inside the project, and logs each step to `~/Library/Application Support/dev.moss.ide/enigma/assist/auto.log` (readable only by you, not masked). It needs "Allow changes" and "Allow terminals".
  - In any mode but Plan, "Allow this command for this chat" lets that exact command run again in the session without asking, until "Allow terminals" ends: then the commands that wait get "no", and each allowed command asks again. Every command needs "Allow terminals", and it runs as you, with no sandbox.

  The assistants' own auto and "skip permissions" modes are never turned on. Ultracode stays off until its sub-agents can be shown to pass the same checks.
- **Reads, by assistant.** What an assistant reads goes to its provider.
  - Claude Code and Antigravity read through Enigma's checks: only the project, and never a secret file such as `.env`.
  - Codex reads with its own commands, in its own read-only sandbox with no network. Moss does not check these reads: Codex can read other files of your user, secret files too. Only a command that leaves its sandbox comes to Moss. The consent dialog of Codex says so.
- **What Moss does not check.** Each assistant program runs as you, with a clean environment but without the macOS sandbox of the extensions. Its own connection to its provider, its own sign-in and files of credentials, the MCP servers that you turn on (a server with a program runs it with your rights, and needs "Allow terminals"), and what a program of your own does by itself are outside Moss's checks.
- **The code of an extension runs apart, behind a fence.** Color themes, file icons and snippets are only data. Code runs in a Node.js process of its own for each project, never in the screens and never in Enigma.
  - It needs three things from you: the dialog of its install, and the consents of the project for changes and for terminals. Take one back, and its process ends.
  - The fence is the sandbox of macOS. The process can't read your SSH, GPG, cloud, Docker, Kubernetes and GitHub keys, your keychains, your browsers, your mail, your messages, or the data of Moss. It can't write your shell start files, your Git settings, your launch agents or your apps.
  - One extension runs in a process of its own, with a wider fence: Claude Code, and only its build from Open VSX whose signature fits (a file or a link of the same name runs with the others). It keeps your sign-in, so its fence also lets it use your login Keychain and read and write `~/.claude/.credentials.json`. The rest of the fence is the same, and no other extension shares its process. In the Keychain, macOS asks you before a program that did not make an item reads it: the items of Moss and of your other apps stay closed to it unless you say yes. The items that a script made with the `security` command are open to it.
  - Inside the fence, an extension can do what your own programs can: read and change your other files, and use the network. Get only extensions that you trust, as in VS Code.
  - An extension can keep files with a hidden name (`.something`) in its own folder. It can't change the files that came with it, which its signature covers, or the ones of another extension.
  - What an extension types into a terminal of Moss runs outside the fence, as everything in that terminal does. You see it there.
  - Passwords that an extension keeps stay in memory, and are gone when it ends. They are not in your keychain.
  - Its pages come from 127.0.0.1 under a secret address, in a frame with an origin of its own. They can't reach the screens of Moss. A link in them opens only after you say yes to its site.
  - A file of Open VSX must have the SHA-256 that the gallery names, and its Ed25519 signature must fit the key of Open VSX that is built into Moss. A file that doesn't fit is deleted.
  - An extension with code, or one with no signature that Moss knows, needs your yes in a native dialog. The dialog says where the file comes from.
  - The archive is unpacked as safely as a language server: no `..`, no absolute path, no link that leaves, with a limit on files and bytes. A part of an extension can't name a file outside its own folder.
  - The text of an extension's page shows no pictures and runs nothing.
- **A program of launch.json starts only after you saw it.** The files of a project can name any program. So before the debugger of an extension starts one, a native dialog shows the command, every other part of the configuration, and the tasks before and after it. Signs that hide or turn text show as their codes, and what is too long for the dialog stands there by its name.
  - Moss keeps the SHA-256 of what you allowed, for each project, and asks again after any change: of the configuration, of a task, or of the settings of the project that it uses. A project that you remove from the list is forgotten.
  - What you saw is what runs: the extension gets the configuration from Enigma, not from the file.
  - The program and its debugger run behind the fence of the extensions, so they can't read your keys. A program that the debugger starts in a terminal of Moss runs outside the fence, as everything in that terminal does.
  - A run that an extension starts by itself has no such dialog: you let its code run before, and it could start the program without Moss.
  - Enigma never stops a process because a debugger names its number.
- **The assistant that finds extensions** gets your words and the names of your extensions. It starts in an empty folder, with no project, no command and no file. Its answer is only a list of names: Moss looks each one up in Open VSX, and you press Get.
- **Pulse scripts in a sandbox.** They run in QuickJS, with a fresh context for each run, no modules, no network, no files, 64 MB of memory and one second of time.
- **The local cloud stays local.** The Floci emulators listen on 127.0.0.1 only, with pinned image versions. They get the Docker socket only if you turn that on, and Moss asks again first. Moss never deploys to a real cloud and never holds the keys of a real cloud account: for a real cloud it only writes the script.

## The app itself

- **Signed, with the hardened runtime.** Moss.app is signed ad hoc with the hardened runtime. The engine is compiled native code, stripped of symbols. The screens are built into the app. An ad-hoc signature has no Developer ID: it shows that the app has not changed since it was signed, not who signed it.
- **Not notarized.** Apple has not notarized Moss.app and no notarization ticket is stapled to it, so Gatekeeper refuses its first start until you open it by hand once (Install in the README). The tamper lock below is Moss's own check of its files with its own publisher keys. It is not Apple's notarization and does not replace it.
- **The tamper lock.** At each start, before the engine or a window, Moss.app checks every file and link of itself against a list signed with two keys: Ed25519, and ML-DSA-65 (FIPS 204, quantum-safe).
  - The list covers 114 files (64 MB), including the bundled TypeScript server that Moss runs.
  - A missing, added or changed file, or a list signed by another key, stops the app with "Moss is damaged", with no override. A forger must break both signatures.
  - The check takes about 25 ms.
  - It leaves out only the code signature of the app and the signature part of the main program (codesign covers them), and Finder's `.DS_Store` files.
  - A release build that has lost its list refuses to start too.
- **Updates.** A new version installs only when two checks pass. The update file has to carry both signatures from the keys inside the installed app. The new app then has to pass the tamper lock with those same keys. If either check fails, the app you have stays as it is. Moss asks before it installs and restarts. You can turn off the daily check in the Moss menu. Moss 1.1.0 is built with no update address, so it checks nothing.
- **No developer tools** in a release build, and no web inspector.

## What no app can protect

- **Reading the code on your own Mac.** A person who has Moss.app on their Mac can, with enough time, read what runs there. Tools with AI agents make this faster. Compiled code, signatures and the tamper lock make it slow, and make changes visible. They cannot make it impossible. That is why Moss keeps no secret in the app that would unlock anything on a server.
- **The signature of the app.** Moss.app has an ad-hoc signature, not a Developer ID. macOS cannot check who made it, and after each new version macOS asks once before Moss may read its Keychain key. A Developer ID with notarization closes these gaps.
- **The first code of the app.** The code that runs before the tamper lock (the app framework's start) is not covered by it. A person who changes the main program can remove the check, though macOS then sees a broken signature.
- **Changes between the check and the use.** A program running as you can change a file of the app after the check at the start. The lock also doesn't cover file permissions, extended attributes or an older signed build put back in place.
- **The disk image** is not encrypted. (Moss 0.4's was.) The tamper lock protects what is inside it.
- **Freezing the page's JavaScript prototypes** stays off: the terminal library that Moss uses changes one of them at start.
- **Your Mac's lock is the lock of Moss.** Moss has no lock screen of its own. When your Mac is locked, Moss is too.

## Report a problem

Do not open a public issue for a security problem. Report it privately: in the Security tab of this repository, choose [Report a vulnerability](../../security/advisories/new). Give the steps that show the problem, the version of Moss and your macOS version. Only the maintainer sees the report, and you will get an answer within 7 days.

If the Security tab shows no Report a vulnerability button, open an issue that asks for a private way to report, and say nothing about the problem itself in it.

# Moss Desktop

Moss in its own Mac app, with its own Rumi kernel. The Moss README tells how to build, install and use the app. This file has the security notes of the app.

## Security notes

### Each build

- The fuses of Electron are set in the plain build and in the protected build. Electron cannot run as Node.js, and it takes no `NODE_OPTIONS` and no debugger switch. It loads code only from `app.asar`, and it checks `app.asar` against `Info.plist`. The build reads the fuses again and stops when one is wrong.
- `@electron/fuses` 1.8.0 knows 8 fuses. Electron 44 has 9. The ninth fuse (WasmTrapHandlers) keeps its default: enabled. To disable it gives no protection. No newer `@electron/fuses` is in the offline store.
- Each build signs the app ad hoc with the hardened runtime. The app has no Developer ID.
- `Info.plist` has no text for the camera, the microphone or Bluetooth. Moss uses none of them.
- The build checks the Node.js tarball against a SHA-256 that `scripts/stage.mjs` pins (`NODE_SHA256`). It never takes a checksum from the server of the file. For a new Node.js version, take the value from `SHASUMS256.txt.asc`, and check its signature with the keys of the Node.js releasers first.
- The spawn helper of node-pty gets its execute bit in the stage. The sealed kernel loads node-pty from the app.

### Each start

- Each page runs in the sandbox of Chromium (`app.enableSandbox()`).
- Chromium sends `localhost` and each name under it (`moss.localhost`) only to 127.0.0.1 (`host-resolver-rules`). The kernel also holds [::1] on its ports.
- No page opens a new window, a webview or another page, except the desktop of the kernel in the window. A frame shows only the servers of the kernel, your VS Code servers (ports 7340 to 7349) and empty frames.
- The app has no disk cache (`disable-http-cache`) and no code cache of V8 for its window. The kernel sends the opened files of the sealed runtime with `Cache-Control: no-store`.
- The kernel gets only known variables of the environment: `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR`, `LANG`, `TZ`, `SSH_AUTH_SOCK`, `__CF_USER_TEXT_ENCODING` and the `LC_` variables. No option of Node.js, OpenSSL or dyld, and no proxy, reaches the kernel.
- Each run of Node.js reads the empty OpenSSL config of the app (`node/openssl.cnf`), never a file that `OPENSSL_CONF` names.
- `PATH` keeps only absolute folders.

### The protected build

- The app takes no argument that starts with `-`. The exceptions are the arguments that macOS adds (`-psn_…`, `-NS…`, `-Apple…`) and `--user-data-dir=<folder>`. A second check asks Chromium for its switches (`src/switches.js`). A refused start stops at once.
- The secret of the launch goes only to the exact ports that the kernel bound. The kernel gives them in its answer to `rumi up --json`. A header `x-rumi-host` that a page sets goes away first.
- The Unix socket of the kernel needs the secret of the launch too. Only the rumi command of this launch can connect. `rumi close` stops a kernel of an earlier launch with SIGTERM.
- The tamper lock lists each file and each link in `Contents`: `Info.plist`, `MacOS`, `Frameworks` and `Resources`. It leaves out three things: the code signature of the app, the signature part of the main program, and the `.DS_Store` files of the Finder. The last signature of the build changes the first two, and codesign covers them. A folder or a link with the name `.DS_Store` stays in the list.
- The import hook of Rumi refuses a plain code file in the sealed runtime. Only the hook itself stays plain.

### What stays open

- Library validation stays off. The app and its Node.js have only an ad-hoc signature. Electron and node-pty have no team, so macOS must load them with no team check. The owner decides about a Developer ID. With a Developer ID, library validation can be on.
- The main program and the Electron framework run before the tamper lock. A person who changes them can remove the check. The ad-hoc signature does not stop that person.
- The tamper lock does not cover the signature part of the main program. A person who signs the program again with other entitlements passes the tamper lock.
- A program of your user can still change the files of the app between the check at the start and their use.
- The tamper lock reads about 500 MB at each start, with the frameworks.

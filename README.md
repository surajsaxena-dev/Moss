# Moss

Moss is one app with four IDEs. It installs into Rumi as a web app.

- **Soul**: code in any language. Files, search, changes and a panel are one key away.
- **Atman**: run a line and see the result. The values, the plots and the help stand next to the code.
- **Zeal**: code, notes and charts on one page. Each cell keeps its output.
- **Gusto**: the shape of a large codebase. See what a change reaches and how its tests run.

Moss Home shows a map of the repo and the IDE that fits it best.
Each IDE keeps its own open files, its own look and its own hue.
The first look is Threadwork: numbered picks and thin threads link the parts that belong together.
Each IDE follows the desktop: Dark or Pastel. You can also choose a theme for each IDE.
Moss opens a file in the IDE that fits it. A setting turns this off.
All IDEs share a debugger, test lanes, Gauge and the language servers of your computer.
Moss can also open the VS Code that you installed, in a frame.

## Install Moss into Rumi

1. Install the packages. The command uses only the local package store:

   ```sh
   pnpm install --offline
   ```

2. Make your publisher key. Do this one time only:

   ```sh
   pnpm key
   ```

   The keys go to `~/.config/moss/publisher.key`, outside the project: an
   ed25519 key and an ML-DSA-65 key, which is quantum-safe. Keep this file
   safe. An update of Moss must have the same keys. A key file of an older
   SDK gets its ML-DSA key with `pnpm key:quantum`.

3. Make the installer:

   ```sh
   pnpm pack:app
   ```

   The installer is `release/Moss-0.2.0.rumiapp`.

4. Install it in Rumi. Use one of these two ways:

   - Open `release/Moss-0.2.0.rumiapp` in the Files app of Rumi.
   - Run `rumi app install release/Moss-0.2.0.rumiapp`.

Rumi shows the publisher, the fingerprint of the key and the capabilities.
You approve the install. Then Moss opens from the Dock of Rumi.

## Development

You need Node 22.18 or later and pnpm 11.

| Command | What it does |
| --- | --- |
| `pnpm dev` | Starts the dev server on `http://127.0.0.1:7378`. |
| `pnpm build` | Builds the app into `dist/`. |
| `pnpm typecheck` | Checks the types. |
| `pnpm lint` | Checks the code style with Biome. |
| `pnpm test` | Runs the unit tests with Vitest. |
| `pnpm e2e` | Runs the end to end tests: Moss in a window of a real Rumi. |
| `pnpm key` | Makes the publisher key. |
| `pnpm pack:app` | Builds the app and makes the signed installer. |
| `pnpm vendor` | Packs `@rumi/app-sdk` and `@rumi/design` again from a Rumi checkout. |

The dev server shows the page only. Moss gets its data only inside a window of Rumi.

The Rumi packages come from `vendor/` as tarballs.
To update them, run `pnpm vendor`.
The script reads the Rumi checkout at `../Rumi`.
Set `RUMI_DIR` to use another checkout.

The Rumi packages ship TypeScript.
Node does not strip types under `node_modules`.
`scripts/strip-types.ts` strips the types of the Rumi packages for the tools.

### End to end tests

The end to end tests run Moss in a window of a real Rumi, in Google Chrome.
They need these things:

- A checkout of Rumi at `../Rumi`. Set `RUMI_DIR` to use another checkout.
- The packages of that checkout (`pnpm install` in it).
- Google Chrome in `/Applications`.

`pnpm e2e` builds Moss and signs an installer with a new key for the run.
Each test file starts a Rumi kernel in its own temporary home.
Then it installs Moss and opens the desktop of the checkout.
The tests use the mock driver of Rumi, not your Claude account.

| Variable | What it does |
| --- | --- |
| `RUMI_DIR` | The checkout of Rumi to use. |
| `MOSS_E2E_BUILD=0` | Uses the build in `dist/` as it is. |
| `MOSS_E2E_SHOTS` | A folder for the screenshots of the tests. |

### Layout

- `src/moss/` holds the IDEs. It is the Moss app of the Rumi shell.
- `src/ui/`, `src/kernel/`, `src/terminal/` and `src/viewers/` hold the parts of the shell that Moss uses.
- `src/styles/` holds the stylesheets.
- `src/main.tsx` starts the link to Rumi. `src/App.tsx` shows the IDEs or a calm state.
- `rumi.app.json` is the manifest. The packer adds the files and the key.
- `test/` holds the unit tests. `e2e/` holds the end to end tests and their harness.

## Security model

- **Own origin.** Rumi serves Moss at `http://moss.localhost:<port>`. No other app can read its storage.
- **Strict CSP.** Scripts and styles come only from the origin of Moss. Moss has no inline script and no inline style.
- **Trusted Types.** Only the policies `app` and `dompurify` exist. DOMPurify cleans all outside HTML.
- **Ticket.** The desktop gets a ticket from the kernel. It gives the ticket only to the origin of Moss.
- **One use.** A ticket works one time, for 60 seconds. Moss asks for a new ticket after a drop.
- **Capabilities.** Moss asks for the groups `read`, `write`, `run`, `code` and `consent`. It gets nothing more.
- **Consents.** Each repo still asks you first. "Write" allows changes. "Shell" allows terminals, kernels, debug and test runs.
- **Dialogs.** Rumi shows its own dialog for each consent. Moss cannot answer the dialog.
- **Lock.** When Rumi locks, the kernel stops the calls of Moss, and the desktop removes its window. When Moss sees the lock first, it starts its page again. No file text, output or value stays in its memory.
- **Drafts.** Moss keeps each unsaved change in the kernel of Rumi, encrypted, 2 seconds after the last key. After the unlock, Moss opens the files again with their changes. A save removes the draft.
- **Messages.** Moss sends its messages only to the origin of the desktop. The desktop names Moss on its notes and tasks.
- **Files.** Moss reads files only through the kernel. It has no `/files` address of the desktop.
- **Signatures.** Two publisher keys sign the manifest: ed25519, and ML-DSA-65, which is quantum-safe. Rumi installs Moss only with both. The manifest holds the SHA-256 of each file.

## License

Proprietary. All rights reserved. See [LICENSE](LICENSE). The open-source packages in Moss keep their own licenses: the build lists them in `THIRD-PARTY-NOTICES.txt` in the bundle.

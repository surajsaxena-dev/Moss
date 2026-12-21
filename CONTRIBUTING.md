# Contributing to Moss

Thank you for helping Moss get better. This file says how to report a problem, how to propose a
change, and how to build and test Moss.

> **Moss is source-available, not open source.** You may read the code, build it on your own Mac to
> check it, and change a fork only to send a pull request here. You may not copy it elsewhere or
> share a build. [LICENSE](LICENSE) has the full terms. Open an issue and agree on a change before you
> write code for it.

## Report a bug

[Open an issue](../../issues/new/choose) with the **Bug report** form. Say:

- the version of Moss (Moss › About Moss) and of macOS, and your Mac (Apple silicon model);
- the IDE (Soul, Atman, Zeal or Gusto) and the steps that show the problem;
- what you expected, and what happened instead;
- the logs, if they help: Help › Show the Logs in Finder. Take secrets out first.

**A security problem never goes in a public issue.** Follow [SECURITY.md](SECURITY.md#report-a-problem).

## Propose an idea

Use the **Feature request** form. Describe the problem that you have before the solution that you
want: what you tried to do, and where Moss stood in the way.

## Report an extension

An extension from Open VSX that doesn't work in Moss, or one that works and should get the
**Works in Moss** mark: use the **Extension report** form, with its id (`publisher.name`), its
version, and what you did.

## Propose a change to the code

1. Open an issue first, and agree on the change.
2. Keep a pull request to one change, with tests for it.
3. Run every check below before you ask for a review. All of them must pass.
4. Update [CHANGELOG.md](CHANGELOG.md), and the [guide](docs/guide.md) or [SECURITY.md](SECURITY.md)
   when the change shows in the app or touches what Moss protects.

By sending a contribution (a pull request, code, text, artwork or an idea) you confirm that you have
the right to send it, and you give the Owner a license to use it, as section 3 of [LICENSE](LICENSE)
says. You keep your copyright. Send only your own work, and never code that you copied from a source
with other terms.

### Writing style

The text of Moss (screens, docs, commit messages) uses plain words and short sentences. Say what
happens, from the point of view of the person at the Mac: "Moss asks first", not "a consent prompt is
displayed". Name keys with their symbols (⌘, ⌃, ⌥, ⇧).

## Development

Set up once with `pnpm install` (the tools are listed in the [README](README.md#build-from-source)).
Then run `pnpm dev` for the screens and `pnpm app:dev` for Moss.app.

| Command | What it does |
| --- | --- |
| `pnpm dev` | Starts the dev server of the screens on `http://127.0.0.1:7378`. |
| `pnpm build` | Builds the screens into `dist/`. |
| `pnpm typecheck` | Checks the types. |
| `pnpm lint` | Checks the code style with Biome. |
| `pnpm test` | Runs the unit tests of the screens with Vitest. |
| `pnpm e2e` | Runs the browser tests: the screens in Chrome, on the dev server of Enigma. |
| `cargo test --workspace` | Runs the tests of Enigma and of Moss.app. |
| `cargo clippy --workspace --all-targets -- -D warnings` | Checks the Rust code. |
| `node scripts/check.mjs` | Runs all of the checks above and reports each as passed, failed or skipped ([docs/checks.md](docs/checks.md)). |

### Browser tests

The browser tests run the built screens in Google Chrome against the real engine: `enigma-devserver`,
Enigma with test hooks, over a WebSocket on 127.0.0.1. Each test file starts its own dev server with
a new data folder and a new home folder, so no setting of yours is read. The assistants are
stand-ins (`fake-claude`, and `fake-acp` for an assistant of your own), never the real programs. Native dialogs are answered by the
dev server, and each test ends with a check that no Content Security Policy violation and no
console error happened.

`pnpm e2e` builds the screens and the dev server first. You need Google Chrome in `/Applications`.

| Variable | What it does |
| --- | --- |
| `MOSS_E2E_BUILD=0` | Uses `dist/` and the dev server as they are. |
| `MOSS_E2E_SHOTS` | A folder for the screenshots of the tests. |
| `MOSS_E2E_LOOK` | Runs the tests in other settings: a list of `pastel`, `reduce-motion`, `reduce-transparency` and `w<width>`, for example `pastel,reduce-motion,w900`. |
| `MOSS_E2E_AUDIT=1` | With `MOSS_E2E_SHOTS`, each screenshot also writes `<name>.json`: text with low contrast, text that is cut, text out of the window, a sideways scroll, glass, and each motion. |
| `MOSS_E2E_TRACE=1` | Prints each call that Enigma refused, with its code. |
| `MOSS_E2E_DOCKER=1` | Also runs the test of the local cloud in real Docker. |
| `MOSS_REAL_EXTENSIONS`, `MOSS_REAL_PROJECT` | Run `e2e/real.e2e.test.ts` with real extensions (`.vsix` files) in a real project. |

For example, to check the Pulse room in the pastel theme at 640 px:

```sh
MOSS_E2E_LOOK=pastel,reduce-motion,reduce-transparency,w640 MOSS_E2E_AUDIT=1 \
  MOSS_E2E_SHOTS=/tmp/moss-shots pnpm exec vitest run --config vitest.e2e.config.ts e2e/pulse.e2e.test.ts
```

### Layout

- `src/moss/` holds the IDEs and their parts: `launch/` (Gusto's launch path and the local cloud),
  `pulse/` (web requests), `ai/` (the assistant panels),
  `extensions/` (the store and the code of extensions), `notebook/`, `git/`, `files/`,
  `blueprint/`, `languages/` and `layout/` (the panes).
- `src/engine/` is the client of Enigma. `src/ui/`, `src/terminal/` and `src/viewers/` hold the
  shared parts of the screens, and `src/styles/` the stylesheets.
- `enigma/crates/` holds Enigma, one crate for each part: `enigma-core`, `-fs`, `-git`, `-term`,
  `-lsp`, `-debug`, `-jupyter`, `-net` (Pulse), `-run`, `-dev`, `-assist`, `-ext`, then `enigma`,
  which puts them together, and `enigma-devserver` for the browser tests.
- `app/` is Moss.app: the Tauri shell, the menus, and the tamper lock (`app/src/seal/`,
  `app/scripts/seal.mjs`).
- `vite/` holds the plugins of the build, with the notices. `test/` holds the unit tests, and `e2e/`
  the browser tests and their harness.

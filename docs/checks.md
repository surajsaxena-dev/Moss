# The checks of Moss

This page says which checks guard a change of Moss, who answers for each, how to run them, and how
to read a result. [The permission matrix](permission-matrix.md) lists what each check protects.

## One command

```sh
node scripts/check.mjs                      # every check
node scripts/check.mjs --only lint,unit     # some checks: the others are "not run"
node scripts/check.mjs --report out.json    # also write the report as JSON
```

| Id | Command | Needs |
| --- | --- | --- |
| `typecheck` | `pnpm typecheck` | `node_modules` (`pnpm install`) |
| `lint` | `pnpm lint` | `node_modules` |
| `unit` | `pnpm test` | `node_modules` |
| `rust-test` | `cargo test --workspace --locked --no-fail-fast` | cargo (rustup's folder is added to the PATH, as in `e2e/setup.ts`) |
| `rust-clippy` | `cargo clippy --workspace --all-targets --locked -- -D warnings` | cargo |
| `e2e` | `pnpm e2e` | a Mac with Apple silicon, Google Chrome in `/Applications`, cargo, `node_modules` |

**How to read a result.**

- Every selected check runs, even after one has failed, so the report is whole.
- A check passes only when its command ends with exit code 0. A command that a signal stopped, or
  that could not start, fails.
- A check whose machine or program is missing is **skipped**, with the reason. A check left out by
  `--only` is **not run**. Neither is ever counted as passed.
- The result of the run: **fail** (exit code 1) when a check failed; else **unknown** (exit code 2)
  when a check did not run; else **pass** (exit code 0).
- For `unit`, `rust-test` and `e2e`, the report also counts the tests: passed, failed and skipped.
  A test that a check skipped (Docker, Python, real extensions; Rust tests marked `#[ignore]`) is
  listed as skipped, not passed. The [live canaries](#live-canaries) track those.
- The report names the version of Moss, the commit, whether the tree had uncommitted changes, the
  machine, and for each check its command, the version of its tool, its exit code and its time.

`test/check.test.ts` checks these rules with synthetic checks (real Node processes that pass, fail,
get killed or are missing), and runs the script once with a real check.

## Owners

Moss has one maintainer today, who holds every role below. Each role answers for its checks: it
runs them, reads the report, and decides on a failure or a skip.

| When | Checks | Role |
| --- | --- | --- |
| Every change | `typecheck`, `lint`, the affected `unit` tests and the affected Rust tests, with the mode, consent and denied-path tests of the [permission matrix](permission-matrix.md) | Author of the change |
| A merge candidate | All six checks: `node scripts/check.mjs --report report.json`. The report goes with the pull request. | Integration |
| A change of an assistant | The assistant tests of the matrix and the [recovery fixtures](#recovery-fixtures), on the stand-in programs | QA |
| A supported provider | Its [live canary](#live-canaries), on a disposable profile, by hand | Provider owner |
| A supported extension | Its live canary in `e2e/real.e2e.test.ts`, by hand | Extension owner |
| A release candidate | All six checks on the release commit, then `pnpm app:release` on the maintainer's Mac ([app/README.md](../app/README.md)) | Release owner |

## On GitHub

`.github/workflows/ci.yml` is a proposal. It runs the same command on a GitHub Mac with Apple silicon
and keeps the report as an artifact. **It has never run yet.**

- **A manual gate.** It runs only when a maintainer starts it (Actions › Checks › Run workflow). The
  `pull_request` trigger stays a comment until its runs are reliable; turning it on is the owner's
  choice.
- **Untrusted code, few rights.** The token of the job can only read the repo (`permissions: {}` at
  the top, `contents: read` for the job). Checkout does not keep the token. There are no secrets,
  no caches (`package-manager-cache: false`) and no `pull_request_target`.
- **Release apart.** `pnpm app:release` (the publisher keys, the seal and the update feed) never runs
  in this workflow. If it moves to CI, it gets a workflow of its own: started by hand or by a tag,
  never by a pull request, in a protected environment that holds its keys.
- **Pinned inputs.** Each action is pinned to a full commit, Node and Rust to exact versions, pnpm to
  `packageManager` of `package.json`, and the packages to `pnpm-lock.yaml` and `Cargo.lock`.
- **A skip is never green.** Exit code 2 (unknown) fails the job like a failure does. The report says
  which.

`test/ci-workflow.test.ts` keeps these rules: it reads the workflow, and it shows on a seeded copy
of each fault (an action on a tag, `pull_request_target`, an open trigger, a secret, a write right,
no default deny, a release step, a kept token) that the rules catch it.

**Not checked yet.** The workflow has not run on GitHub, so these are unknown: whether the `macos-15`
image has Google Chrome in `/Applications`, whether Node 26.12.1 installs there, and how long a run
takes.

## Recovery fixtures

Disposable fixtures for what can go wrong between a yes and its effect. Each runs on synthetic data
in a temporary folder: the stand-in assistant (`fake-claude`, which now has an `exit` step that dies
in a turn), throwaway publisher keys, an in-memory vault and key. No real account, key or network.

| Case | What must hold | Test | Command |
| --- | --- | --- | --- |
| Stale approval: a consent ends while a command waits | The command gets "no" and never runs; a late yes finds nothing | `a_shell_consent_that_ends_turns_a_waiting_command_into_a_no` | `cargo test -p enigma-assist --test recovery` |
| Stale approval: a command allowed "for this chat", then "shell" ends and comes back | It asks again under the new consent | `a_command_allowed_for_the_chat_asks_again_after_the_shell_consent_ends` | same |
| Stale approval: an answer sent through another session | It allows nothing, and the command still waits for its own session | `an_answer_for_another_session_allows_nothing` | same |
| Stale approval: a proof after its change moved | It shows Out of date, never passed | `proof/tests.rs::a_receipt_binds_the_result_to_the_change_the_project_and_the_toolchain`, `test/ai-proof.test.ts` (01C) | `cargo test -p enigma-assist --lib proof::`, `pnpm test` |
| Worktree change: you change a line while Keep waits to write | The change that no longer fits is not written; a change of another line keeps yours | `keep_never_writes_over_a_line_that_changed_after_the_assistant_read_it` | `cargo test -p enigma-assist --test recovery` |
| Worktree change: a save over a newer file | `E_CONFLICT`, nothing lost | `enigma-fs/src/edit.rs::write_update_create_and_conflict`, `two_saves_from_the_same_version_do_not_lose_data` | `cargo test -p enigma-fs --lib edit::` |
| Provider disconnect: the program dies in a turn, or ends with an error | The turn fails with a clear message, nothing is written, the waiting change stays a card, the next turn works | `an_assistant_that_dies_in_a_turn_fails_it_and_the_session_goes_on`, `rpc.rs::a_child_that_dies_fails_the_requests`, `tests/quit.rs::when_moss_quits_the_turns_and_their_programs_end` | `cargo test -p enigma-assist --test recovery`, `--test quit` |
| Extension removal | The store refuses a changed file; a removed extension leaves the list | `enigma-ext/tests/store.rs::a_file_that_changed_on_the_way_never_installs`, `e2e/store.e2e.test.ts` (Remove) | `cargo test -p enigma-ext --test store`, `pnpm e2e` |
| Draft recovery: a record changed on the disk or cut short | It is left out; the other drafts come back after a new start | `enigma-fs/src/drafts.rs::a_damaged_draft_is_left_out_and_the_others_come_back`, `an_old_start_of_moss_finds_its_drafts_again`, `e2e/drafts.e2e.test.ts` | `cargo test -p enigma-fs --lib drafts::` |
| Update failure | Nothing changes when a signature (either one), the seal, the bundle id, the version or the SHA-256 is wrong | `app/tests/update.rs` (9 tests, 2 new) | `cargo test -p moss-app --test update` |

Not covered yet (see the gaps of [the matrix](permission-matrix.md)): a removal while an extension
host runs with no screen open, a damaged record staying on the disk, the Keychain key going
missing, a sign-in that expires in a turn, and an update zip with two apps or a link.

## Live canaries

A live canary is a check against a real program, account or service. None runs in the checks above:
a passing stand-in never makes a provider or an extension **supported**. Each canary is run by hand,
on a disposable profile, by its owner, and its result is written down with the version it ran
against. Until then its state is **unknown**.

| Canary | How | Owner | State |
| --- | --- | --- | --- |
| Claude Code: sign in, a turn, a "no", an interrupt, a budget that runs out | Moss.app with a throwaway project and account | Provider owner | Unknown: not run |
| Codex: the same | Same | Provider owner | Unknown: not run |
| Antigravity CLI: the same | Same | Provider owner | Unknown: not run |
| Real extensions from Open VSX | `MOSS_REAL_EXTENSIONS=<folder> MOSS_REAL_PROJECT=<project> pnpm e2e -- e2e/real.e2e.test.ts` | Extension owner | Unknown: skipped in every run (no files given) |
| Notebooks with Python, the local cloud with Docker | `pnpm e2e` on a Mac with Python, and `MOSS_E2E_DOCKER=1` | Integration | Unknown where skipped: the report counts the skipped tests |
| An update from a real feed | A build with `MOSS_UPDATE_FEED`, a signed feed on a test address | Release owner | Unknown: no feed exists yet (1.1.0 has none) |
| A clean install, an upgrade and a broken update of the released DMG | A Mac or a VM with no Moss | Release owner | Unknown: not run |

## Results

Runs of `node scripts/check.mjs --report <file>` on a Mac with Apple silicon, macOS 27.2.1: Node
26.12.1, TypeScript 7.0.2, Biome 2.5.15, Vitest 5.0.3, cargo and clippy 1.100.1, Google Chrome
159.0.8154.108. The counts are tests: passed / failed / skipped.

| Run | Source | Unit | Rust | E2E | Result |
| --- | --- | --- | --- | --- | --- |
| Baseline, 20 Dec 2026 | `66fd290`, before the Rust changes of this order | 1468 / 0 / 0 | 1275 / 0 / 2 | 197 / 0 / 47 | pass |
| Before the commit, 21 Dec 2026 | `66fd290` and the changes of `24b851c`, not committed yet | 1482 / 0 / 0 | 1284 / 0 / 2 | 195 / **2** / 47 | **fail** |
| The two failed tests again, twice | the same build, `e2e/store.e2e.test.ts` only | | | 12 / 0 / 0 each time | pass |
| The commit, 21 Dec 2026 | `24b851c`, no uncommitted change | 1482 / 0 / 0 | 1284 / 0 / 2 | 197 / 0 / 47 | pass |

Type check, lint and clippy passed in every run.

- **A flaky test.** The run before the commit failed on two tests of `e2e/store.e2e.test.ts`: a theme
  color that did not come in time after the switch, then the snippets of an extension. The file
  passed alone twice, and the whole run passed on the commit. Nothing in this order touches the
  store. The failure stays in this table: the test is flaky, and it is not fixed yet.
- **What the skipped tests are.** The 2 Rust tests are marked `#[ignore]`: one reads this computer
  and prints, one needs a sealed app (`MOSS_APP`). The 47 browser tests are the real-extension file
  (`e2e/real.e2e.test.ts`, no files given) and the cases that need Docker (`MOSS_E2E_DOCKER=1`) or
  Python when it is not there. They are [live canaries](#live-canaries): they neither passed nor
  failed.
- **Not run:** `cargo fmt --check` (rustfmt is not installed for this toolchain), and the workflow on
  GitHub (it has never run).
- **A failing test first.** `a_command_allowed_for_the_chat_asks_again_after_the_shell_consent_ends`
  failed before the fix in `enigma-assist/src/service.rs` (with a new consent, the command ran with
  no question, so the question never came in 30 seconds) and passes after it.

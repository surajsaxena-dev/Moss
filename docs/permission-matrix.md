# The permission matrix of Moss

This page lists each capability of Moss that changes files, runs programs, downloads, sends data out
of the Mac or replaces the app: who asks for it, what it is bound to, where Enigma enforces it, how
it ends, and the tests that show a refusal, an end, a changed path, a wrong project and an untrusted
input. [The checks](checks.md) says how to run them and who answers for them.

**Evidence.** The places in the code come from reading it. Each test named here exists and passed in
the runs of `node scripts/check.mjs` recorded in [the checks](checks.md#results). A **gap** is a case
with no test yet.

## How a consent works

- A project (repo) has two consents, **write** ("Allow changes") and **shell** ("Allow terminals").
  Both start off. They are kept in `repos.json` (mode 0600) with the repo's random id and its root
  path, resolved once when the project is added (`enigma-core/src/repos.rs`).
- Only `repo.allow` gives one, and always through a native dialog (`enigma-core/src/sys.rs`), at most
  three dialogs a minute. `repo.revoke` and `repo.unmount` end it, and every module stops what needed
  it (`Core::repo_closed` hooks in each crate).
- Each call checks the consent itself (`Core::require`). A screen, a model or a project file can
  only ask: a missing consent comes back as `E_DENIED` with `consent: "needed"`.
- Other consents have their own stores: an assistant per repo and provider (`consents.json`), a
  web host per repo with the secrets that it may get, and the OSV check per repo (both in the
  sealed store).

Tests: `repos.rs::mount_consents_and_reload`, `enigma-devserver/tests/server.rs::confirms_are_no_unless_allowed`,
`app/src/shell.rs::quit_stops_what_needs_the_shell_consent_and_keeps_the_consents`.

## Write to the files of a project

| | |
| --- | --- |
| Actors | You, through the screens (`fs.*`, git); an assistant, through a proposed change |
| Bound to | The repo id and its root; every path is resolved inside the root, links included |
| Enforced | `enigma-fs/src/lib.rs` (`writer`, checked again after the lock), `enigma-fs/src/guard.rs`, `enigma-git/src/lib.rs`; assistant: `enigma-assist/src/turns.rs` (`propose_change` checks "write" again for each write), `changes.rs` (the base must still match) |
| Ends | `repo.revoke write`: uploads drop, Keep and Auto turns stop, language servers stop |

| Case | Tests |
| --- | --- |
| Refused, nothing written | `enigma-fs/src/edit.rs::write_needs_consent`, `enigma-git/tests/work.rs::every_change_needs_the_consent_write`, `enigma-assist/tests/claude_session.rs::keep_writes_as_they_come_and_you_can_undo` (Keep refused without "write"), `claude_session.rs::plan_writes_nothing_runs_nothing_and_ends_with_a_plan` |
| Consent ends | `edit.rs::losing_the_consent_stops_changes`, `claude_session.rs::a_turn_stops_when_its_consent_ends_or_its_project_goes` |
| Path or target changed | `edit.rs::write_refuses_bad_paths` (`..`, `/etc`, a link, `.git`), `edit.rs::links_never_lead_out_or_into_the_git_folder`, `edit.rs::write_update_create_and_conflict`, `edit.rs::two_saves_from_the_same_version_do_not_lose_data`, `claude_session.rs::keep_refuses_a_write_through_a_path_that_leaves_the_project`, `changes.rs::undo_never_overwrites_your_edit`, **new** `tests/recovery.rs::keep_never_writes_over_a_line_that_changed_after_the_assistant_read_it` |
| Wrong project | `edit.rs::remove_and_restore_refusals` (a trash entry of another repo) |
| Untrusted input | **new** `recovery.rs::a_mode_that_writes_needs_its_consents_when_a_session_changes_to_it` (a screen cannot switch a session to Keep or Auto without the consents), `test/ai-proof.test.ts` "no result authorizes a write: the write still asks for its consent", `test/ai-session.test.ts` "keeps the mode when the native dialog says no" |

Gaps: git writes across repos; the consent ending while a write waits for the lock.

## Run programs

| | |
| --- | --- |
| Actors | You (terminals, tasks, debuggers, kernels, git with hooks); project files (tasks, launch configurations, git config); an assistant (commands, MCP servers); extension code |
| Bound to | The repo id; a program starts in the root or a folder of it |
| Enforced | `enigma-term`, `enigma-run/src/calls.rs`, `enigma-debug`, `enigma-jupyter`, `enigma-git/src/lib.rs` (safe mode without "shell"), `enigma-lsp/src/manager.rs`, `enigma-ext/src/host.rs` (needs "write", "shell" and the yes for its code); assistant: `turns.rs` (Plan refuses, "shell" is checked before the list of commands allowed for the chat), `autocmd.rs` (the Auto list), `service.rs` (the answer of a screen is decided again; MCP servers with a program need "shell") |
| Ends | `repo.revoke shell`: terminals and their jobs, debug runs, kernels, language servers that run project code, the extension host and proof runs stop; commands that wait get "no"; Auto turns stop; **the commands allowed "for this chat" are forgotten** |

| Case | Tests |
| --- | --- |
| Refused, nothing runs | `enigma-term/tests/terminals.rs::a_terminal_needs_the_consent_shell`, `enigma-run/tests/run_calls.rs::a_task_needs_the_consent_shell`, `enigma-git/tests/work.rs::hooks_run_only_with_the_consent_shell`, `enigma-lsp/tests/lsp.rs::a_server_starts_only_with_the_consents`, `enigma-assist/src/proof/tests.rs::needs_the_consent_shell_before_any_dialog`, `claude_session.rs::a_command_waits_for_your_answer_and_needs_shell`, `claude_session.rs::a_skill_and_a_server_that_you_turn_on_ask_at_each_use`, `test/launch-runs.test.ts` "asks for the consent for terminals first, and does not start when you say no" |
| Consent ends | `terminals.rs::taking_back_the_consent_kills_the_shell_and_its_jobs`, `lsp.rs::servers_stop_with_their_consents_and_with_their_project`, `enigma-jupyter/src/tests.rs::a_real_kernel_that_crashes_is_dead_and_starts_again_and_stops_with_the_consent`, `proof/tests.rs::stops_when_the_consent_shell_ends_and_when_the_screen_goes_away`, **new** `recovery.rs::a_shell_consent_that_ends_turns_a_waiting_command_into_a_no`, **new** `recovery.rs::a_command_allowed_for_the_chat_asks_again_after_the_shell_consent_ends` |
| Path changed | `terminals.rs::the_shell_starts_in_the_project_or_a_folder_of_it`, `autocmd.rs::a_link_out_of_the_project_is_refused`, `proof/tests.rs::refuses_bad_paths_secret_files_the_git_folder_and_links_that_leave_the_project` |
| Wrong project or session | `enigma-run/tests/containers.rs::an_action_on_a_container_of_a_repo_needs_the_consent_of_that_repo`, **new** `recovery.rs::an_answer_for_another_session_allows_nothing` |
| Untrusted input | `work.rs::programs_of_the_config_never_run_in_the_safe_mode`, `enigma-git/tests/gitx.rs::a_transport_helper_never_runs_not_even_when_the_repo_config_allows_it`, `autocmd.rs::takes_the_list_and_nothing_else`, `guard.rs::refuses_the_web_subagents_and_unknown_tools`, `claude/run.rs::the_locks_are_in_the_arguments` (no flag that skips the permissions), `claude_session.rs::a_command_waits_for_your_answer_and_needs_shell` (a screen's yes becomes a no when commands are off) |

Gaps: revoking "shell" while a task terminal runs (only a new start is tested); debug runs, kernels,
language servers and git across repos; an MCP program after a revoke.

**Outside Moss's checks** (no test can show more than this): what an assistant program, an ACP
program of your own or extension code does by itself runs as you. Codex reads files with its own
commands in its own sandbox ([SECURITY.md](../SECURITY.md#programs-that-moss-runs)).

## Download

| | |
| --- | --- |
| Actors | You (an install from the store, a pasted `.vsix` or link, a language server) |
| Bound to | Not a project: the user's data folder |
| Enforced | Language servers: a fixed list of hosts, each redirect checked again, size and SHA-256 (`enigma-lsp/src/install.rs`). Extensions: Open VSX hosts only, SHA-256 and the Ed25519 signature of Open VSX, id and version must match; a file or link of yours always asks; code runs only after its own yes (`enigma-ext/src/gallery.rs`, `shelf.rs`) |
| Ends | `lsp.uninstall`, `ext.remove` (the folder goes; the screens then stop the extension host) |

| Case | Tests |
| --- | --- |
| Refused or tampered | `lsp.rs::an_install_refuses_what_does_not_match_and_what_the_user_does_not_allow`, `enigma-ext/tests/store.rs::an_extension_with_code_asks_first_and_a_no_leaves_nothing`, `store.rs::a_file_that_changed_on_the_way_never_installs`, `e2e/store.e2e.test.ts` "refuses a file that is not the one that Open VSX signed" |
| Path | `lsp.rs::an_install_that_leaves_the_folder_or_misses_its_program_is_refused` |

Gaps: an uninstall or removal while the server or the extension runs. `ext.remove` deletes the
folder but does not stop a running host itself: the screens do (`src/moss/extensions/answers.ts`,
`follow`), so with no screen open the code goes on until the host ends.

## Send data out of the Mac

| | |
| --- | --- |
| Actors | You (Pulse requests, the security check); an assistant (its own connection) |
| Bound to | Pulse: the pair repo and host, with the secrets named for it. OSV: the repo. An assistant: the repo and the provider |
| Enforced | `enigma-net/src/send.rs` (host consent, then each secret, secrets only over https or to this computer), `enigma-dev/src/security` (only `api.osv.dev`), `enigma-assist/src/turns.rs` (the provider consent) |
| Ends | A revoke after a dialog stops the running requests; a project that leaves takes its hosts |

| Case | Tests |
| --- | --- |
| Refused | `enigma-net/src/tests_net.rs::sends_only_to_a_host_that_you_allowed_after_a_dialog`, `claude_session.rs::the_consent_of_the_provider_comes_first`, `enigma-dev/src/security/calls.rs::consent_needs_a_dialog_and_lasts` |
| Consent ends | `tests_net.rs::ends_a_consent_after_a_dialog_and_the_requests_that_run_stop`, `security/calls.rs::ending_the_consent_stops_a_running_package_check`, `own_session.rs::a_change_of_what_it_runs_asks_again_and_ends_its_consents` |
| Target changed | `tests_net.rs::follows_no_redirect_keeps_no_cookie_and_sends_the_headers_in_order` |
| Wrong project | `tests_net.rs::keeps_a_consent_to_its_project`, `test/pulse.test.ts` "counts a consent only for its repo: a host of repo A does not open repo B" |

Gap: the OSV consent across repos.

## Replace the app

| | |
| --- | --- |
| Actors | The update feed (any host: trust rests on the signatures); the maintainer's release scripts |
| Bound to | The publisher keys inside the installed app |
| Enforced | `app/src/update.rs`: both signatures of the feed, then the version, the SHA-256 and size of the zip, one `.app`, the tamper lock of the new app with the installed keys, the bundle id and the version, then two renames with a way back. `app/src/seal`: the tamper lock at each start |
| Ends | Nothing to end: a failure leaves the installed app as it is |

| Case | Tests (`app/tests/update.rs` unless named) |
| --- | --- |
| Refused, nothing changes | `a_changed_update_or_other_keys_do_not_read`, **new** `a_feed_with_one_wrong_signature_does_not_read` (only the ML-DSA-65 signature is wrong), `a_damaged_app_does_not_install`, `an_app_sealed_with_other_keys_does_not_install`, `a_zip_or_a_version_that_is_not_the_named_one_does_not_install`, **new** `another_app_with_a_good_seal_does_not_install` (the bundle id), `app/tests/seal.rs::both_signatures_must_be_from_the_publisher`, `seal.rs::a_list_signed_by_another_key_fails` |

Gaps: a zip that holds two apps, a link or no app; a failed download; the way back when the second
rename fails; a "no" to the install dialog; the start path of the tamper lock (its dialog and exit).
The release scripts need the publisher key file and run only on the maintainer's Mac, never in CI.

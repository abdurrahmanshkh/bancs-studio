# BaNCS Studio feature matrix

The office build opens on D1 Backend. The fixture adapter is available only in the development test harness. Live capability flags and handler paths are subject to authorisation and environment-specific validation.

| Area | Implementation and offline coverage | Live support or open work |
| --- | --- | --- |
| Local session and vault | Loopback-only HTTP, one-time launch authentication, cookie, Origin, Host and CSRF checks, WebSocket upgrade enforcement, one writer, atomic manifests and JSONL journals | Windows vault ACLs are the operator's responsibility. Windows releases the named pipe on process exit. Abandoned lock files are recovered at startup. |
| Connectivity and diagnostics | Four synthetic targets, tool detection, utility and session diagnostics, failure injection | Windows OpenSSH alias reuse with strict host checking, noninteractive SSH and a GNU/Linux read protocol. Site compatibility remains unverified. |
| Explorer and search | Aliases, allowed-root checks, bounded navigation and previews, filename/content search, exact downloads and D1/D2 comparison | Directory cache is process-local. Searches are bounded. Directory byte comparisons cover up to 24 same-size entries of at most 128 KiB each per request. |
| Workspace and VS Code | D1 checkout, browser edit, stable watcher, native open/folder/diff argument tests, protected local paths and byte-exact baselines | Opening VS Code requires the installed CLI. Browser editing is disabled for sources with mixed line endings. |
| Diff and merge | Monaco side-by-side diffs, base/local/remote hashes, clean-merge preview and manual local conflict resolution, regional comparison | A merge updates the local baseline and working copy. The user reviews any subsequent push separately. |
| Push, recovery and rollback | One-time review, immutable candidate and backup, staged fixture replacement, verification, ordered change-set push, rollback reviews and unknown-outcome recovery with failure-injection tests. | An opt-in D1 adapter stages exact bytes in the same directory and verifies hashes, owner, group and permissions. Files with ACLs, extended attributes, special flags, multiple links or additional writers are refused. Remote creation is unavailable. Atomic rename alone cannot prevent intervening writes by peers. |
| History and change sets | Immutable checkpoints, push history, local checkpoint restore, local grouping and archive controls | Local history is an application journal. Fine-grained source retention and tamper-evident enterprise audit remain open. |
| COBOL | Syntax highlighting, source formats, encodings, dependency discovery, source checks, developer tag preview and backend hash binding | Compiler output conventions, profiles and tagging practices need team validation. D1 defaults to compilecob. Compile capability and a resolvable executable are required. |
| Compiler and operations | Compile and push-then-compile reviews, operation events, streamed output, cancellation state, restart phrase, frontend status and startup | Live command handlers require local approval and validation. An exit code of zero alone cannot establish build success. Individual review is available in the workbench. |
| SQL Studio | Statement/selection, reviewed scripts, D2 mutation denial, bounded result parser, favourites, grid, and CSV export | Live stateless read-only SQL requires database-side authorisation and a compatible wrapper. Live mutations and persistent sessions remain blocked. CLP formats that cannot be parsed reliably are shown as raw output. |
| Schema | Bounded DDL index, optional on-disk metadata, cache cleanup, on-demand table parsing and SQL completion from available data | DDL-derived schema inspection. Live DB2 catalog integration and broader dialect coverage remain open. |
| CAT and logs | Review and submit jobs, discover possible output files, finite preview and opt-in tail polling | CAT requires an approved executable and working directory. Output candidates are heuristics on shared targets. Snapshot-based following can miss lines between reads. |
| UI | Six functional views, local bundled Monaco workers, command palette, source/DDL editor and execution console | A comprehensive accessibility audit, drag-resizable sidebars, an optional light theme, and wizard-style setup remain open. |

Remote file creation, live SCP/SFTP write verification, remote library-wide persistent search indexes, and live DB2 catalogue browsing are unavailable in this build. Compiler and CAT actions support individual reviews. A dedicated multi-file compilation selector, CAT job pins, and custom compiler output patterns remain open. The local cache cleanup controls cover rebuildable explorer and schema caches and in-memory query history.

## Office release assessment

The core supported workflow is D1 source inspection, local checkout, browser or native editing, checkpointing, comparison and reconciliation. The server selector defaults to D1 on each launch. A new vault asks once for permission to store source. Older simulation settings migrate to the office profile and retain custom server paths.

D1 publication and rollback are implemented for existing plain files in approved directories. A local save and a reviewed publication are separate actions. Filesystem metadata preservation on the target, DB2 authorisation and the responses of office handlers require separate verification. Disposable GNU/Linux tests cover the live adapter through checkout, reviewed push and reviewed rollback, plus binary replacement, exact restoration, conflict rejection and refusal of an extended-attribute file. SQL mutation tests exercise fixture behaviour only. Layout checks use two desktop viewports. Large-office-workspace throughput, long-running operation reliability and accessibility conformance have not been measured on the office machines.

## Remaining live assumptions

- Confirm the SSH aliases and approved local persistence location with the organisation.
- Check the shell, GNU/Linux utilities and /proc behaviour on the target. Alternative Unix platforms need a verified equivalent read adapter.
- Verify permissions, encoding and executable handler contracts. Start with read-only checks. Use a designated disposable file for any later write validation.
- Confirm database-side read-only access independently of the SQL classifier and validate DB2 output with the organisation's CLP profile.
- Review the recovery and authorisation procedures before enabling operational commands. Use separately authorised operations to validate real outcomes.

The [live validation checklist](LIVE_VALIDATION.md) describes what each target needs before use.

## Verification results

- Production build, TypeScript checks and ESLint passed on Windows with Node.js 22.18.0 and npm 11.8.0.
- The full suite includes 66 tests with the optional GNU/Linux protocol check enabled. It exercises authenticated D1 startup, old vault migration, failed authentication, retry, editing and interrupted vault-owner recovery.
- Edge exercises the production client at 1366×768 and 1920×1080. The checks covered authenticated launch, Monaco, checkout and edited source push, reviewed compilation, DB2 results, DDL inspection, CAT output discovery and D2 comparison.
- The extracted office ZIP passed an Edge checkout and save using the production adapter with a mocked SSH transport, followed by two CLI launches against the same vault after forced termination. The dependency audit reported zero known advisories.
- Local diagnostics found Windows OpenSSH, SCP and VS Code. The verification machine lacked the office SSH configuration. Live compatibility and real operation outcomes remain unverified.

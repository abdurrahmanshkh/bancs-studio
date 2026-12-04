# Live environment validation

The project is exercised with synthetic fixtures and mocked process streams. This checklist is for an authorized developer validating the approved office laptop and designated development environments. Record the profile, alias, date, verified capability and result outside source control. Redact identifiers and sensitive output from any shared notes.

## 1. Start with read-only access

- [ ] Confirm local storage is allowed and select an approved local vault path. Confirm the relevant SSH aliases point only to the authorized development environments.
- [ ] Verify that the ordinary SSH alias connects in an approved terminal with the organization's authentication and host key settings. Keep startup aliases for interactive terminal use.
- [ ] Enable only read-only access and run connection diagnostics. Check effective target, platform, home access, utility presence and authorized handler presence.
- [ ] Browse configured roots and aliases. Verify directories with spaces, case-sensitive names and expected owner, group and protection values. Check that listing and read attempts through a known symlink fail safely.
- [ ] Verify a harmless source preview and byte download. Compare raw SHA-256 hashes using an approved terminal command. Exercise valid LF, CRLF, UTF-8 and any approved legacy encodings with synthetic source examples. Inspect truncation and raw output for larger files.
- [ ] Check D1/D2 translation using corresponding known read-only paths. Verify D2 file, compiler, batch and restart mutations are rejected.
- [ ] Verify local VS Code launches the correct managed working file and that saving creates only a local edit. Check COBOL column alignment, tabs, trailing spaces, final newline and historical developer tag conventions using an approved synthetic file.

## 2. Validate site-specific adapters and wrappers

- [ ] Compare the remote platform with the Linux `/proc` and GNU utility assumptions. A filename, metadata or read capability should be enabled only after its actual protocol works for the office environment.
- [ ] Verify the approved stateless DB2 wrapper connects and executes in the same supported CLP context. Run an approved read-only count, a zero-row query and an intentional syntax error against authorized test objects. Compare parsed output, SQLSTATE, raw output and exit status against the terminal workflow.
- [ ] Verify the actual database role enforces read-only access and restrictions on side-effecting routines. Validate the wrapper rejects CLP commands and transaction controls. Set `dbReadOnlyVerified` only after approval. D2 must use its own verified boundary.
- [ ] If authorized for a disposable source, validate compiler cwd, profile initialization, exit codes, diagnostics and compile artifacts. Confirm a zero return status from the wrapper can be interpreted reliably before relying on it as a build result.
- [ ] If authorized for an approved synthetic CAT job, validate file eligibility, working directory, wrapper exit status, durable job ID and spool/sysout generation. Verify that unrelated files are displayed as candidate outputs and use established job evidence to confirm ownership.
- [ ] Verify frontend health reports against the approved application check and confirm configured log roots. Validate bounded preview behavior with rotation, truncation, file deletion and connection loss using expendable fixtures. Validate application startup only when already authorized for that environment and action.
- [ ] Review the D1 restart wrapper, the shared-service warning, the written reason and confirmation requirements with the team. The automated operation tests exercise the review path with fixtures. Run a live restart only as part of an authorized operational change. Use a separate approved health check after that change.

## 3. Requirements before enabling gated live features

### Live file replacement and rollback

- [ ] Obtain authorization for an isolated disposable file on D1. Confirm binary preservation over OpenSSH stdin and the availability of the GNU/Linux utilities in the Windows setup guide.
- [ ] Validate owner, group and mode preservation on a plain file. Confirm files carrying ACLs, special attributes, project IDs or extra links are refused. Confirm that the account can identify all metadata relevant to the approved directory. Verify staged file placement and same-filesystem atomic rename semantics. Account for hard links and path changes.
- [ ] Agree on shared-writer coordination and test concurrent remote edits, transfer interruption, temporary checksum mismatch, post-replacement read failure and connection loss after replacement. Verify how ambiguous outcomes and temporary files are inspected without retries or accidental overwrites.
- [ ] Revalidate the integration if the SSH profile, filesystem or directory policy changes. Use only disposable files to exercise live writes and rollback.

### Live DB2 mutations and persistent sessions

- [ ] Design and validate a transaction protocol against the installed DB2 release. Establish explicit session ownership, autocommit behavior, transaction isolation, commit, rollback, timeout and cleanup guarantees.
- [ ] Verify recovery ordering after cancellation, connection loss, mutating SQL and commit. Establish operator instructions for determining the outcome of an interrupted transaction before repeating any statement.
- [ ] Review the application gate and database grants separately. Use approved test data and an authorized isolated database context when validating an implementation of these features.

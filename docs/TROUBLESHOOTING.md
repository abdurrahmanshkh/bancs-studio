# Troubleshooting

| Symptom | Check |
| --- | --- |
| `npm` opens a blocked PowerShell script | Use `npm.cmd ci --no-audit --no-fund`, `npm.cmd run build`, and `npm.cmd start` from PowerShell. |
| Startup cannot locate the frontend | Run `npm.cmd run build` from the project directory and check for `dist/client/index.html`. |
| Browser opens without a valid session | Run `npm.cmd start` again after stopping the prior instance. The launch link is single-use. Check the Windows default browser if the browser never opened. |
| Loopback port is occupied | Set `BANCS_PORT` to an approved free port between 1024 and 65535 in the same PowerShell session and launch again. |
| Startup reports an invalid configuration | Review the generated `config.json` structure in the selected vault. Check all four server IDs, absolute POSIX roots, approved SSH alias names and JSON escaping. |
| A saved Settings change does not take effect | Stop and relaunch the app. Settings writes the pending mode and capabilities to the vault configuration. |
| Vault is locked or a working copy cannot be written | Confirm an existing instance has stopped. Start Studio again after the previous process exits. Abandoned locks are recovered automatically. Check the exact vault path, account write permissions and free disk space. Use a shorter approved local vault path if Windows rejects long paths. |
| VS Code does not open | Run `npm.cmd run diagnostics`. Ensure the approved VS Code installation provides `code.cmd`, or set `codePath` to its absolute `Code.exe` path in the vault configuration and relaunch. |

## SSH and file inspection

- **Authentication failure.** Check that `ssh.exe` is available and the configured alias resolves through the current Windows user’s normal SSH configuration. Use an approved terminal session to verify the existing key, agent and account access. BaNCS Studio connects in batch mode.
- **Host-key failure.** Verify the server fingerprint through the approved channel, then follow the organisation’s known-hosts procedure. Investigate changes to an existing fingerprint with the administrator.
- **Legacy algorithm mismatch.** Use the compatibility configuration approved for that host. BaNCS Studio uses the existing alias configuration and requests strict host-key verification.
- **Wrong shell or missing utility.** Run remote diagnostics for the authorised alias. Current live inspection requires a POSIX command shell, compatible GNU `realpath`, `readlink`, `stat`, `find`, `head`, and `dd` options, and Linux `/proc` file descriptor paths. Diagnostics reports whether utilities are installed. The read path also validates framing and supported options when called. A target with incompatible utility options returns a compatibility error.
- **SCP/SFTP mismatch.** Browsing and bounded file reads use the SSH stream. The configured `transfer` value is informational for future live replacement compatibility work. Check the server protocol with the owners during approved disposable-file validation.
- **Permission or path denied.** Check the selected server, its configured allowed roots and the remote account’s permissions. A symlink can appear in a listing with its own type. Traversal through a link is rejected. Use its approved real path if access is authorised.
- **Partial listing or unreadable file.** Refresh the directory. Large listings and files are bounded. Filenames with control bytes or invalid UTF-8 are omitted, and text inspection can reject unsupported encodings. Preserve the original bytes when selecting the correct encoding for a source working copy.

## Source changes and recovery

- **Remote version changed.** Refresh the working copy’s verified status. Compare baseline, working copy and current remote version before preparing a new candidate. Resolve conflict markers and confirm the new review shows the source you intend to use.
- **Temporary upload failed.** A failed pre-replacement checksum or metadata check leaves the original in place. Check the approved directory, ownership, write permissions and metadata support. A stale confirmation requires a new review. Reconcile any unknown outcome in History before retrying.
- **Upload outcome unknown.** Open the operation record and reconcile it against the currently observed server checksum. The candidate checksum indicates the replacement occurred. The original checksum indicates the original is currently present. A different checksum requires investigation with the source owner. Preserve the exact snapshots, journal and any edits made after preparation.
- **Working copy or manifest recovery.** Inspect recovery notices after startup. Preserve the vault while investigating a broken manifest or missing snapshot. A checked-out file can contain edits that are absent from the current baseline or remote file.

## Compiler, DB2, CAT and server operations

- **Compiler cannot run.** Check that the approved executable is configured and its shell profile is appropriate. The handler receives the source name in the compiled file’s directory. The live exit code and output require validation against the actual compiler conventions.
- **DB2 access denied.** Verify the approved wrapper, connection profile and database read-only role. Live SQL accepts one supported read statement per adapter call. The authorised wrapper owns the connection and clean-up.
- **DB2 result appears as raw output.** Check the CLP formatting reported by the handler. Structured parsing depends on recognised column separators and row-count output. The execution view reports output limits and DB2 diagnostics when available.
- **CAT job cannot submit.** Check availability of the approved CAT handler and that the selected job is a regular executable in the configured CAT directory. Use output discovery and operation history after a transport failure. A disconnected local process can leave a remote job running.
- **Frontend status is unavailable.** Configure the separately authorised status handler on the selected frontend and verify its plaintext `RUNNING`, `STOPPED` or `STARTING` response. Status depends on the actual environment convention.
- **Restart outcome is uncertain.** Inspect the operation record and use the approved independent status or log procedure. A connection loss can follow successful dispatch, so verify server state before submitting a further operation.

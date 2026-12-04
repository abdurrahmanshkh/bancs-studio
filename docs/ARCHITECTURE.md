# Architecture

BaNCS Studio is a Windows-local application. Express serves the browser interface, HTTP APIs and WebSocket events on a single IPv4 loopback listener. React and Monaco assets are bundled locally. Node.js runs the workspace, file transfer checks, execution queue and persistence. Native OpenSSH supplies live remote access. VS Code receives only managed local workspace paths.

```mermaid
flowchart TD
    UI[Local browser workbench] -->|Authenticated HTTP and WebSocket| API[Express API]
    API --> POL[Capability and path validation]
    POL --> WS[Workspace and revision service]
    POL --> OPS[Execution manager and DB2 tools]
    POL --> FILE[Explorer, search and comparison]
    WS --> VAULT[Local vault]
    OPS --> VAULT
    WS --> REM[Remote adapter contract]
    OPS --> REM
    FILE --> REM
    TEST[Test harness] --> SIM[In-memory fixtures]
    REM --> SSH[Native OpenSSH]
    CODE[Native VS Code] --> VAULT
```

## Service boundaries

`shared/config.ts` validates configuration and enforces server and capability policy. `server/session.ts` handles browser authorization. `server/paths.ts` resolves aliases, root-bounded navigation and D1/D2 translation using POSIX paths. `server/remote.ts` defines the shared read, search, diagnostics, execution and replacement interfaces. The launcher constructs the OpenSSH adapter. Automated tests can inject a fixture adapter.

The HTTP layer validates request shapes and restricts concurrent remote work. Directory listings may be served from a short-lived cache. A fallback after a remote failure carries its original observation timestamp and stale marker. Live adapters open a fresh SSH process for individual actions. Search traverses a bounded set of directories and reads bounded UTF-8 content without executing search expressions on a remote shell.

## Workspace and data model

The vault is selected with `BANCS_VAULT` and defaults to `bancs-data` under the project. Its lock prevents concurrent app processes from sharing the same vault. Live and simulation artifacts use separate paths. Configuration, manifests and snapshots use atomic local file replacement. Operational journals store append-only JSON lines. Keep the vault on an approved local filesystem outside synchronized folders.

A checkout is identified by the selected server and canonical POSIX path. A hashed directory identifies the local working copy and prevents basenames that collide under Windows from sharing a file. The manifest records the encoding and source profile. The baseline contains verified source bytes and SHA-256 is calculated over the bytes. Text diffs use decoded text. COBOL profile checks and developer tag previews operate on columns. Line endings and final newline are tracked explicitly.

Native VS Code edits the managed workspace. A debounced filesystem watcher updates working-copy status and creates local revision checkpoints. Local comparison uses the baseline and current working bytes. Refreshing against the server adds a third hash to distinguish a current file, local edits, remote edits, convergent edits and conflicts. A conflict can be merged into a local working copy and rebased through a fresh remote check.

## Push and recovery

The push review captures candidate and prior remote bytes, hashes, source validation, metadata and a unified diff. Its token expires, binds the operation to configuration and file state, and is consumed on confirmation. Confirmation rechecks the live remote content and local working hash before dispatch. A verified result advances the baseline and preserves the previous and replacement bytes as history. Rollback uses the same review flow with a prior verified snapshot as the candidate.

The simulation adapter exercises replacement and interruption handling. The D1 live adapter accepts only approved plain files. It checks ACLs, attributes, inode flags, single-link status, owner and permissions, stages over SSH stdin, verifies the SHA-256 and renames within the pinned parent directory. An in-flight or unverified replacement becomes an uncertain operation on startup. Reconciliation reads the remote version and compares it against the stored prior and candidate hashes. A divergent version requires manual inspection.

## DB2 and schema

The SQL lexer handles quoted identifiers, quoted literals, comments and statement boundaries. Reads with detectable side-effect syntax are rejected. Read-only capability and database-enforced read-only identity are required for live execution. Each statement is passed through standard input to one approved wrapper invocation. The wrapper must establish and clean up the DB2 connection in the same compatible context. Reviewed scripts run sequentially with separate invocations. Live mutation and persistent sessions are gated.

The CLP parser uses fixed-width separators and verifies row count before returning structured rows. It preserves large numbers as strings and retains bounded raw output for inspection. Operational journaling records execution metadata without SQL statements, result rows or command output. The schema index downloads directory metadata first. Individual UTF-8 DDL files are parsed on demand from an approved schema directory. Cached DDL is checked against current file metadata before reuse.

## Execution manager and events

Compile, DB2, CAT, service status, frontend start and D1 restart use a bounded queue with one active operation per server. Sensitive actions use a short-lived review. Compilation verifies the reviewed remote hash and uses the source directory. CAT verifies the job revision and inventories possible spool and sysout outputs before and after submission. Restart requires fresh target diagnostics, a written reason and the typed `ks` confirmation.

The manager records queued, preparing, running and terminal states in a journal. It emits status and bounded stdout/stderr updates over WebSocket. The operation list is a summary. Fetch operation detail over HTTP to recover current output after reconnecting. A disconnection after mutation dispatch can produce an unknown outcome. Startup converts interrupted mutation records into recovery-required records and leaves them for investigation.

Application shutdown cancels queued operations, stops local waiting for active operations and waits for their terminal journal writes. Active mutation states may still require remote investigation. The log inspector follows by requesting bounded read-only snapshots while its view is open. A smaller or rewritten snapshot can indicate rotation. The inspector pauses polling on error and resumes after a fresh request.

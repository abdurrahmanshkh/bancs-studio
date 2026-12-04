# Security

BaNCS Studio is intended for authorized developers using a trusted personal Windows session and approved development servers. It assumes the workstation, Windows account, local filesystem, Node runtime, browser, SSH configuration and approved remote handlers are under organizational control. The application adds a capability and review layer alongside operating-system, SSH and database authorization.

## Local browser access

- The HTTP server binds `127.0.0.1` and requires the configured loopback host and port in the `Host` header. Requests with an `Origin` header must match the loopback origin.
- Startup opens the default browser with a random one-use secret in a URL fragment. Authenticated bootstrap exchanges it for an `HttpOnly`, `SameSite=Strict` session cookie and a CSRF token. The bootstrap window lasts two minutes. Sessions are in memory and expire after twelve hours.
- State-changing API requests require a valid session, matching origin and CSRF header. WebSocket upgrades require the exact route, host, origin and session. The browser can retrieve current state through the HTTP API after a reconnect.
- A local-content CSP, frame restrictions, MIME sniffing protection and a no-referrer policy limit browser exposure. Source and log text is displayed as data. Terminal escape sequences and control characters are sanitized in operation and log views.
- Use the production build for approved work. The local development server serves source assets for development and testing.

## Capabilities and review

The initial configuration selects the D1 development profile and requests local storage approval before connecting. Live access requires local storage approval and explicit capability grants. D2 backend is limited to inspection capabilities and DB2 under a verified read-only identity. D1 and D2 frontend profiles allow only inspection and authorized frontend actions. Production server access must be excluded from the SSH aliases and approved roots used by the application.

Each push or operational mutation is reviewed against its target, active policy and relevant file revision. Tokens expire and are consumed. Running operations are tracked and duplicates are rejected. Saving a local file does not dispatch work remotely. The emergency disable control revokes effective live capabilities, and full profile changes apply after restart. An already dispatched command must still be investigated through the relevant server workflow.

## Subprocess and path safety

OpenSSH is launched with argv and the Windows shell disabled. Host key checking is strict. Batch mode, disabled TTY allocation and disabled forwarding narrow the automation channel. Remote directory operations use fixed shell scripts with quoted data arguments. Execution uses configured absolute executable handlers and action-specific arguments. The predefined compilecob and ks names must resolve to executable files at absolute paths in the configured server environment. SQL goes through stdin to the approved DB2 wrapper. Source, query and log text is never evaluated as a user-provided shell command.

The backend applies POSIX root checks and checks remote canonical paths. The live adapter requires compatible Linux file descriptor paths and GNU utilities for verified directory listing and bounded file reads. Symlink traversal, incomplete protocol records and changes detected during a live read fail closed. Windows workspace paths are allocated with collision-safe names. The working copy layer validates local path ancestry and rejects unexpected links.

## Data and credentials

OpenSSH reads the existing user configuration and manages authentication. BaNCS Studio does not store SSH passwords or read private key contents. Keep credentials out of `config.json`, SQL drafts, handler command values and operational reasons. Configure executable paths and use the existing approved remote authentication context.

Managed source, baseline bytes, revisions, local state and journals remain in the vault. The application has no external telemetry, cloud storage, CDN assets or runtime package downloads. SQL result rows, runtime log content and operation output are retained only in bounded application memory. Saved SQL and source snapshots may contain sensitive material. Use approved workstation access controls and delete artifacts through approved local retention procedures. The app does not provide vault encryption or centrally enforced retention.

## Shared server limits

Local journals can be edited or deleted by processes with vault access. Treat them as operational records. The application can coordinate operations within one process. Separate app instances, shell sessions, other developers and programs that use the same remote identity can still change files or services. A final hash check narrows the race window. Guaranteeing that a shared server accepts only a reviewed revision requires a server-side coordination mechanism respected by other writers.

Trusted D1 publishing roots and explicit capabilities gate file replacement. Only owner-writable plain files on a validated filesystem qualify. Live SQL mutation is blocked. Database permissions must independently constrain readable objects and side effects. Validate routines, external objects and the wrapper's process handling before enabling live read-only DB2. Persistent DB2 sessions require separate transaction validation. If a command disconnects after dispatch, confirm the remote outcome before repeating it. Local cancellation stops waiting and may leave the remote process running.

Install approved packages from the lockfile. Normal startup uses the installed build and local dependencies. Follow the organization's review and update process for Node.js, OpenSSH, bundled client libraries and npm dependencies.

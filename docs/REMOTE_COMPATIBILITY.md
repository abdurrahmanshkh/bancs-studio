# Remote compatibility

## SSH transport

BaNCS Studio uses the native Windows OpenSSH client with the aliases in the user's SSH configuration. D1 backend, D2 backend, D1 frontend and D2 frontend default to `d1be`, `d2be`, `d1fe` and `d2fe`. Startup shortcuts with preconfigured remote commands or interactive TTY behavior are unsuitable for automation. Configure ordinary aliases for the application. Establish first-time host trust through the approved OpenSSH process before running application diagnostics.

The application runs a noninteractive `sh` process for built-in remote operations. `profile: "none"` runs an operation handler directly. `profile: "login"` runs the handler through a login `sh`. Use an approved executable wrapper when the environment relies on an alias, shell function, environment file, different shell, or additional static parameters. Inspect both modes using a benign read-only operation before enabling execution capabilities.

## Filesystem requirements

The live adapter expects Linux `/proc/<pid>/fd` support and compatible GNU `realpath`, `readlink`, `find`, `stat`, `head` and `dd` behavior. It uses NUL-separated records for names and metadata and bounded byte reads for file content. The diagnostics panel reports available executables. An actual operation verifies framing and utility options. AIX, Solaris and other environments without compatible utility flags or file descriptor semantics require a separately validated adapter. Remote paths and names passed through the browser must be representable as UTF-8.

In this release, bounded file inspection and download use OpenSSH command streams. The configuration records a `transfer` preference. SFTP and legacy SCP compatibility still need manual validation before a live replacement adapter can use either protocol. The push simulation verifies temporary-transfer failure scenarios without contacting a remote server.

## Approved handlers

The `commands` map in a local server profile accepts an absolute executable path for each action. Values are executable paths on the remote server. Keep arguments and environment initialization inside an approved wrapper where needed.

| Key | Application input | Expected behavior |
| --- | --- | --- |
| `compile` | One validated source basename in the source directory | Compile the exact remote source file and report output and exit status. Validate site-specific exit and diagnostic conventions. |
| `db2` | One reviewed SQL statement via stdin | Establish an approved read-only connection, verify it, execute one SQL statement in the same context, clean up and preserve its original CLP exit code. |
| `batch` | One extensionless executable CAT job basename in the verified CAT directory | Submit the approved job. Return the exit status and any durable submission identifier. |
| `restart` | No arguments | Run only the approved shared D1 backend restart procedure. |
| `frontendStart` | No arguments | Initialize the approved environment and start the fixed configured service. |
| `status` | No arguments | Perform an approved health check and emit exactly `RUNNING`, `STOPPED`, or `STARTING` on stdout if known. |

Use a `frontendStart` handler that changes to the validated application directory and passes the approved service name to its startup procedure. Keep the health check separate from start and restart. A return from a custom compilation, batch or service handler indicates that the handler has returned. Validate the compiler result convention, job completion and service health separately.

## DB2 protocol

The DB2 wrapper must accept a single SQL statement as data. It must reject CLP commands and avoid shell interpolation. It should write CLP output on stdout and connection diagnostics on stderr. Check that the wrapper distinguishes connection failures from statement warnings and no-data results. The workbench uses CLP return codes `0`, `1`, `2`, `4` and `8` for success, no rows, warning, statement error and CLP system error. Confirm this contract against the installed version and approved wrapper. [IBM Db2 Command Reference](https://public.dhe.ibm.com/ps/products/db2/info/vr105/pdf/en_US/DB2CommandRef-db2n0e1050.pdf)

The application uses `dbReadOnlyVerified` as an explicit configuration gate. Set it only after verifying that the remote database role and wrapper prevent writes and side-effecting routine use. CLP fixed-width parsing expects an English row-count footer. Localized output, custom wrapper formatting and values containing ambiguous spacing can require raw inspection.

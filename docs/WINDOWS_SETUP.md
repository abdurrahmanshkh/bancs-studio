# Windows setup

Use Windows PowerShell as your normal user. BaNCS Studio uses Node.js, npm, the default browser, and Windows OpenSSH. VS Code is optional for browser editing. The supported Node.js ranges are 20.19 or later on Node 20, and 22.12 or later. Use the Node and npm versions approved for the office laptop.

## Office quick start

Extract BaNCS-Studio-Windows.zip on the office laptop and double-click Start BaNCS Studio.cmd. Studio selects D1 Backend and uses your existing d1be alias. On first launch choose **Allow office access** after checking the vault location. Choose a source file and Edit working copy. To retain an existing workspace when upgrading, extract into the existing application folder with Studio closed, or set BANCS_VAULT to the existing vault.

## Install and start from source

From the project directory, install the locked dependencies once from the approved npm registry and build the application.

```powershell
npm.cmd ci --no-audit --no-fund
npm.cmd run build
npm.cmd start
```

You can also use `.\scripts\setup.ps1` for installation and build, then `.\scripts\start.ps1` to launch. The direct npm commands work when local policy blocks PowerShell scripts. `npm.cmd start` opens the browser using a temporary, single-use local session link. Stop the application with **Ctrl+C** in its PowerShell window. During normal startup the application uses the existing build and installed packages.

Run `npm.cmd run diagnostics` to check executables, the build and the configured vault without contacting a remote host. For development, `npm.cmd run dev` watches the client build and server source. Refresh the browser to load client changes.

## Choose a port and vault

The server binds to `127.0.0.1` on port `4173`. The default vault is `bancs-data` under the project directory. Set these variables in the PowerShell session before launch to use a different approved location and available port.

```powershell
$env:BANCS_PORT = '4180'
$env:BANCS_VAULT = 'C:\ApprovedPath\BaNCS Studio'
npm.cmd start
```

Use a protected local folder that your account can write to. The vault can contain durable source working copies, revision snapshots and operation records. Keep it in a location authorised for that material. The office build opens only the live workspace. The `.env.example` file lists the variables for reference. PowerShell environment variables set before startup control the running process.

## Advanced live configuration

1. Open **Settings and diagnostics** to review the vault path, SSH client and native editor detection.
2. Stop the application. Open `config.json` in the vault using a local editor. The first launch creates this file with the four server profiles and directory shortcuts. Retain the complete generated profile structure.
3. Set each `servers` entry’s `alias` to its approved alias in `%USERPROFILE%\.ssh\config`. Configure the POSIX `root`, `home`, `allowedRoots`, `aliases` and `logRoots`. Keep a narrowly scoped root and use `d1fe` and `d2fe` aliases for frontend operations. Existing `*-start` aliases are interactive and unsuitable for automation.
4. Set the server’s `timeoutMs`, `maxBytes`, and `profile` as needed. `none` invokes the approved executable directly. `login` initialises `sh -l` before the app validates and enters the handler’s working directory. Confirm the login profile keeps banner output separate from the handler protocol. `transfer` records the desired SCP protocol for compatibility planning. File inspection uses bounded SSH streams.
5. D1 defaults to the documented compilecob and ks commands. These capabilities are off until enabled. Diagnostics checks that each name resolves to an absolute executable in the configured shell profile. For shell aliases, functions or alternative commands, put an approved wrapper executable path in the corresponding `commands` entry. Supported keys are `compile`, `db2`, `batch`, `restart`, `frontendStart`, and `status`. The compile and batch handlers receive a single filename in the validated working directory. The DB2 handler reads a single reviewed SQL statement on stdin. A configured handler must own any environment setup, DB2 connection and clean-up needed for its operation. Enable `dbReadOnlyVerified` only once the database role and handler have been validated as read-only. The status handler must emit `RUNNING`, `STOPPED` or `STARTING` according to the agreed environment convention.
6. To configure native VS Code explicitly, set top-level `codePath` to the absolute path to the installed `Code.exe`. Escape Windows backslashes in JSON, for example `"C:\\Users\\you\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"`.
7. For custom permissions, open Settings and expand Advanced startup settings. Save and restart to apply changes. Run read-only connection diagnostics for one approved alias before browsing source or logs.
8. Use live development or operations mode only after validating the relevant handlers and obtaining authorisation for each capability. Publishing requires an approved directory as described below. Remote creation, live SQL mutation and persistent DB2 sessions are unavailable. The backend enforces D2 read-only restrictions in every mode.

For SSH authentication, BaNCS Studio reuses the OpenSSH configuration and known-hosts database of the current Windows user. Address new host keys through your authorised OpenSSH workflow before connecting through the application.

## Enable D1 publishing after site validation

For the standard D1 source directory, open **Settings**, select **Enable D1 source publishing**, confirm the validated filesystem and restart Studio. This enables reviewed push and rollback for /fns/d1/r/src. For a custom approved directory or a disposable pilot, in the vault configuration set `servers.d1be.plainFileWriteRoots` to an array containing that directory's absolute path. Restart Studio, enable `remote.push` in advanced settings, and save for next launch. Enable `remote.rollback` only if authorised. An empty or absent list disables publishing. Existing checkout and local editing work without this configuration.

The supported target is a GNU/Linux filesystem with same-directory atomic rename, reliable sync, and standard Unix owner/group/mode permissions. Confirm with the administrator that files have no security metadata hidden from the SSH account, site-specific file attributes or server-side inheritance rules that replacement would lose. Diagnostics lists the remote utilities, including getfacl, getfattr and lsattr. The adapter rejects special permissions, group- or world-writable files, extra links, ACLs, xattrs, special inode flags and nonzero project IDs. Source must be writable and owned by the SSH account. Studio streams binary bytes through SSH stdin into a private temporary file. Interrupted transfers may leave a .bancs-studio temporary file. Inspect the operation history before cleanup.

Coordinate publishing with other developers. The final hash and metadata checks precede an atomic rename. Another editor can still write between those two steps. Use the live validation checklist on the office filesystem before approving normal source directories.

## Restart after closing the terminal

Launch Studio again using the same command or Start BaNCS Studio.cmd. Windows releases the vault guard when the process exits. Studio recovers an abandoned lock file automatically. If another instance is still running, use its browser window or close that instance before starting again.

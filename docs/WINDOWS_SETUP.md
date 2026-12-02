# Windows setup

Use Windows PowerShell as your normal user. BaNCS Studio uses Node.js, npm, the default browser, and Windows OpenSSH. VS Code is optional for simulation and required only to open a working copy in the native editor. The supported Node.js ranges are 20.19 or later on Node 20, and 22.12 or later. Use the Node and npm versions approved for the office laptop.

## Install and start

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

Use a protected local folder that your account can write to. The vault can contain durable source working copies, revision snapshots and operation records. Keep it in a location authorised for that material. Simulation and live files use separate vault subfolders. The `.env.example` file lists the variables for reference. PowerShell environment variables set before startup control the running process.

## Configure approved live access

1. Start in simulation. Explore the fixture files, then open **Settings and diagnostics** to review the vault path, SSH client and native editor detection.
2. Stop the application. Open `config.json` in the vault using a local editor. The first launch creates this file with the four server profiles and directory shortcuts. Retain the complete generated profile structure.
3. Set each `servers` entry’s `alias` to its approved alias in `%USERPROFILE%\.ssh\config`. Configure the POSIX `root`, `home`, `allowedRoots`, `aliases` and `logRoots`. Keep a narrowly scoped root and use `d1fe` and `d2fe` aliases for frontend operations. Existing `*-start` aliases are interactive and unsuitable for automation.
4. Set the server’s `timeoutMs`, `maxBytes`, and `profile` as needed. `none` invokes the approved executable directly. `login` initialises `sh -l` before the app validates and enters the handler’s working directory. Confirm the login profile keeps banner output separate from the handler protocol. `transfer` records the desired SCP protocol for compatibility planning. File inspection uses bounded SSH streams.
5. For a separately authorised live handler, put its existing absolute executable path in the corresponding `commands` entry. Supported keys are `compile`, `db2`, `batch`, `restart`, `frontendStart`, and `status`. The compile and batch handlers receive a single filename in the validated working directory. The DB2 handler reads a single reviewed SQL statement on stdin. A configured handler must own any environment setup, DB2 connection and clean-up needed for its operation. Enable `dbReadOnlyVerified` only once the database role and handler have been validated as read-only. The status handler must emit `RUNNING`, `STOPPED` or `STARTING` according to the agreed environment convention.
6. To configure native VS Code explicitly, set top-level `codePath` to the absolute path to the installed `Code.exe`. Escape Windows backslashes in JSON, for example `"C:\\Users\\you\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"`.
7. Relaunch, open Settings, acknowledge approved storage and usage, select live read-only mode, and enable the read capabilities you need. Save and relaunch to apply. Run read-only connection diagnostics for one approved alias before browsing source or logs.
8. Use live development or operations mode only after validating the relevant handlers and obtaining authorisation for each capability. File replacement and rollback, remote file creation, live SQL mutation and persistent DB2 sessions are gated. The backend enforces D2 read-only restrictions in every mode.

For SSH authentication, BaNCS Studio reuses the OpenSSH configuration and known-hosts database of the current Windows user. Address new host keys through your authorised OpenSSH workflow before connecting through the application.

## Recover an abandoned vault lock

A running instance holds `instance.lock` in its vault. Stop the instance normally to release the lock. If a crash left a lock behind, find the recorded PID in the file and check it in Task Manager or PowerShell. Check the process identity and start time because Windows can reuse a PID.

```powershell
$studioVault = 'C:\ApprovedPath\BaNCS Studio'
$studioLock = Join-Path $studioVault 'instance.lock'
$studioLockInfo = Get-Content -LiteralPath $studioLock -Raw | ConvertFrom-Json
Get-Process -Id $studioLockInfo.pid -ErrorAction SilentlyContinue | Select-Object Id, ProcessName, StartTime
```

Once you confirm the recorded instance has exited, remove only `instance.lock` at that exact vault path. Preserve manifests and operation records for startup recovery.

```powershell
Remove-Item -LiteralPath $studioLock
```

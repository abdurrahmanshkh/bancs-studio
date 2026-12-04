# BaNCS Studio

BaNCS Studio is a Windows-first, local developer workbench for BaNCS source, DB2, CAT jobs, and operational output. It runs in your browser on 127.0.0.1, uses a managed filesystem workspace for native VS Code, and opens on the office D1 Backend.

## Start on Windows

For the office laptop, extract **BaNCS-Studio-Windows.zip** and double-click **Start BaNCS Studio.cmd**. On first launch choose **Allow office access** for the displayed vault, then open a source file and choose **Edit working copy**. Studio connects using your existing Windows SSH alias `d1be` and opens `/fns/d1/r/src`. **Save local** saves the checked-out copy on the laptop. Publishing is opt-in for approved D1 plain-source directories. The Windows guide covers the one-time site setup.

To prepare a new ZIP on the development laptop, run `npm.cmd run package:office` after installing dependencies. Transfer the ZIP from `dist` through your approved office channel. It includes the built application and its runtime packages. The office laptop needs Node.js and its configured OpenSSH client.

Install dependencies through your approved npm registry on a machine with compatible Node.js. Testing used Node.js 22.18.0, npm 11.8.0, and the installed Microsoft Edge.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

Keep the terminal running. Use the browser tab opened by the launcher to sign in. For direct PowerShell entry points, use `scripts/setup.ps1`, `scripts/start.ps1`, and `scripts/diagnostics.ps1` where scripts are permitted. `npm.cmd run dev` starts the local development server.

The default local URL is `http://127.0.0.1:4173` and the default vault is `bancs-data` in the project directory. Set `BANCS_PORT` or `BANCS_VAULT` in PowerShell before launch to change them. Authorised live access uses Windows OpenSSH and the existing SSH configuration. Native editor actions require the VS Code CLI.

## Workbench

- Browse, search and compare D1 and D2 source. Checkout on D1, edit in Monaco or VS Code, and review byte-aware diffs.
- Reconcile a moved remote baseline, manage local checkpoints and change sets, and review working-copy changes.
- Run approved read-only DB2 queries with a configured handler, browse cached DDL, inspect query results, and export results by explicit action.
- Review compilation, CAT jobs, application startup and backend restart. Inspect output candidates and bounded log previews.
- Set operating mode, directory shortcuts and individual capabilities in Settings. Live capabilities take effect after restart. Live targets and executable handlers are configured in the trusted vault configuration. [Configuration example](config.example.json)

## Verification

```powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd test
npm.cmd run test:browser
npm.cmd run package:office
npm.cmd run test:office
npm.cmd run diagnostics
```

The browser check uses the installed Edge or a Chromium executable given by `BANCS_TEST_BROWSER`. It creates and removes a temporary simulation vault. It does not install a browser or use SSH.

## Deployment boundaries

Verified D1 replacement and rollback require site-approved directories and compatible GNU/Linux tools. Remote creation, writable DB2 and persistent DB2 are unavailable. The live read adapter targets compatible GNU/Linux servers. D2 backend writes are blocked by the backend policy. Read-only live SQL requires a database-enforced read-only role and an approved stateless wrapper. The test environment lacked a BaNCS SSH configuration. No corporate infrastructure was contacted.

See the [user guide](docs/USER_GUIDE.md), [Windows setup](docs/WINDOWS_SETUP.md), [security model](docs/SECURITY.md), [architecture](docs/ARCHITECTURE.md), [live validation checklist](docs/LIVE_VALIDATION.md), and [feature matrix](docs/FEATURE_MATRIX.md).

$ErrorActionPreference = 'Stop'
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'Node.js is required.' }
    if (-not (Test-Path -LiteralPath 'dist/client/index.html')) { throw 'Run npm.cmd run build from the project directory first.' }
    & node.exe dist/server/index.js --open
    if ($LASTEXITCODE -ne 0) { throw 'BaNCS Studio did not start. Review the message above.' }
} finally { Pop-Location }

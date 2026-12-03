@echo off
setlocal
cd /d "%~dp0"
node dist\server\index.js --open
if errorlevel 1 pause

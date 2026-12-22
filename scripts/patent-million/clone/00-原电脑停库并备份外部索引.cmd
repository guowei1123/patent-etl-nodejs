@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0clone.ps1" -Action Prepare
set "status=%errorlevel%"
pause
exit /b %status%

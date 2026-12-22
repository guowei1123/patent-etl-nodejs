@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" -Action export
set "status=%errorlevel%"
pause
exit /b %status%

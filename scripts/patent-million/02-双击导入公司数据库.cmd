@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" -Action import
set "status=%errorlevel%"
pause
exit /b %status%

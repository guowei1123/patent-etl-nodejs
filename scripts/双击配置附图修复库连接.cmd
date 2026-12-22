@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0offline-image-repair-db.ps1" -Action Configure
set "launcher_exit_code=%errorlevel%"
pause
exit /b %launcher_exit_code%

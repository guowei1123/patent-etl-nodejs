@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0d-import-workbench.ps1" -Action Database
set "launcher_exit_code=%errorlevel%"
pause
exit /b %launcher_exit_code%

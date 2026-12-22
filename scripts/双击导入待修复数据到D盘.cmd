@echo off
setlocal
if /i "%~1"=="--check" goto check
if not exist "%~dp0..\outputs\offline-image-repair-export\manifest.json" (
  echo Export is incomplete. Run the export launcher first.
  echo Missing file: "%~dp0..\outputs\offline-image-repair-export\manifest.json"
  echo Wait until the export finishes, then run this launcher again.
  set "launcher_exit_code=1"
  goto done
)
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0offline-image-repair-db.ps1" -Action Import
set "launcher_exit_code=%errorlevel%"
:done
echo.
pause
exit /b %launcher_exit_code%

:check
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0offline-image-repair-db.ps1" -Action Check
exit /b %errorlevel%

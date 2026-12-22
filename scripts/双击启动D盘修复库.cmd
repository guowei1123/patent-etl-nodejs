@echo off
setlocal
if /i "%~1"=="--check" goto check
if not exist "%~dp0..\outputs\offline-image-repair-export\pgdata\PG_VERSION" (
  echo The offline PostgreSQL cluster has not been initialized. Run the import launcher first.
  set "launcher_exit_code=1"
  goto done
)
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0offline-image-repair-db.ps1" -Action Start
set "launcher_exit_code=%errorlevel%"
:done
echo.
pause
exit /b %launcher_exit_code%

:check
if not exist "%~dp0offline-image-repair-db.ps1" exit /b 1
if not exist "D:\PostgreSQL\bin\pg_ctl.exe" exit /b 1
exit /b 0

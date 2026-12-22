@echo off
setlocal
set "launcher_exit_code=1"
pushd "%~dp0.." || goto done
where /q node.exe
if errorlevel 1 (
  echo Node.js is missing from PATH.
  goto leave
)
if not exist ".env" (
  echo Project .env is missing.
  goto leave
)
if /i "%~1"=="--check" (
  node --check "scripts\export-offline-image-repair.mjs"
) else (
  node --env-file=.env "scripts\export-offline-image-repair.mjs"
)
set "launcher_exit_code=%errorlevel%"
:leave
popd
:done
if /i "%~1"=="--check" exit /b %launcher_exit_code%
echo.
pause
exit /b %launcher_exit_code%

@echo off
setlocal DisableDelayedExpansion
set "export_exit_code=1"
if not exist "%~dp0export-postgresql.mjs" goto missing
where /q node.exe
if not errorlevel 1 goto export
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where /q node.exe
if not errorlevel 1 goto export
echo Node.js was not found. Install the project environment first.
goto done
:missing
echo Missing export-postgresql.mjs. Extract the entire archive first.
goto done
:export
node "%~dp0export-postgresql.mjs"
set "export_exit_code=%errorlevel%"
:done
echo.
echo Press any key to close this window.
pause >nul
exit /b %export_exit_code%

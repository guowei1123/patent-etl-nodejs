@echo off
setlocal
title 02 - PostgreSQL binary transfer v3 - progress every 10s
if not exist "%~dp0stage.mjs" (
  echo Missing stage.mjs. Extract all update files together.
  pause
  exit /b 1
)
if not exist "%~dp0progress.mjs" (
  echo Missing progress.mjs. Extract all update files together.
  pause
  exit /b 1
)
echo Checking local PostgreSQL clone. Keep this window open.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0clone.ps1" -Action Merge
set "status=%errorlevel%"
pause
exit /b %status%

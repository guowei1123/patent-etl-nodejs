@echo off
setlocal
echo pause>"%~dp0merge-pause.request"
if errorlevel 1 (
  echo Cannot write pause request.
) else (
  echo Pause requested for 02 v3. Wait for the current batch to commit and the clone to stop.
)
pause

@echo off
setlocal DisableDelayedExpansion
if "%~1"=="--installer-console" goto run_installer
if exist "%~dp0setup-and-clone.ps1" goto open_console
echo Missing setup-and-clone.ps1 in this folder.
echo Extract the entire archive before running this installer.
pause
exit /b 1

:open_console
set "PATENT_INSTALL_BAT=%~f0"
powershell.exe -NoLogo -NoProfile -Command "try { $arguments = '/d /v:off /k ' + [char]34 + [char]34 + $env:PATENT_INSTALL_BAT + [char]34 + ' --installer-console' + [char]34; $options = @{ FilePath = $env:ComSpec; ArgumentList = $arguments; ErrorAction = 'Stop' }; if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $options.Verb = 'RunAs' }; Start-Process @options | Out-Null } catch { Write-Host $_.Exception.Message; exit 1 }"
if not errorlevel 1 exit /b 0
echo Failed to open the installer window. Check the error above.
echo If an administrator prompt appeared, choose Yes to continue.
pause
exit /b 1

:run_installer
title Patent ETL Installer
if exist "%~dp0setup-and-clone.ps1" goto install
echo Missing setup-and-clone.ps1 in this folder.
echo Extract the entire archive before running this installer.
exit /b 1

:install
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-and-clone.ps1" -Destination "%~dp0patent-etl-nodejs" -ChooseProject
set "installer_exit_code=%errorlevel%"
echo.
if "%installer_exit_code%"=="0" goto finished
echo Installation failed. Exit code: %installer_exit_code%
echo Send the error shown above to the project maintainer.
:finished
echo This window stays open. Close it after reviewing the messages.
exit /b %installer_exit_code%

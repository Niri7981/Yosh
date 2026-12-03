@echo off
setlocal DisableDelayedExpansion
set "cpu=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "cpu=%PROCESSOR_ARCHITEW6432%"
if /i "%cpu%"=="AMD64" goto x64
if /i "%cpu%"=="ARM64" goto arm64
echo Yosh requires x64 or ARM64 Windows.
exit /b 1
:x64
set "runtime=%~dp0runtime\x64\node.exe"
goto install
:arm64
set "runtime=%~dp0runtime\arm64\node.exe"
:install
if not exist "%runtime%" (
  echo Extract the entire Yosh ZIP before running the installer.
  exit /b 1
)
"%runtime%" "%~dp0install-windows.mjs"
set "installResult=%ERRORLEVEL%"
if not "%installResult%"=="0" pause
exit /b %installResult%

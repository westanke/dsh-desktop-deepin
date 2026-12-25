@echo off
chcp 65001 >nul
setlocal
REM dsh-deepin-shell Windows launcher: bootstrap runtime if missing, then start Electron.
set "SHELL_DIR=%~dp0"
cd /d "%SHELL_DIR%"
REM Startup-folder launch chain may pass a PATH containing only the private node dir,
REM with no System32 (issue IL5VIJ). Restore system dirs so powershell.exe works.
if defined SystemRoot (
  set "PATH=%SystemRoot%\System32;%SystemRoot%\System32\WindowsPowerShell\v1.0;%SystemRoot%;%PATH%"
)

REM Find private Node under %LOCALAPPDATA%\dsh-deepin-shell\runtime (recursive).
REM Node zip unpacks to node-vX\node.exe, so search from runtime root.
REM Windows dir /s with a WILDCARD in a middle dir (node-v*\node.exe) is unreliable:
REM it fails to match even when node is installed. Recurse from runtime root for
REM node.exe, then findstr "node-v" keeps the runtime copy (not npm-global ones).
set "NODE_BIN="
for /f "delims=" %%P in ('dir /s /b "%LOCALAPPDATA%\dsh-deepin-shell\runtime\node.exe" 2^>nul ^| findstr /i "node-v"') do (
  if not defined NODE_BIN set "NODE_BIN=%%P"
)

REM Reuse system node only if it is new enough (launch.js is ESM + uses structuredClone, Node>=17; we require >=22 major).
if not defined NODE_BIN (
  for /f "delims=" %%V in ('where node 2^>nul') do (
    if not defined NODE_BIN (
      REM %%V --version prints like v24.24.0; extract the major number after v.
      for /f "tokens=1 delims=v." %%M in ('"%%V" --version 2^>nul') do (
        if %%M GEQ 22 set "NODE_BIN=%%V"
      )
    )
  )
)

REM No node yet: run bootstrap.ps1 to install Node/Electron/dsh kernel.
if not defined NODE_BIN (
  echo [dsh] First launch: installing runtime, please wait...
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SHELL_DIR%tools\bootstrap.ps1" install
  for /f "delims=" %%P in ('dir /s /b "%LOCALAPPDATA%\dsh-deepin-shell\runtime\node.exe" 2^>nul ^| findstr /i "node-v"') do (
    if not defined NODE_BIN set "NODE_BIN=%%P"
  )
)

if not defined NODE_BIN (
  echo [dsh] Runtime installed but node.exe not found by launcher.
  echo [dsh] Please check: %LOCALAPPDATA%\dsh-deepin-shell\runtime\node-v*\node.exe
  echo [dsh] Or send bootstrap.log to support. Install Node 22+ as fallback.
  pause
  exit /b 3
)

REM Start launch.js with the private node.
"%NODE_BIN%" "%SHELL_DIR%tools\launch.js"
set "RC=%ERRORLEVEL%"
if errorlevel 1 (
  if /i not "%~1"=="--silent" (
    echo.
    echo [dsh] Startup failed. See dsh.log in the install directory for details.
    pause
  )
)
exit /b %RC%

@echo off
chcp 65001 >nul
setlocal
REM dsh-deepin-shell Windows 启动器。快捷方式指向本文件。
REM 逻辑全部交给 tools\launch.js（Node 启动器）；若连 node 都没有，
REM 先用 bootstrap.ps1（纯 PowerShell）自举下载 Node/Electron/dsh 运行时。

set "SHELL_DIR=%~dp0"
cd /d "%SHELL_DIR%"

REM 1) 找 node：PATH 里的，或自举下载的私有 runtime 里的
set "NODE_BIN="
for %%P in ("%LOCALAPPDATA%\dsh-deepin-shell\runtime\node-v*"\node.exe) do (
  if exist "%%~fP" set "NODE_BIN=%%~fP"
)
if not defined NODE_BIN (
  where node >nul 2>&1 && set "NODE_BIN=node"
)

REM 2) 没有 node → 先跑纯 PowerShell 自举（下载 Node/Electron/dsh）
if not defined NODE_BIN (
  echo [dsh] 首次启动，正在自举下载运行时（国内源，仅首次）...
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SHELL_DIR%tools\bootstrap.ps1" install
  for %%P in ("%LOCALAPPDATA%\dsh-deepin-shell\runtime\node-v*"\node.exe) do (
    if exist "%%~fP" set "NODE_BIN=%%~fP"
  )
)

if not defined NODE_BIN (
  echo [dsh] 无法找到或下载 Node，请检查网络后重试。
  pause
  exit /b 3
)

REM 3) 用 node 跑启动器（它会补齐 Electron/内核/插件并拉起 GUI）
"%NODE_BIN%" "%SHELL_DIR%tools\launch.js"
exit /b %ERRORLEVEL%

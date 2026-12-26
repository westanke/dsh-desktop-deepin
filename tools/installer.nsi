; dsh-deepin-shell Windows 安装包（NSIS 3.x）
; 由 tools/build-windows.mjs 在 Linux 上用 apt 解包的 makensis 编译；
; 打包器是 x86 stub，产出的安装包可在 x64 与 ARM64 Windows 上运行。
; 运行时（Node/Electron/dsh）不随包分发，首启动或安装末尾由 bootstrap.ps1
; 从国内源下载到用户私有目录，因此本包只有几百 KB。

Unicode true
SetCompressor /SOLID lzma

!define APP_NAME  "DeepSeek Harness"
!define APP_ID    "dsh-deepin-shell"
; 版本由 build-windows.mjs 从 package.json 读取后用 -DAPP_VER 传入；此处仅在手工编译时兜底。
!ifndef APP_VER
!define APP_VER   "1.1.1"
!endif
!define APP_PUBLISHER "westanke"

Name "${APP_NAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${APP_ID}"
InstallDirRegKey HKCU "Software\${APP_ID}" "InstallDir"
RequestExecutionLevel user
ShowInstDetails show
ShowUnInstDetails show

; ── 界面 ────────────────────────────────────────────────────────────────
page directory
page instfiles
uninstPage uninstConfirm
uninstPage instfiles

; ── 安装 ────────────────────────────────────────────────────────────────
Section "Install (required)" SEC_MAIN
  SectionIn RO
  SetOutPath "$INSTDIR"
  ; staging 目录由构建脚本铺好：src/ renderer/ tools/ config.json launcher.bat resources/win/app.ico
  File /r "${STAGING}\*.*"

  ; 写注册表：安装位置 + 卸载信息（用户级 HKCU，不需要管理员）
  WriteRegStr HKCU "Software\${APP_ID}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayName" "${APP_NAME} (${APP_ID})"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "DisplayVersion" "${APP_VER}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}" "NoModification" 1

  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; 桌面与开始菜单快捷方式指向 launcher.vbs 静默入口（续四问题一）：
  ; wscript 承载、健康启动全程无黑框，仅失败弹错误框；诊断用 launcher.bat --console。
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\launcher.vbs" "" "$INSTDIR\resources\win\app.ico" 0
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\launcher.vbs" "" "$INSTDIR\resources\win\app.ico" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\诊断控制台.lnk" "$INSTDIR\launcher.vbs" "console" "$INSTDIR\resources\win\app.ico" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\resources\win\app.ico" 0

  ; 任务栏图标归属（IL5VP5）：给主快捷方式写 System.AppUserModel.ID，
  ; 与 src/main.js 的 app.setAppUserModelId('${APP_ID}') 一致，
  ; 这样任务栏按钮使用 app.ico 而不是通用的 Electron/WScript 图标。
  ; 注意：PowerShell 的 [string[]] 参数不能重复传 -Shortcut，必须逗号数组。
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\tools\set-shortcut-appid.ps1" -AppId "${APP_ID}" -Shortcut "$DESKTOP\${APP_NAME}.lnk","$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"'
  Pop $0

  ; 安装末尾后台预下载运行时（国内源、静默、失败不阻断启动）。
  ; /D 开关 DSH_NO_PREDOWNLOAD=1 可跳过（离线/批量部署场景）。
  !ifndef DSH_NO_PREDOWNLOAD
  DetailPrint "正在后台预下载运行时（国内源，失败不影响安装）..."
  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\tools\bootstrap.ps1" install'
  Pop $0
  !endif
SectionEnd

; ── 卸载 ────────────────────────────────────────────────────────────────
Section "Uninstall"
  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  ; 删除本壳安装的运行时（%LOCALAPPDATA%\dsh-deepin-shell\runtime）与配置。
  ; 注意：保留 %USERPROFILE%\.dsh —— 那是内核的会话/凭据数据，不属本壳。
  RMDir /r "$LOCALAPPDATA\dsh-deepin-shell\runtime"
  Delete "$LOCALAPPDATA\dsh-deepin-shell\bootstrap.log"
  Delete "$LOCALAPPDATA\dsh-deepin-shell\plugins.log"
  Delete "$LOCALAPPDATA\dsh-deepin-shell\.bootstrap-ok"
  ; 统一日志与旧副本（续四问题二）：安装根 dsh.log + 会话标记 + 遗留 bootstrap.log
  Delete "$INSTDIR\dsh.log"
  Delete "$INSTDIR\.dsh-log-session"
  Delete "$INSTDIR\bootstrap.log"
  RMDir "$LOCALAPPDATA\dsh-deepin-shell"
  Delete "$APPDATA\dsh-deepin-shell\config.json.bak-bootstrap"
  Delete "$APPDATA\dsh-deepin-shell\config.json"
  RMDir "$APPDATA\dsh-deepin-shell"

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
  DeleteRegKey HKCU "Software\${APP_ID}"

  RMDir /r "$INSTDIR"
SectionEnd

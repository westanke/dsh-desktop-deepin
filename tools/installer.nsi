; dsh-deepin-shell Windows 安装包（NSIS 3.x）
; 由 tools/build-windows.mjs 在 Linux 上用 apt 解包的 makensis 编译；
; 打包器是 x86 stub，产出的安装包可在 x64 与 ARM64 Windows 上运行。
; 运行时（Node/Electron/dsh）不随包分发，首启动或安装末尾由 bootstrap.ps1
; 从国内源下载到用户私有目录，因此本包只有几百 KB。

Unicode true
SetCompressor /SOLID lzma

!define APP_NAME  "DeepSeek Harness"
!define APP_ID    "dsh-deepin-shell"
!define APP_VER   "1.1.0"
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

  ; 桌面与开始菜单快捷方式，指向 launcher.bat（它在缺 node 时先自举再启动）
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\launcher.bat" "" "$INSTDIR\resources\win\app.ico" 0
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\launcher.bat" "" "$INSTDIR\resources\win\app.ico" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\resources\win\app.ico" 0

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
  RMDir "$LOCALAPPDATA\dsh-deepin-shell"
  Delete "$APPDATA\dsh-deepin-shell\config.json.bak-bootstrap"
  Delete "$APPDATA\dsh-deepin-shell\config.json"
  RMDir "$APPDATA\dsh-deepin-shell"

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
  DeleteRegKey HKCU "Software\${APP_ID}"

  RMDir /r "$INSTDIR"
SectionEnd

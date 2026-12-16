; NSIS installer script for HeiNote Windows Desktop (cross-compiled natively
; via `makensis` on macOS, Linux, or Windows).
;
; Invoked by scripts/build-desktop.mjs with:
;   makensis -DAPP_VERSION=0.1.126 -DSTAGE_DIR=... -DOUT_FILE=... -DICON_FILE=... desktop/packaging/heinote.nsi

Unicode True
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.0.0"
!endif

!define APP_NAME "小黑笔记 (HeiNote)"
!define APP_SHORT_NAME "小黑笔记"
!define APP_PUBLISHER "HeiNote"
!define APP_EXE "HeiNote.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\HeiNote"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$PROGRAMFILES64\HeiNote"
InstallDirRegKey HKLM "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel admin
ShowInstDetails nevershow
ShowUninstDetails nevershow

; Modern UI configuration
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动小黑笔记 (Launch HeiNote)"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Var IsSilentUpgrade

Function .onInit
  ${If} ${RunningX64}
    SetRegView 64
  ${Else}
    MessageBox MB_ICONSTOP|MB_OK "小黑笔记仅支持 64 位 Windows 系统。"
    Abort
  ${EndIf}

  ; Preserve compatibility with legacy Inno Setup silent flags (/SILENT, /VERYSILENT)
  ; sent by older installed launchers during auto-upgrade.
  StrCpy $IsSilentUpgrade "0"
  ${If} ${Silent}
    StrCpy $IsSilentUpgrade "1"
  ${Else}
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/SILENT" $1
    ${IfNot} ${Errors}
      SetSilent silent
      StrCpy $IsSilentUpgrade "1"
    ${Else}
      ClearErrors
      ${GetOptions} $0 "/VERYSILENT" $1
      ${IfNot} ${Errors}
        SetSilent silent
        StrCpy $IsSilentUpgrade "1"
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "Install"
  SetShellVarContext all

  ; Gracefully stop any running HeiNote instance before replacing binaries.
  nsExec::ExecToLog 'taskkill /F /IM "${APP_EXE}"'

  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Start Menu & Desktop shortcuts
  CreateDirectory "$SMPROGRAMS\${APP_SHORT_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_SHORT_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\heinote.ico" 0
  CreateShortcut "$SMPROGRAMS\${APP_SHORT_NAME}\卸载${APP_SHORT_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\heinote.ico" 0
  CreateShortcut "$DESKTOP\${APP_SHORT_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\heinote.ico" 0

  ; Add/Remove Programs metadata
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\heinote.ico"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKLM "${UNINST_KEY}" "EstimatedSize" "$0"

  ; Register HeiNote in Windows "Open with" for Markdown files (without hijacking default editor).
  WriteRegStr HKCR "HeiNote.Markdown" "" "Markdown 文档 (小黑笔记)"
  WriteRegStr HKCR "HeiNote.Markdown\DefaultIcon" "" "$INSTDIR\heinote.ico,0"
  WriteRegStr HKCR "HeiNote.Markdown\shell\open" "" "用小黑笔记导入并打开"
  WriteRegStr HKCR "HeiNote.Markdown\shell\open\command" "" '"$INSTDIR\${APP_EXE}" "%1"'
  WriteRegStr HKCR ".md\OpenWithProgids" "HeiNote.Markdown" ""
  WriteRegStr HKCR ".markdown\OpenWithProgids" "HeiNote.Markdown" ""

  ; Register heinote:// custom URL protocol for local desktop deep links.
  WriteRegStr HKCR "heinote" "" "URL:HeiNote Protocol"
  WriteRegStr HKCR "heinote" "URL Protocol" ""
  WriteRegStr HKCR "heinote\DefaultIcon" "" "$INSTDIR\heinote.ico,0"
  WriteRegStr HKCR "heinote\shell\open\command" "" '"$INSTDIR\${APP_EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\heinote" "" "URL:HeiNote Protocol"
  WriteRegStr HKCU "Software\Classes\heinote" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\heinote\DefaultIcon" "" "$INSTDIR\heinote.ico,0"
  WriteRegStr HKCU "Software\Classes\heinote\shell\open\command" "" '"$INSTDIR\${APP_EXE}" "%1"'

  ; Configure Windows Firewall allow rule for bundled Node runtime (LAN sharing).
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="HeiNote Server"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="HeiNote Server" dir=in action=allow program="$INSTDIR\runtime\node.exe" enable=yes profile=private,public'

  ; Silent auto-upgrade relaunches HeiNote automatically (interactive mode uses Finish page checkbox).
  ${If} $IsSilentUpgrade == "1"
    Exec '"$INSTDIR\${APP_EXE}"'
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext all

  nsExec::ExecToLog 'taskkill /F /IM "${APP_EXE}"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="HeiNote Server"'

  Delete "$DESKTOP\${APP_SHORT_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_SHORT_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_SHORT_NAME}\卸载${APP_SHORT_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_SHORT_NAME}"

  DeleteRegKey HKLM "${UNINST_KEY}"
  DeleteRegKey HKCR "HeiNote.Markdown"
  DeleteRegValue HKCR ".md\OpenWithProgids" "HeiNote.Markdown"
  DeleteRegValue HKCR ".markdown\OpenWithProgids" "HeiNote.Markdown"
  DeleteRegKey HKCR "heinote"
  DeleteRegKey HKCU "Software\Classes\heinote"

  ; Remove installed binaries & app bundle; %LOCALAPPDATA%\HeiNote user data is preserved.
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\heinote.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

Unicode true
!include "MUI2.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!ifndef APP_DIR
  !error "APP_DIR is required"
!endif
!ifndef OUTPUT_FILE
  !error "OUTPUT_FILE is required"
!endif
!ifndef APP_VERSION
  !error "APP_VERSION is required"
!endif
!ifndef UNINSTALL_LIST
  !error "UNINSTALL_LIST is required"
!endif
!ifndef APP_BUILD
  !define APP_BUILD 0
!endif
Name "Codex Co²"
VIProductVersion "${APP_VERSION}.${APP_BUILD}"
VIAddVersionKey /LANG=1033 "ProductName" "Codex Co²"
VIAddVersionKey /LANG=1033 "ProductVersion" "${APP_VERSION}.${APP_BUILD}"
VIAddVersionKey /LANG=1033 "FileVersion" "${APP_VERSION}.${APP_BUILD}"
VIAddVersionKey /LANG=1033 "FileDescription" "Codex Co² Installer"
VIAddVersionKey /LANG=1033 "LegalCopyright" "Codex Co² contributors"
Var UpdateMode
Var UpdateMutex
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Codex Co2"
; Reuse the quoted uninstall path written by all previous installers. NSIS
; removes the executable name and still gives an explicit /D= path priority.
InstallDirRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "UninstallString"
RequestExecutionLevel user
SetCompressor /SOLID lzma
BrandingText "Codex Co² — Real-time collaboration for Codex"
!define MUI_ICON "AppIcon.ico"
!define MUI_UNICON "AppIcon.ico"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\LICENSE"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
LangString LauncherInUse ${LANG_ENGLISH} "Windows is still using the Codex Co² program file. Wait a moment and run the uninstaller again."
LangString LauncherInUse ${LANG_SIMPCHINESE} "Windows 仍在使用 Codex Co² 程序文件。请稍等片刻后重新卸载。"
Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "This Codex Co² package requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "Codex Co² requires Windows 10 version 1809 or later." /SD IDOK
    Abort
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  IntCmp $0 17763 version_ok version_old version_ok
  version_old:
    MessageBox MB_ICONSTOP "Codex Co² requires Windows 10 version 1809 (build 17763) or later." /SD IDOK
    Abort
  version_ok:
  StrCpy $UpdateMode 0
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/CO2UPDATE" $1
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}
  StrCpy $2 60
  wait_manager:
    ; Keep the same mutex throughout replacement so a second launcher cannot
    ; start while resources are only partly written.
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\CodexCo2.Manager") p .r0 ?e'
    Pop $1
    ${If} $0 == 0
      Goto update_blocked
    ${EndIf}
    ${If} $1 == 183
      System::Call 'kernel32::CloseHandle(p r0)'
      ${If} $UpdateMode != 1
        Goto update_blocked
      ${EndIf}
      IntOp $2 $2 - 1
      StrCmp $2 0 update_blocked
      Sleep 500
      Goto wait_manager
    ${EndIf}
    StrCpy $UpdateMutex $0
  ${If} $UpdateMode == 1
    StrCpy $2 60
    wait_launcher:
      IfFileExists "$INSTDIR\CodexCo2.exe" 0 launcher_ready
      System::Call 'kernel32::CreateFileW(w "$INSTDIR\CodexCo2.exe", i 0xC0000000, i 0, p 0, i 3, i 0, p 0) p .r0'
      ${If} $0 == -1
        IntOp $2 $2 - 1
        StrCmp $2 0 update_blocked
        Sleep 500
        Goto wait_launcher
      ${EndIf}
      System::Call 'kernel32::CloseHandle(p r0)'
    launcher_ready:
  ${EndIf}
  Return
  update_blocked:
    MessageBox MB_ICONSTOP "Quit Codex Co² from the notification area before installing an update." /SD IDOK
    SetErrorLevel 3
    Abort
FunctionEnd
Function .onInstSuccess
  ${If} $UpdateMode == 1
    System::Call 'kernel32::CloseHandle(p $UpdateMutex)'
    StrCpy $UpdateMutex 0
    ExecShell "open" "$INSTDIR\CodexCo2.exe"
  ${EndIf}
FunctionEnd
Section "Codex Co²"
  SetShellVarContext current
  SetRegView 64
  SetOutPath "$INSTDIR"
  ClearErrors
  File /r "${APP_DIR}\*"
  ${If} ${Errors}
    SetErrorLevel 3
    Abort
  ${EndIf}
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\Classes\codex-co2" "" "URL:Codex Co²"
  WriteRegStr HKCU "Software\Classes\codex-co2" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\codex-co2\shell\open\command" "" '"$INSTDIR\CodexCo2.exe" --import "%1"'
  CreateDirectory "$SMPROGRAMS\Codex Co2"
  CreateShortcut "$SMPROGRAMS\Codex Co2\Codex Co².lnk" "$INSTDIR\CodexCo2.exe"
  CreateShortcut "$SMPROGRAMS\Codex Co2\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "DisplayName" "Codex Co²"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "DisplayIcon" "$INSTDIR\CodexCo2.exe"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2" "NoRepair" 1
SectionEnd
Function un.onInit
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\CodexCo2.Manager") p .r0'
  ${If} $0 != 0
    System::Call 'kernel32::CloseHandle(p r0)'
    MessageBox MB_ICONSTOP "Quit Codex Co² before uninstalling it." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd
Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  ; Keep the installed app and its entry points intact if the launcher is still in use.
  StrCpy $1 21
  remove_launcher:
    ClearErrors
    Delete "$INSTDIR\CodexCo2.exe"
    IfErrors launcher_in_use launcher_removed
  launcher_in_use:
    IntOp $1 $1 - 1
    StrCmp $1 0 launcher_delete_failed
    Sleep 500
    Goto remove_launcher
  launcher_delete_failed:
    MessageBox MB_ICONSTOP "$(LauncherInUse)" /SD IDOK
    SetErrorLevel 3
    Abort
  launcher_removed:
  Delete "$SMPROGRAMS\Codex Co2\Codex Co².lnk"
  Delete "$SMPROGRAMS\Codex Co2\Uninstall.lnk"
  RMDir "$SMPROGRAMS\Codex Co2"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2"
  ReadRegStr $0 HKCU "Software\Classes\codex-co2\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\CodexCo2.exe" --import "%1"'
    DeleteRegKey HKCU "Software\Classes\codex-co2"
  ${EndIf}
  ; Private .coop state is outside the installation and is preserved.
  !include "${UNINSTALL_LIST}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

Section -RetiredBrowserChunks
  ; Delete only known generated assets that the new installer does not ship.
  !if ! /FileExists "${APP_DIR}/resources/service/public/vendor/chunk-KUN32AGS.mjs"
    Delete "$INSTDIR\resources\service\public\vendor\chunk-KUN32AGS.mjs"
  !endif
  !if ! /FileExists "${APP_DIR}/resources/service/public/vendor/chunk-NOV55IEU.mjs"
    Delete "$INSTDIR\resources\service\public\vendor\chunk-NOV55IEU.mjs"
  !endif
SectionEnd

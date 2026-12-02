!include "WinMessages.nsh"

!macro OwoCliUpdatePath ACTION
  # Embed the script in both programs because the uninstaller has already removed resources.
  InitPluginsDir
  File /oname=$PLUGINSDIR\owo-cli-path.ps1 "${BUILD_RESOURCES_DIR}\owo-cli-path.ps1"
  Push $0
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\owo-cli-path.ps1" -Action ${ACTION} -InstallMode "$installMode" -CliDirectory "$INSTDIR\resources\cli"'
  Pop $0
  ${If} $0 == "0"
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=2000
  ${Else}
    DetailPrint "OwO CLI PATH ${ACTION} failed ($0)"
    !if "${ACTION}" == "Install"
      MessageBox MB_OK|MB_ICONEXCLAMATION "未能注册终端命令 owo。请查看安装详情。" /SD IDOK
    !endif
  ${EndIf}
  Pop $0
!macroend

!macro customInstall
  !insertmacro OwoCliUpdatePath Install
!macroend

!macro customUnInstall
  !insertmacro OwoCliUpdatePath Uninstall
!macroend

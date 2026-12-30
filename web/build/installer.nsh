!macro customHeader
  !include "FileFunc.nsh"
  !include "LogicLib.nsh"
!macroend

!macro customInstall
  ; Refresh branded Desktop and Start Menu shortcuts pointing explicitly at bundled icon.ico
  SetShellVarContext current
  CreateDirectory "$SMPROGRAMS\Barakah Tech"
  ${If} ${FileExists} "$INSTDIR\resources\icon.ico"
    CreateShortCut "$DESKTOP\Barakah Bepaar.lnk" "$INSTDIR\Barakah Bepaar.exe" "" "$INSTDIR\resources\icon.ico" 0
    CreateShortCut "$SMPROGRAMS\Barakah Tech\Barakah Bepaar.lnk" "$INSTDIR\Barakah Bepaar.exe" "" "$INSTDIR\resources\icon.ico" 0
  ${EndIf}

  ; Optional managed HTTPS backend seeding: /BACKEND_URL=https://pos.example.com
  ; Never overwrites existing backend.json during upgrade unless /OVERWRITE_BACKEND=1 is specified.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/BACKEND_URL=" $R1
  ${IfNot} ${Errors}
  ${AndIf} $R1 != ""
    ${GetOptions} $R0 "/ALLOW_LOOPBACK_HTTP=" $R2
    ${GetOptions} $R0 "/OVERWRITE_BACKEND=" $R3

    ; Reject embedded credentials (@), quotes ("), backslashes (\), or whitespace in URL parameter
    StrCpy $R4 "0"
    StrLen $R5 $R1
    StrCpy $R6 0
    ${DoWhile} $R6 < $R5
      StrCpy $R7 $R1 1 $R6
      ${If} $R7 == "@"
      ${OrIf} $R7 == '"'
      ${OrIf} $R7 == "\"
      ${OrIf} $R7 == " "
        StrCpy $R4 "1"
        ${ExitDo}
      ${EndIf}
      IntOp $R6 $R6 + 1
    ${Loop}

    ${If} $R4 == "0"
      StrCpy $R8 $R1 8
      ${If} $R8 == "https://"
        StrCpy $R9 "false"
        StrCpy $R4 "OK"
      ${ElseIf} $R2 == "1"
        StrCpy $R8 $R1 16
        StrCpy $R7 $R1 17
        ${If} $R8 == "http://localhost"
        ${OrIf} $R7 == "http://127.0.0.1"
          StrCpy $R9 "true"
          StrCpy $R4 "OK"
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ${If} $R4 == "OK"
      StrCpy $0 "$APPDATA\Barakah Bepaar\barakah-data\config"
      CreateDirectory "$APPDATA\Barakah Bepaar"
      CreateDirectory "$APPDATA\Barakah Bepaar\barakah-data"
      CreateDirectory "$0"
      ${If} ${FileExists} "$0\backend.json"
      ${AndIf} $R3 != "1"
        Goto skip_backend_write
      ${EndIf}
      FileOpen $1 "$0\backend.json" w
      IfErrors skip_backend_write
        FileWrite $1 '{"apiTarget":"$R1","allowLoopbackHttp":$R9,"provisionedBy":"nsis-installer"}'
        FileClose $1
      skip_backend_write:
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ; Clean application shortcuts while explicitly preserving SQLite data, outbox, backups, and config in userData
  SetShellVarContext current
  Delete "$DESKTOP\Barakah Bepaar.lnk"
  Delete "$SMPROGRAMS\Barakah Tech\Barakah Bepaar.lnk"
  RMDir "$SMPROGRAMS\Barakah Tech"
!macroend


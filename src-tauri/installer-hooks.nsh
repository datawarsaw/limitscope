; LimitScope installer hooks (Tauri NSIS `installerHooks`).
;
; The product was renamed in v0.5 (the pre-rename name is kept out of this
; file on purpose; see docs/trust.md and the release notes). The in-place
; migration of a pre-rename install (old uninstall key, install location
; redirect, silent uninstall of the old product) was removed in v0.8.58:
; upgrades straight from 0.4 or older are no longer supported. Installing
; over such an old install now behaves like a fresh install; users on 0.4 or
; older must uninstall the old product first.
;
; The only hook that remains reconciles the SAME-BRAND autostart entry on
; update: the Run-key value is named after the app_name the autostart plugin
; registers ("LimitScope"), and the app reconciles the OS state against the
; stored preference at launch. When an update changes the install directory,
; the existing entry would keep pointing at the old path until the next
; launch, so POSTINSTALL rewrites an existing "LimitScope" entry to the new
; binary immediately. With no existing entry, autostart stays disabled.

!define LIMITSCOPE_RUN_NAME "LimitScope"
!define LIMITSCOPE_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro NSIS_HOOK_POSTINSTALL
  ; Reconcile an existing same-brand autostart entry with the new install
  ; directory. With no entry, leave autostart disabled.
  ReadRegStr $R0 HKCU "${LIMITSCOPE_RUN_KEY}" "${LIMITSCOPE_RUN_NAME}"
  ${If} $R0 != ""
    WriteRegStr HKCU "${LIMITSCOPE_RUN_KEY}" "${LIMITSCOPE_RUN_NAME}" '"$INSTDIR\LimitScope.exe" --hidden'
  ${EndIf}
!macroend

; Même règle de pare-feu que firewall.wxs (voir son commentaire). L'installation NSIS se fait sans droits
; administrateur : Windows demande une confirmation, seulement pour cette commande. Refusée, ou installation
; silencieuse : rien n'est ajouté et l'installation continue.
!macro NSIS_HOOK_POSTINSTALL
  IfSilent waribox_fw_done
  ExecShellWait "runas" "$SYSDIR\cmd.exe" '/c netsh advfirewall firewall delete rule name="WariBox mode reseau" & netsh advfirewall firewall add rule name="WariBox mode reseau" dir=in action=allow program="$INSTDIR\gestion-boutique-desktop.exe" protocol=TCP localport=51823 remoteip=localsubnet profile=any enable=yes' SW_HIDE
  waribox_fw_done:
!macroend

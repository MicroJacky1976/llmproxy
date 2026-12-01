@echo off
REM  Start the tray app only (it also starts the proxy).
REM  Useful when the shortcut in the Startup folder was removed by hand.

setlocal
set "HERE=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

start "" "%PS%" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%HERE%tray.ps1"
endlocal

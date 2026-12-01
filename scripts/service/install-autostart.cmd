@echo off
REM  Double-click to enable autostart, then start llmproxy in the background.
REM  See llmproxy.cmd for why -ExecutionPolicy Bypass is needed.

setlocal
set "HERE=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

echo ============================================================
echo  llmproxy - install autostart and start
echo ============================================================
echo.

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%HERE%manage.ps1" install
if errorlevel 1 goto done

echo.
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%HERE%manage.ps1" start

:done
echo.
pause
endlocal

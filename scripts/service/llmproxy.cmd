@echo off
REM ============================================================================
REM  llmproxy service control - execution-policy safe entry point.
REM
REM  Why this wrapper exists:
REM    `powershell -File manage.ps1` can be blocked with
REM      "the file is not digitally signed, you cannot run this script"
REM    even when the policy reads RemoteSigned (AppLocker / WDAC / enterprise
REM    policy can enforce something stricter than the registry value suggests).
REM    Passing -ExecutionPolicy Bypass for this single invocation is enough,
REM    and it does NOT change the system-wide setting.
REM
REM  Usage:
REM    scripts\service\llmproxy.cmd install
REM    scripts\service\llmproxy.cmd start
REM    scripts\service\llmproxy.cmd status
REM    scripts\service\llmproxy.cmd log -Lines 100
REM
REM  No argument shows the status.
REM ============================================================================

setlocal
set "HERE=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

if "%~1"=="" (
  "%PS%" -NoProfile -ExecutionPolicy Bypass -File "%HERE%manage.ps1" status
) else (
  "%PS%" -NoProfile -ExecutionPolicy Bypass -File "%HERE%manage.ps1" %*
)

endlocal & exit /b %ERRORLEVEL%

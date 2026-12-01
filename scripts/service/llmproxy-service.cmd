@echo off
REM  UTF-8 code page so %DATE% and node output land in the log as UTF-8.
chcp 65001 >nul
REM ============================================================================
REM  llmproxy background runner.
REM
REM  Launched hidden by the tray app or by manage.ps1. Everything that would
REM  have gone to the console goes to <data dir>\serve.log instead.
REM
REM  The log lives IN THE DATA DIRECTORY on purpose: when you run
REM  `node bin\llmproxy.mjs serve` from a terminal, credentials, settings
REM  and output all live in that one place. Background mode must not invent
REM  a second location - otherwise "where is my data" and "where is my log"
REM  stop agreeing, and you end up reading a log from a different profile.
REM
REM  Deliberate differences from start.bat:
REM    - NO port fallback. A service must keep a fixed port; silently moving
REM      to 18901 would leave the client pointing at a dead port.
REM    - Rotates serve.log when it exceeds LOG_MAX_BYTES, keeping .1 and .2.
REM    - Falls back to serve-alt.log when serve.log is locked by a running
REM      instance (Windows cmd holds >> files exclusively).
REM    - ASCII only + CRLF: cmd.exe reads batch files in the OEM code page,
REM      so non-ASCII comments get split mid-byte, and bare LF breaks goto.
REM ============================================================================

setlocal enabledelayedexpansion

set "ROOT=%~dp0..\.."
pushd "%ROOT%" || exit /b 1

REM -- config -------------------------------------------------------------
REM  Data directory MUST match the one used when running node manually.
REM  `node bin\llmproxy.mjs serve` with no LLMPROXY_DATA falls back to
REM  %USERPROFILE%\.llmproxy - so the service uses the same default here.
if "%LLMPROXY_DATA%"=="" set "LLMPROXY_DATA=%USERPROFILE%\.llmproxy"
if "%LLMPROXY_PORT%"=="" set "LLMPROXY_PORT=18900"
REM set "LOG_LEVEL=info"
set "LOG_MAX_BYTES=20971520"
REM -----------------------------------------------------------------------

REM -- log lives next to the data ------------------------------------------
if not exist "%LLMPROXY_DATA%" mkdir "%LLMPROXY_DATA%" 2>nul
set "LOG_DIR=%LLMPROXY_DATA%"

REM  A previous instance may still hold serve.log open. cmd opens ">>file"
REM  with a share mode that makes a second writer fail, and then EVERY later
REM  redirect fails too - the runner would exit silently with no log at all.
REM  Probing first and falling back keeps that failure visible.
set "LOG_FILE=%LOG_DIR%\serve.log"
2>nul (>>"%LOG_FILE%" echo.) && goto log_ok
set "LOG_FILE=%LOG_DIR%\serve-alt.log"
2>nul (>>"%LOG_FILE%" echo.) || set "LOG_FILE=%TEMP%\serve.log"
:log_ok

REM -- rotate when too big (keep .1 and .2) --------------------------------
if exist "%LOG_FILE%" (
  for %%A in ("%LOG_FILE%") do set "LOG_SIZE=%%~zA"
  if !LOG_SIZE! GEQ %LOG_MAX_BYTES% (
    if exist "%LOG_FILE%.2" del /q "%LOG_FILE%.2" 2>nul
    if exist "%LOG_FILE%.1" move /y "%LOG_FILE%.1" "%LOG_FILE%.2" >nul 2>nul
    move /y "%LOG_FILE%" "%LOG_FILE%.1" >nul 2>nul
  )
)

REM -- do not start twice on the same port ---------------------------------
netstat -ano | findstr /R /C:":%LLMPROXY_PORT% .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo [%DATE% %TIME%] port %LLMPROXY_PORT% already listening, skip start>>"%LOG_FILE%" 2>nul
  popd
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo [%DATE% %TIME%] ERROR: node not found in PATH>>"%LOG_FILE%" 2>nul
  popd
  exit /b 1
)

echo.>>"%LOG_FILE%" 2>nul
echo ============================================================>>"%LOG_FILE%" 2>nul
echo [%DATE% %TIME%] starting llmproxy>>"%LOG_FILE%" 2>nul
echo   data dir : %LLMPROXY_DATA%>>"%LOG_FILE%" 2>nul
echo   port     : %LLMPROXY_PORT%>>"%LOG_FILE%" 2>nul
echo   log file : %LOG_FILE%>>"%LOG_FILE%" 2>nul
echo ============================================================>>"%LOG_FILE%" 2>nul

node bin\llmproxy.mjs serve >>"%LOG_FILE%" 2>&1
set "CODE=%ERRORLEVEL%"

echo [%DATE% %TIME%] llmproxy exited with code %CODE%>>"%LOG_FILE%" 2>nul
popd
endlocal & exit /b %CODE%

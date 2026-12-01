@echo on
REM  UTF-8 code page so %DATE% and node output land in the log as UTF-8.
chcp 65001 >nul
REM ============================================================================
REM  llmproxy background runner.
REM
REM  Started by run-hidden.vbs at logon (see manage.ps1). Everything that would
REM  have gone to the console goes to logs\llmproxy.log instead.
REM
REM  Differences from start.bat on purpose:
REM    - NO port fallback. A service must keep a fixed port; silently moving to
REM      18901 would leave the client pointing at a dead port. If the port is
REM      taken we log it and exit.
REM    - Rotates the log when it exceeds LOG_MAX_BYTES, keeping .1 and .2.
REM    - ASCII only + CRLF: cmd.exe reads batch files in the OEM code page,
REM      so non-ASCII comments get split mid-byte, and bare LF breaks goto.
REM ============================================================================

setlocal enabledelayedexpansion

set "ROOT=%~dp0..\.."
pushd "%ROOT%" || exit /b 1

REM -- config -------------------------------------------------------------
REM  Data directory MUST match the one you used when running node manually.
REM  `echo WOULD-RUN-NODE` with no LLMPROXY_DATA falls back to
REM  %USERPROFILE%\.llmproxy - so the service uses the same default here.
REM  Hardcoding a different path silently shows a different set of accounts
REM  and aggregates, which looks exactly like "my config disappeared".
if "%LLMPROXY_DATA%"=="" set "LLMPROXY_DATA=%USERPROFILE%\.llmproxy"
if "%LLMPROXY_PORT%"=="" set "LLMPROXY_PORT=18900"
REM set "LOG_LEVEL=info"
set "LOG_DIR=%ROOT%\logs"
set "LOG_FILE=%LOG_DIR%\llmproxy.log"
set "LOG_MAX_BYTES=20971520"
REM -----------------------------------------------------------------------

if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"

REM -- rotate when too big (keep .1 and .2) --------------------------------
if exist "%LOG_FILE%" (
  for %%A in ("%LOG_FILE%") do set "LOG_SIZE=%%~zA"
  if !LOG_SIZE! GEQ %LOG_MAX_BYTES% (
    if exist "%LOG_FILE%.2" del /q "%LOG_FILE%.2"
    if exist "%LOG_FILE%.1" move /y "%LOG_FILE%.1" "%LOG_FILE%.2" >nul 2>nul
    move /y "%LOG_FILE%" "%LOG_FILE%.1" >nul 2>nul
  )
)

REM -- do not start twice --------------------------------------------------
netstat -ano | findstr /R /C:":%LLMPROXY_PORT% .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo [%DATE% %TIME%] port %LLMPROXY_PORT% already listening, skip start>>"%LOG_FILE%"
  popd
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo [%DATE% %TIME%] ERROR: node not found in PATH>>"%LOG_FILE%"
  popd
  exit /b 1
)

echo.>>"%LOG_FILE%"
echo ============================================================>>"%LOG_FILE%"
echo [%DATE% %TIME%] starting llmproxy>>"%LOG_FILE%"
echo   data dir : %LLMPROXY_DATA%>>"%LOG_FILE%"
echo   port     : %LLMPROXY_PORT%>>"%LOG_FILE%"
echo ============================================================>>"%LOG_FILE%"

echo WOULD-RUN-NODE >>"%LOG_FILE%" 2>&1
set "CODE=%ERRORLEVEL%"

echo [%DATE% %TIME%] llmproxy exited with code %CODE%>>"%LOG_FILE%"
popd
endlocal & exit /b %CODE%

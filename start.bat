@echo off
REM ============================================================================
REM  llmproxy 启动脚本（Windows CMD）
REM
REM  直接双击，或在终端里运行。它做三件事：
REM    1. 固定 LLMPROXY_DATA。这是最容易漏的一步——漏了就会落到默认目录
REM       (%USERPROFILE%\.llmproxy)，而那里面通常没有凭据，表现为
REM       「页面能开、但账号 0 / 模型 0 / 列表空」。这个坑在本项目里绊过三次。
REM    2. 切到脚本所在目录。双击运行时工作目录往往是 C:\Windows\System32。
REM    3. 端口被占用时自动顺延，而不是直接报 EADDRINUSE 退出——
REM       Windows 上常见「进程已退出但监听句柄没回收」的僵尸监听。
REM
REM  注意：本文件必须保持 CRLF 换行与 GBK 编码。
REM  CMD 按系统代码页读取批处理，UTF-8 的中文注释会被拆错字节；
REM  裸 LF 换行则会让 goto / label / findstr 解析错乱。两个都实测踩过。
REM ============================================================================

setlocal enabledelayedexpansion

REM -- 配置区（按需修改）-----------------------------------------------------
REM 数据目录：凭据、账号索引、模型列表都在这里
set "LLMPROXY_DATA=D:\Code\LLMProxy\.data"

REM 首选端口；被占用时自动顺延（18900 -> 18901 -> ...，最多试 20 个）
set "LLMPROXY_PORT=18900"

REM 取消下面这行的注释可以固定 API key（否则读取 数据目录\api-key）
REM set "LLMPROXY_API_KEY="

REM 取消注释可以看更详细的日志（info / error / debug）
REM set "LOG_LEVEL=info"
REM -------------------------------------------------------------------------

REM 切到脚本所在目录（双击运行时 %CD% 是 System32）
cd /d "%~dp0"

echo ============================================================
echo  llmproxy
echo ============================================================
echo   数据目录  %LLMPROXY_DATA%
echo   端口      %LLMPROXY_PORT%
echo.

REM -- 前置检查 ---------------------------------------------------------------
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node。请安装 Node.js 22 或更高版本，并确保它在 PATH 里。
  echo.
  pause
  exit /b 1
)

where node >nul 2>nul && for /f "delims=" %%v in ('node -v') do echo   Node      %%v

if not exist "%LLMPROXY_DATA%\credentials.json" (
  echo [提示] 数据目录里还没有凭据。
  echo        先运行一次： node bin\llmproxy.mjs import-credentials --write
  echo.
)

REM -- 找一个可用端口 ---------------------------------------------------------
set /a TRIES=0
:pick_port
set /a TRIES+=1
if %TRIES% GTR 20 (
  echo [错误] 从 18900 起连试 20 个端口都被占用。请手动指定 LLMPROXY_PORT。
  echo.
  pause
  exit /b 1
)
netstat -ano | findstr /R /C:":%LLMPROXY_PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo [提示] 端口 %LLMPROXY_PORT% 已被占用，换下一个。
  set /a LLMPROXY_PORT+=1
  goto pick_port
)

echo ============================================================
echo  启动中...  配置页 http://127.0.0.1:%LLMPROXY_PORT%/
echo  （关闭这个窗口即停止代理）
echo ============================================================
echo.

set "LLMPROXY_PORT=%LLMPROXY_PORT%"
node bin\llmproxy.mjs serve

REM 走到这里说明服务退出了。留个窗口让用户看到报错。
echo.
echo 代理已退出（错误码 %ERRORLEVEL%）。
echo 常见原因：
echo   - 端口被占用：改本脚本里的 LLMPROXY_PORT
echo   - 数据目录不对：检查上面的「数据目录」是否是你导入凭据的那个
echo   - 想看详细日志：设置 LOG_LEVEL=debug
echo.
pause
endlocal

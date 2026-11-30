@echo off
setlocal
REM ============================================================================
REM  llmproxy 调用示例（Windows CMD）
REM
REM  ⚠ CMD 里**单引号不是引号**。这是最常见的坑：
REM
REM      curl -d '{"model":"auto"}'          ← 错：CMD 把 ' 当普通字符
REM      curl -d "{\"model\":\"auto\"}"      ← 对：双引号 + 反斜杠转义
REM
REM  用错时 curl 会把 `'{"model":...` 当成主机名的一部分，报
REM  `Could not resolve host: application`，同时把单引号内的内容
REM  当成独立的 URL 去解析——所以看到“解析主机失败”先怀疑引号。
REM ============================================================================

REM 改成你的实际值
set BASE=http://127.0.0.1:18900
set KEY=llmproxy-nG0MqzDR2uJZowBN-Ca1ynJmkKuGhuDo

echo === 1. 模型清单 ===
curl -s -S "%BASE%/v1/models" -H "Authorization: Bearer %KEY%"
echo.
echo.

echo === 2. 非流式对话 ===
curl -s -S "%BASE%/v1/chat/completions" ^
  -H "Authorization: Bearer %KEY%" ^
  -H "content-type: application/json" ^
  -d "{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
echo.
echo.

echo === 3. 流式对话（SSE） ===
curl -s -S -N "%BASE%/v1/chat/completions" ^
  -H "Authorization: Bearer %KEY%" ^
  -H "content-type: application/json" ^
  -d "{\"model\":\"auto\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"数到三\"}]}"
echo.

endlocal

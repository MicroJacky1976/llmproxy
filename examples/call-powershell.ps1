# llmproxy 调用示例（PowerShell）
#
# PowerShell 与 CMD 的引号规则不同，这里用 **here-string** 构造 JSON 体，
# 这是最不容易出错的方式：不用手动转义任何引号，中文也不会被编码搞坏。
#
# 为什么强调编码：`Invoke-RestMethod -Body '<字符串>'` 会按默认编码发送，
# 中文在服务端会变成乱码，模型收到一句读不懂的话——表现为「答非所问」而不是报错。
# 所以这里统一转成 UTF-8 字节再发。

$Base = 'http://127.0.0.1:18900'
$Key  = 'llmproxy-llmproxy-nG0MqzDR2uJZowBN-Ca1ynJmkKuGhuDo'

$Headers = @{ Authorization = "Bearer $Key" }

Write-Host '=== 1. 模型清单 ===' -ForegroundColor Cyan
Invoke-RestMethod "$Base/v1/models" -Headers $Headers | ConvertTo-Json -Depth 5

Write-Host "`n=== 2. 非流式对话 ===" -ForegroundColor Cyan
$body = @{
    model    = 'auto'
    messages = @(@{ role = 'user'; content = '你好' })
} | ConvertTo-Json -Depth 5
# -Body 用字节而不是字符串：否则中文按默认编码发出，模型读到的是乱码
$bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
$r = Invoke-RestMethod "$Base/v1/chat/completions" -Method Post -Headers $Headers `
    -ContentType 'application/json; charset=utf-8' -Body $bytes
Write-Host $r.choices[0].message.content

Write-Host "`n=== 3. 工具调用 ===" -ForegroundColor Cyan
$tools = @{
    model    = 'auto'
    messages = @(@{ role = 'user'; content = '北京天气怎么样？用工具查' })
    tools    = @(@{
        type     = 'function'
        function = @{
            name        = 'get_weather'
            description = '查询城市天气'
            parameters  = @{
                type       = 'object'
                properties = @{ city = @{ type = 'string' } }
                required   = @('city')
            }
        }
    })
} | ConvertTo-Json -Depth 12
$tr = Invoke-RestMethod "$Base/v1/chat/completions" -Method Post -Headers $Headers `
    -ContentType 'application/json; charset=utf-8' `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($tools))
Write-Host "finish_reason: $($tr.choices[0].finish_reason)"
foreach ($tc in $tr.choices[0].message.tool_calls) {
    Write-Host "  工具 $($tc.function.name)  参数 $($tc.function.arguments)"
}

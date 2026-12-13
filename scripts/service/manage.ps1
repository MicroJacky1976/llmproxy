# llmproxy 服务管理（命令行）
#
# 图形化的托盘菜单见 tray.ps1；本脚本用于无界面环境（SSH、脚本、批处理）
# 或希望在终端里一次装好开机自启的场合。
#
# ⚠ 直接 `powershell -File manage.ps1` 可能被执行策略拦住：
#
#     未对文件 manage.ps1 进行数字签名。无法在当前系统上运行该脚本。
#
#   这是权限问题不是脚本问题。请改用同一目录下的 .cmd 入口，它已经带上了
#   -ExecutionPolicy Bypass（只对这一次调用生效，不改系统设置）：
#
#     scripts\service\llmproxy.cmd install     装开机自启
#     scripts\service\llmproxy.cmd start       现在启动（含托盘）
#     scripts\service\llmproxy.cmd stop        停止
#     scripts\service\llmproxy.cmd status      状态
#     scripts\service\llmproxy.cmd log         日志
#
#   或者手动加参数：
#     powershell -ExecutionPolicy Bypass -File scripts\service\manage.ps1 install
#
# 本文件必须存成 UTF-8 **带 BOM**：Windows PowerShell 5.1 读取无 BOM 的 .ps1
# 时按 ANSI 解释，中文注释会变乱码并引发语法错误（实测踩过）。

[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('install', 'uninstall', 'start', 'stop', 'restart', 'status', 'log')]
  [string]$Action = 'status',

  # 端口：必须与运行的实例一致。托盘应用也读同一个值。
  [int]$Port = 18900,

  # 自启快捷方式放哪。默认是当前用户的启动文件夹；
  # 指定别的目录可用于测试、或给另一个账户装。
  [string]$StartupDir = '',

  # 数据目录。留空用 %USERPROFILE%\.llmproxy（与直接跑 `node bin\llmproxy.mjs serve`
  # 的默认值一致）。改这里会切到另一套账号与汇聚点配置。
  [string]$DataDir = '',

  # log 动作显示行数
  [int]$Lines = 40
)

$ErrorActionPreference = 'Stop'

# ── 路径 ──────────────────────────────────────────────────────────────────────
# $PSScriptRoot = <repo>\scripts\service → 仓库根在上两级

$ServiceDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent (Split-Path -Parent $ServiceDir)
$Runner = Join-Path $ServiceDir 'llmproxy-service.cmd'
$TrayScript = Join-Path $ServiceDir 'tray.ps1'
if ($StartupDir -eq '') { $StartupDir = [Environment]::GetFolderPath('Startup') }
$ShortcutPath = Join-Path $StartupDir 'llmproxy.lnk'

# 数据目录必须与用户实际在用的那个一致。留空即与 `node bin\llmproxy.mjs serve`
# 的默认值相同，避免「服务显示的是另一套配置」这种假性数据丢失。
if ($DataDir -eq '') { $DataDir = Join-Path $env:USERPROFILE '.llmproxy' }

# 日志跟着数据目录走，与命令行运行时的位置一致（同一个档、同一处）。
# 不在仓库里另造 logs\ —— 那会让「数据在哪」和「日志在哪」分裂成两回事。
$LogDir = $DataDir
$LogFile = Join-Path $LogDir 'serve.log'
$TrayPidFile = Join-Path $LogDir 'tray.pid'

# ── 输出 ──────────────────────────────────────────────────────────────────────

function Write-Step($message) { Write-Host "  $message" -ForegroundColor Cyan }
function Write-Ok($message) { Write-Host "  OK  $message" -ForegroundColor Green }
function Write-Note($message) { Write-Host "  !   $message" -ForegroundColor Yellow }
function Write-Bad($message) { Write-Host "  X   $message" -ForegroundColor Red }

# ── 端口与进程 ────────────────────────────────────────────────────────────────

# 监听指定端口的进程 ID；没有则 $null。
# 只认 LISTENING：Windows 上常见「进程已退出但句柄没回收」的僵尸记录。
function Get-ListenerPid([int]$port) {
  $pattern = ":$port\s+.*LISTENING\s+(\d+)$"
  foreach ($line in (netstat -ano | Select-String -Pattern ":$port\s")) {
    if ("$line" -match $pattern) { return [int]$Matches[1] }
  }
  return $null
}

function Test-Alive([int]$processId) {
  return ($null -ne (Get-Process -Id $processId -ErrorAction SilentlyContinue))
}

# 端口上的服务是否真的在响应 HTTP。
#
# 为什么不只靠 `Get-Process`：受限环境下（沙箱、另一个用户的进程）
# `Get-Process -Id` 会因权限返回空，于是「进程还在」被误判成「僵尸监听」，
# 结果是 restart 报告 stale、不杀进程，随后新实例抢不到端口而启动失败。
# 实测踩过：18900 明明返回 200，manage.ps1 却报 stale listener。
#
# 为什么用 WebClient 而不用 HttpClient：Windows PowerShell 5.1 需要先
# `Add-Type -AssemblyName System.Net.Http` 才能解析 HttpClient 类型，
# 而本脚本没有加载它——实测报「Unable to find type [System.Net.Http.HttpClient]」，
# 于是这个函数永远返回 false，判活完全失效。WebClient 是 5.1 自带的，无需加载。
function Test-HttpAlive([int]$port, [int]$timeoutMs = 2000) {
  try {
    $client = New-Object System.Net.WebClient
    try {
      $client.Headers.Add('User-Agent', 'llmproxy-manage')
      # 阻塞读取一个字节，确认服务真的在应答而不是只占着端口
      $bytes = $client.DownloadData("http://127.0.0.1:$port/healthz")
      return ($null -ne $bytes -and $bytes.Length -gt 0)
    } finally {
      $client.Dispose()
    }
  } catch {
    return $false
  }
}

# 代理是否真的在跑（有监听且进程还活着）。
function Test-ServiceUp([int]$port) {
  $processId = Get-ListenerPid $port
  if ($null -eq $processId) { return $false }
  return (Test-Alive $processId)
}

function Wait-ServiceUp([int]$port, [int]$seconds = 45) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-ServiceUp $port) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# 从日志里读出「正在跑的实例用的是哪个数据目录」。
#
# 运行器每次启动都会记 `data dir : <路径>`。日志可能有两个：
# 默认的 serve.log，以及它被占用时的 serve-alt.log（上一个实例仍持有文件时，
# 新实例只能回落到备用名）。所以两个都要看，取**最近被写过**的那一个里的
# 最后一条记录。
#
# 返回 $null 表示读不到（没日志、或全被别的进程锁着）。
function Get-RunningDataDir {
  $candidates = @(
    (Join-Path $LogDir 'serve.log'),
    (Join-Path $LogDir 'serve-alt.log')
  )

  $best = $null
  $bestTime = [datetime]::MinValue

  foreach ($file in $candidates) {
    if (-not (Test-Path $file)) { continue }
    try {
      $written = (Get-Item $file).LastWriteTime
      if ($written -lt $bestTime) { continue }

      # 以共享方式打开：正在跑的实例可能仍持有该文件
      $stream = New-Object System.IO.FileStream($file, 'Open', 'Read', 'ReadWrite')
      $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
      $content = $reader.ReadToEnd()
      $reader.Close()
      $stream.Close()
    } catch {
      continue
    }

    $last = $null
    foreach ($line in ($content -split "`r?`n")) {
      if ($line -match '^\s*data dir\s*:\s*(.+?)\s*$') { $last = $Matches[1] }
    }
    if ($null -eq $last) { continue }

    $bestTime = $written
    $best = $last
  }
  return $best
}

# 托盘应用记录的 PID 文件（tray.ps1 启动时写、退出时删）。
function Get-TrayPid {  if (-not (Test-Path $TrayPidFile)) { return $null }
  $raw = (Get-Content $TrayPidFile -Raw -ErrorAction SilentlyContinue)
  if ($null -eq $raw) { return $null }
  $value = 0
  if ([int]::TryParse($raw.Trim(), [ref]$value)) { return $value }
  return $null
}

# ── 动作实现 ──────────────────────────────────────────────────────────────────

# 启动托盘应用（隐藏窗口）。托盘自己会把代理拉起来。
function Start-TrayNow {
  if (-not (Test-Path $TrayScript)) { Write-Bad "missing $TrayScript"; return $false }

  $existing = Get-TrayPid
  if ($null -ne $existing -and (Test-Alive $existing)) {
    Write-Note "tray already running (pid $existing)"
    return $true
  }

  Write-Step "launching tray ..."
  Start-Process -FilePath 'powershell.exe' `
    -ArgumentList '-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-File', "`"$TrayScript`"", '-Port', "$Port", '-DataDir', "`"$DataDir`"" `
    -WindowStyle Hidden | Out-Null

  # 托盘起来后会自己拉起服务；等端口就绪即可
  if (Wait-ServiceUp $Port 45) {
    Write-Ok "listening on http://127.0.0.1:$Port/"
    return $true
  }
  Write-Bad "not listening after 45s - see $LogFile"
  return $false
}

function Stop-ServiceNow {
  $processId = Get-ListenerPid $Port
  if ($null -eq $processId) { Write-Note "nothing is listening on $Port"; return $true }

  # 判活优先用 HTTP：它不受「能不能读进程信息」的权限影响。
  $httpAlive = Test-HttpAlive $Port
  if (-not (Test-Alive $processId) -and -not $httpAlive) {
    Write-Note "stale listener on $Port (pid $processId is gone, no HTTP response)"
    return $true
  }

  Write-Step "stopping pid $processId ..."
  $failure = $null
  try {
    Stop-Process -Id $processId -Force -ErrorAction Stop
  } catch {
    $failure = $_.Exception.Message
  }

  if ($failure -ne $null) {
    Write-Bad "cannot stop pid $processId : $failure"
    Write-Host ''

    # 权限不足是最常见的原因，而且最容易被误读成「服务坏了」——给出具体操作。
    # `Stop-Process` 在无权访问时会报「Cannot find a process with that id」，
    # 措辞像「进程不存在」，其实是权限不足——所以两种都要提示。
    if ($failure -match 'denied|拒绝访问|Access is denied|Cannot find a process') {
      Write-Note "this shell cannot stop pid $processId (permission denied, or the"
      Write-Note "process belongs to another user / runs elevated)."
      Write-Host ''
      Write-Step "do one of these:"
      Write-Step "  1. right-click the tray icon and choose 退出托盘 (it owns the process)"
      Write-Step "  2. run in an elevated terminal:  taskkill /PID $processId /T /F"
      Write-Step "  3. in Task Manager: find Node.js (PID $processId) and end the task"
      Write-Host ''
      Write-Note "the running instance is OLD code until it is actually stopped."
    } elseif ($httpAlive) {
      Write-Note "the service on $Port is still answering on HTTP."
    }
    return $false
  }

  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and (Test-ServiceUp $Port)) { Start-Sleep -Milliseconds 300 }

  if (Test-ServiceUp $Port) {
    # 进程没了但端口还没释放：Windows 上端口回收可能滞后几秒，不算失败。
    Write-Note "pid $processId is stopped; port $Port is still closing (may take a few seconds)"
  } else {
    Write-Ok "stopped"
  }
  return $true
}

function Invoke-Install {
  if (-not (Test-Path $TrayScript)) { Write-Bad "missing $TrayScript"; return 1 }

  Write-Step "creating autostart shortcut ..."

  # 自启落地为启动文件夹里的 .lnk，指向托盘应用。
  #
  # 不用计划任务：Register-ScheduledTask / schtasks 都依赖 CIM/RPC，
  # 在受限环境会「拒绝访问」；启动文件夹只是文件操作，任何环境都能用，
  # 也不需要管理员权限。
  #
  # 不用 .vbs：VBScript 已被微软标记废弃，Windows Script Host 常被策略禁用
  # （实测报「加载设置失败（拒绝访问）」）。
  try {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    # 端口与数据目录都写进参数：快捷方式登录时没有继承任何环境变量，
    # 不显式传就会退回脚本内默认值，可能指向另一套配置。
    $shortcut.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass ' +
      "-File `"$TrayScript`" -Port $Port -DataDir `"$DataDir`""
    # 7 = 最小化；配合 -WindowStyle Hidden，登录时不闪窗口
    $shortcut.WindowStyle = 7
    $shortcut.WorkingDirectory = $RepoRoot
    $shortcut.Description = 'llmproxy - 本地 LLM 汇聚代理（托盘）'
    $shortcut.IconLocation = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe,0"
    $shortcut.Save()
  } catch {
    Write-Bad "cannot create the shortcut: $($_.Exception.Message)"
    return 1
  }

  if (-not (Test-Path $ShortcutPath)) {
    Write-Bad "shortcut was not created: $ShortcutPath"
    return 1
  }

  Write-Ok "autostart enabled"
  Write-Step "shortcut: $ShortcutPath"
  Write-Step "log: $LogFile"
  Write-Step "start now: powershell -File scripts/service/manage.ps1 start"
  Write-Note "it runs at sign-in (not before). That is what a tray app needs."
  return 0
}

function Invoke-Uninstall {
  Write-Step "removing autostart shortcut ..."
  if (-not (Test-Path $ShortcutPath)) {
    Write-Note "not installed: $ShortcutPath does not exist"
  } else {
    try {
      Remove-Item $ShortcutPath -Force
      Write-Ok "autostart disabled"
    } catch {
      Write-Bad "cannot remove the shortcut: $($_.Exception.Message)"
      return 1
    }
  }
  Write-Note "the running instance (if any) is untouched - use 'stop' for that"
  return 0
}

function Invoke-Status {
  # 数据目录放最前面：它是「页面显示的是哪套配置」的唯一答案，
  # 也是唯一容易搞错、且症状酷似「配置丢了」的东西。
  $exists = Test-Path $DataDir
  Write-Step "data dir: $DataDir ($(if ($exists) { 'exists' } else { 'MISSING' }))"
  if ($exists) {
    $settingsPath = Join-Path $DataDir 'settings.json'
    if (Test-Path $settingsPath) {
      try {
        $settings = Get-Content $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $ids = @($settings.aggregates | ForEach-Object { $_.id })
        Write-Step "aggregates: $(if ($ids.Count -gt 0) { $ids -join ', ' } else { '(none)' })"
      } catch {
        Write-Note "cannot parse settings.json: $($_.Exception.Message)"
      }
    }
  }

  # 正在跑的实例到底用的哪个数据目录？日志每行都记了，比对一下。
  # 不一致时页面显示的是**另一套**配置，症状酷似「我的配置全丢了」。
  $runningDataDir = Get-RunningDataDir
  if ($null -ne $runningDataDir) {
    Write-Step "running with: $runningDataDir"
    if ($runningDataDir.TrimEnd('\') -ne $DataDir.TrimEnd('\')) {
      Write-Bad "MISMATCH: the service is using a different data directory"
      Write-Note "the page shows that other profile, not '$DataDir'"
      Write-Note "stop it and start again so both point at the same place"
    }
  }

  $processId = Get-ListenerPid $Port
  if ($null -eq $processId) {
    Write-Note "not running (nothing listening on $Port)"
  } elseif (-not (Test-Alive $processId)) {
    Write-Note "stale listener on $Port (pid $processId is gone)"
  } else {
    $process = Get-Process -Id $processId
    $memory = [math]::Round($process.WorkingSet64 / 1MB, 1)
    Write-Ok "service running - pid $processId, $memory MB"
    Write-Step "url: http://127.0.0.1:$Port/"
  }

  $trayPid = Get-TrayPid
  if ($null -ne $trayPid -and (Test-Alive $trayPid)) {
    Write-Step "tray: running (pid $trayPid)"
  } else {
    Write-Note "tray: not running"
  }

  if (Test-Path $ShortcutPath) {
    Write-Step "autostart: enabled ($ShortcutPath)"
  } else {
    Write-Note "autostart: not installed"
  }

  if (Test-Path $LogFile) {
    $size = [math]::Round((Get-Item $LogFile).Length / 1KB, 1)
    Write-Step "log: $LogFile ($size KB, updated $((Get-Item $LogFile).LastWriteTime))"
  } else {
    Write-Note "no log yet: $LogFile"
  }
  return 0
}

function Invoke-Log {
  if (-not (Test-Path $LogFile)) { Write-Note "no log yet: $LogFile"; return 1 }
  Write-Step "last $Lines lines of $LogFile"
  Write-Host ''
  # 必须用 Write-Host 而不是直接输出：调用方是 `exit (Invoke-Log)`，
  # 成功流上的内容会被 exit 的表达式求值吞掉（实测只剩标题、正文全丢）。
  # 顺带显式指定 UTF8——日志是 UTF-8，5.1 默认按 ANSI 读会乱码。
  Get-Content $LogFile -Tail $Lines -Encoding UTF8 | ForEach-Object { Write-Host "  $_" }
  return 0
}

switch ($Action) {
  'install' { exit (Invoke-Install) }
  'uninstall' { exit (Invoke-Uninstall) }
  'start' { exit $(if (Start-TrayNow) { 0 } else { 1 }) }
  'stop' { exit $(if (Stop-ServiceNow) { 0 } else { 1 }) }
  'restart' {
    # 停不掉就别往下走：旧实例还占着端口，接着启动只会立刻失败，
    # 而输出「not listening」会让人误以为是新实例起不来。
    if (-not (Stop-ServiceNow)) {
      Write-Host ''
      Write-Bad "restart aborted: the old instance is still running, and it is OLD code."
      exit 1
    }
    Start-Sleep -Milliseconds 800
    exit $(if (Start-TrayNow) { 0 } else { 1 })
  }
  'status' { exit (Invoke-Status) }
  'log' { exit (Invoke-Log) }
}

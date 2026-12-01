# llmproxy 托盘应用
#
# 系统托盘里的一个小图标，右键菜单可以：打开配置页、启动/停止/重启代理、
# 看日志、开关开机自启、退出。
#
# 为什么用 PowerShell + WinForms 而不是别的：
#   - Windows 自带 .NET Framework，不需要装任何东西（零依赖是这项目的原则）
#   - NotifyIcon 能提供真正的托盘菜单
#   - 图标在运行时用 GDI+ 画出来，不用附带 .ico 文件（绿=运行中，红=已停止）
#
# 兼容性：目标 Windows PowerShell 5.1（永远存在），所以**不用** 7.x 才有的
# 语法（??、三元、-Parallel）。中文注释要求本文件存成 UTF-8 **带 BOM**，
# 否则 5.1 会按 ANSI 解释，中文全变乱码。

[CmdletBinding()]
param(
  [int]$Port = 18900,

  # 数据目录。留空则用 `%USERPROFILE%\.llmproxy`——与直接运行
  # `node bin\llmproxy.mjs serve`（不设 LLMPROXY_DATA）时的默认值一致。
  #
  # 这里曾经硬编码成仓库内的 .data，结果是：托盘显示的是另一个数据档，
  # 用户看到「我的配置全不见了，还多了一堆我没建的东西」。
  # 数据目录必须是**用户实际在用的那一个**。
  [string]$DataDir = '',

  # 测试用：不自动拉起服务，只显示托盘
  [switch]$NoAutoStart
)

$ErrorActionPreference = 'Stop'

# 隐藏自己的控制台窗口。
# 由计划任务以 `powershell -WindowStyle Hidden` 拉起时本来就没有可见窗口，
# 但直接双击 .ps1 或从终端启动时会有一个，这里一并收起来。
try {
  $sig = '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'
  $sig += '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);'
  $win = Add-Type -MemberDefinition $sig -Name 'Win' -Namespace 'Native' -PassThru
  $handle = $win::GetConsoleWindow()
  if ($handle -ne [IntPtr]::Zero) { $win::ShowWindow($handle, 0) | Out-Null }
} catch {
  # 拿不到控制台句柄不影响功能（例如已经隐藏了）
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# ── 路径 ──────────────────────────────────────────────────────────────────────
#
# $PSScriptRoot = <repo>\scripts\service

$ServiceDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent (Split-Path -Parent $ServiceDir)
$Runner = Join-Path $ServiceDir 'llmproxy-service.cmd'
$TrayScript = Join-Path $ServiceDir 'tray.ps1'

# 数据目录先定，日志跟着它走：和命令行运行时的位置保持一致。
#
# 命令行跑 `node bin\llmproxy.mjs serve` 时，凭据、settings、checkin 都在
# 数据目录里，输出打在控制台。后台运行时没有控制台，就把输出写回**同一个
# 目录**的 serve.log ——而不是在仓库里另造一个 logs\。
# 这样「数据在哪、日志就在哪」，也不会出现两处日志各说各话。
if ($DataDir -eq '') { $DataDir = Join-Path $env:USERPROFILE '.llmproxy' }
$LogDir = $DataDir
$LogFile = Join-Path $LogDir 'serve.log'
$TrayPidFile = Join-Path $LogDir 'tray.pid'
$Url = "http://127.0.0.1:$Port/"

# 把端口与数据目录**通过环境变量传给子进程**。
#
# llmproxy-service.cmd 里是「环境变量优先，否则用默认值」。如果不显式设置，
# 托盘用 `-Port 18950` 而运行器仍会起在 18900 —— 托盘监视 A、服务跑在 B，
# 表现为「图标一直红色，但网页能打开」。这里把两者绑成一件事。
$env:LLMPROXY_PORT = "$Port"
$env:LLMPROXY_DATA = $DataDir

# ── 端口与进程 ────────────────────────────────────────────────────────────────

# 找出监听指定端口的进程 ID；没有则返回 $null。
# 只认 LISTENING：Windows 上常见「进程已退出但句柄没回收」的僵尸记录。
function Get-ListenerPid([int]$port) {
  $pattern = ":$port\s+.*LISTENING\s+(\d+)$"
  foreach ($line in (netstat -ano | Select-String -Pattern ":$port\s")) {
    if ("$line" -match $pattern) { return [int]$Matches[1] }
  }
  return $null
}

function Test-ServiceUp([int]$port) {
  $processId = Get-ListenerPid $port
  if ($null -eq $processId) { return $false }
  # 有监听但进程没了 = 僵尸记录，不算在跑
  return ($null -ne (Get-Process -Id $processId -ErrorAction SilentlyContinue))
}

# ── 图标 ──────────────────────────────────────────────────────────────────────
#
# 运行时画一个 32x32 圆角圆点，中间写 LP。绿=运行中，灰=已停止。
# 这样不用附带 .ico 二进制文件，也不会在不同缩放下模糊。

function New-StateIcon([System.Drawing.Color]$color) {
  $size = 32
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $graphics = [System.Drawing.Graphics]::FromImage($bmp)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

  $brush = New-Object System.Drawing.SolidBrush $color
  $graphics.FillEllipse($brush, 0, 0, $size - 1, $size - 1)

  $font = New-Object System.Drawing.Font `
    'Segoe UI', 11, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $format = New-Object System.Drawing.StringFormat
  $format.Alignment = [System.Drawing.StringAlignment]::Center
  $format.LineAlignment = [System.Drawing.StringAlignment]::Center
  $rect = New-Object System.Drawing.RectangleF 0, 0, $size, $size
  $graphics.DrawString('LP', $font, [System.Drawing.Brushes]::White, $rect, $format)

  $hIcon = $bmp.GetHicon()
  $icon = [System.Drawing.Icon]::FromHandle($hIcon)

  $brush.Dispose()
  $font.Dispose()
  $format.Dispose()
  $graphics.Dispose()
  $bmp.Dispose()
  return $icon
}

$iconUp = New-StateIcon ([System.Drawing.Color]::FromArgb(34, 197, 94))
$iconDown = New-StateIcon ([System.Drawing.Color]::FromArgb(120, 120, 130))

# ── 服务控制 ──────────────────────────────────────────────────────────────────

# 启动代理（隐藏窗口）。已在跑就什么都不做。
function Start-ServiceIfNeeded {
  if (Test-ServiceUp $Port) { return $true }
  if (-not (Test-Path $Runner)) {
    [System.Windows.Forms.MessageBox]::Show("找不到运行器：`n$Runner", 'llmproxy') | Out-Null
    return $false
  }

  # 直接拉起 cmd（-WindowStyle Hidden 让它不显示窗口）。
  # 不用 WScript.Shell + .vbs：VBScript 已被微软标记为废弃，
  # 且部分机器上 Windows Script Host 会被策略禁用（报「加载设置失败」）。
  Start-Process -FilePath 'cmd.exe' `
    -ArgumentList '/c', "`"$Runner`"" `
    -WindowStyle Hidden | Out-Null

  # 最多等 40 秒（首次启动要加载 13 个渠道）
  $deadline = (Get-Date).AddSeconds(40)
  while ((Get-Date) -lt $deadline) {
    if (Test-ServiceUp $Port) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# 停止监听该端口的进程。
function Stop-ServiceIfRunning {
  $processId = Get-ListenerPid $Port
  if ($null -eq $processId) { return $true }
  if ($null -eq (Get-Process -Id $processId -ErrorAction SilentlyContinue)) { return $true }
  try {
    Stop-Process -Id $processId -Force -ErrorAction Stop
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "无法停止进程 $processId：`n$($_.Exception.Message)", 'llmproxy') | Out-Null
    return $false
  }
  # 等端口释放
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and (Test-ServiceUp $Port)) { Start-Sleep -Milliseconds 300 }
  return $true
}

# ── 开机自启（启动文件夹里的快捷方式）────────────────────────────────────────
#
# 自启落地成 `%APPDATA%\...\Startup\llmproxy.lnk`，指向托盘应用本身。
#
# 为什么不用计划任务：`Register-ScheduledTask` 与 `schtasks` 都依赖 CIM/RPC，
# 在受限环境（沙箱、组策略收紧的机器）会直接「拒绝访问」；而启动文件夹只是
# 文件系统操作，永远可用，也不需要管理员权限。
#
# 为什么不用 .vbs 启动：VBScript 已被微软标记废弃，且 Windows Script Host
# 常被策略禁用——实测报「加载设置失败（拒绝访问）」。
#
# 代价：自启发生在**登录后**而不是开机瞬间。对一个桌面托盘应用来说这是对的。

$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'llmproxy.lnk'

# 自启是否已启用。
function Test-Autostart {
  return (Test-Path $ShortcutPath)
}

function Enable-Autostart {
  if (-not (Test-Path $TrayScript)) {
    [System.Windows.Forms.MessageBox]::Show("找不到 $TrayScript", 'llmproxy') | Out-Null
    return $false
  }
  try {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    # 直接调用 Windows PowerShell 5.1 的绝对路径：PATH 里可能没有 powershell
    $shortcut.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    $shortcut.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass ' +
      "-File `"$TrayScript`" -Port $Port"
    # 7 = 最小化；配合 -WindowStyle Hidden，登录时不会闪窗口
    $shortcut.WindowStyle = 7
    $shortcut.WorkingDirectory = $RepoRoot
    $shortcut.Description = 'llmproxy - 本地 LLM 汇聚代理（托盘）'
    $shortcut.IconLocation = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe,0"
    $shortcut.Save()
    return $true
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "创建开机自启快捷方式失败：`n$($_.Exception.Message)", 'llmproxy') | Out-Null
    return $false
  }
}

function Disable-Autostart {
  try {
    if (Test-Path $ShortcutPath) { Remove-Item $ShortcutPath -Force }
    return $true
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "删除开机自启快捷方式失败：`n$($_.Exception.Message)", 'llmproxy') | Out-Null
    return $false
  }
}

# ── 托盘 ──────────────────────────────────────────────────────────────────────

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $iconDown
$notify.Text = 'llmproxy - 已停止'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$itemOpen = New-Object System.Windows.Forms.ToolStripMenuItem '打开配置页'
$itemOpen.Font = New-Object System.Drawing.Font $itemOpen.Font, ([System.Drawing.FontStyle]::Bold)
$itemOpen.add_Click({
  if (-not (Test-ServiceUp $Port)) {
    [System.Windows.Forms.MessageBox]::Show('代理没有运行，先点「启动」。', 'llmproxy') | Out-Null
    return
  }
  Start-Process $Url
})
$menu.Items.Add($itemOpen) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemStart = New-Object System.Windows.Forms.ToolStripMenuItem '启动'
$itemStart.add_Click({
  $script:notify.Text = 'llmproxy - 启动中…'
  if (Start-ServiceIfNeeded) {
    $script:notify.ShowBalloonTip(3000, 'llmproxy', "已启动：$Url", 'Info')
  } else {
    $script:notify.ShowBalloonTip(5000, 'llmproxy', '启动失败，详见数据目录里的 serve.log', 'Error')
  }
  Update-TrayState
})
$menu.Items.Add($itemStart) | Out-Null

$itemStop = New-Object System.Windows.Forms.ToolStripMenuItem '停止'
$itemStop.add_Click({
  if (Stop-ServiceIfRunning) {
    $script:notify.ShowBalloonTip(2000, 'llmproxy', '已停止', 'Info')
  }
  Update-TrayState
})
$menu.Items.Add($itemStop) | Out-Null

$itemRestart = New-Object System.Windows.Forms.ToolStripMenuItem '重启'
$itemRestart.add_Click({
  $script:notify.ShowBalloonTip(2000, 'llmproxy', '正在重启…', 'Info')
  [void](Stop-ServiceIfRunning)
  Start-Sleep -Milliseconds 500
  if (Start-ServiceIfNeeded) {
    $script:notify.ShowBalloonTip(3000, 'llmproxy', "已重启：$Url", 'Info')
  } else {
    $script:notify.ShowBalloonTip(5000, 'llmproxy', '重启失败，详见日志', 'Error')
  }
  Update-TrayState
})
$menu.Items.Add($itemRestart) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemLog = New-Object System.Windows.Forms.ToolStripMenuItem '查看日志'
$itemLog.add_Click({
  if (-not (Test-Path $LogFile)) {
    [System.Windows.Forms.MessageBox]::Show("还没有日志：`n$LogFile", 'llmproxy') | Out-Null
    return
  }
  # 用记事本打开；文件可能正被写入，但记事本按只读方式打开足够看
  Start-Process notepad.exe -ArgumentList "`"$LogFile`""
})
$menu.Items.Add($itemLog) | Out-Null

# 日志就在数据目录里，所以只留一个「打开数据目录」即可——
# 两个菜单项指向同一个文件夹只会让人怀疑是不是还有别的地方。
$itemDataDir = New-Object System.Windows.Forms.ToolStripMenuItem '打开数据目录（含日志）'
$itemDataDir.add_Click({ Start-Process explorer.exe -ArgumentList "`"$DataDir`"" })
$menu.Items.Add($itemDataDir) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemAutostart = New-Object System.Windows.Forms.ToolStripMenuItem '开机自启'
$itemAutostart.CheckOnClick = $false
$itemAutostart.add_Click({
  if (Test-Autostart) {
    if (Disable-Autostart) {
      $script:notify.ShowBalloonTip(2000, 'llmproxy', '已关闭开机自启', 'Info')
    }
  } else {
    if (Enable-Autostart) {
      $script:notify.ShowBalloonTip(2000, 'llmproxy', '已开启开机自启（登录后自动运行）', 'Info')
    }
  }
  Update-TrayState
})
$menu.Items.Add($itemAutostart) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemExit = New-Object System.Windows.Forms.ToolStripMenuItem '退出托盘'
$itemExit.add_Click({
  # 退出托盘要不要连服务一起停？问一次。
  #
  # 之前是「静默不停」——理由是代理是独立进程。但实际用起来很困惑：
  # 用户点了「退出」却发现 18900 端口还被占着，服务悄悄留在后台。
  # 托盘本来就是这东西的控制器，退出时该给个明确的选择。
  if (Test-ServiceUp $Port) {
    $answer = [System.Windows.Forms.MessageBox]::Show(
      "代理仍在运行（:$Port）。`n`n要一起停止吗？`n`n「是」= 停止代理并退出`n「否」= 只在后台保留代理，退出图标",
      'llmproxy',
      [System.Windows.Forms.MessageBoxButtons]::YesNoCancel,
      [System.Windows.Forms.MessageBoxIcon]::Question)

    if ($answer -eq [System.Windows.Forms.DialogResult]::Cancel) { return }
    if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) { [void](Stop-ServiceIfRunning) }
  }

  $script:notify.Visible = $false
  $script:notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
$menu.Items.Add($itemExit) | Out-Null

$notify.ContextMenuStrip = $menu

# 双击图标 = 打开配置页
$notify.add_DoubleClick({
  if (Test-ServiceUp $Port) { Start-Process $Url }
})

# ── 状态刷新 ──────────────────────────────────────────────────────────────────

# 把当前状态映射到图标、提示文字与菜单可用性。
function Update-TrayState {
  $up = Test-ServiceUp $Port
  $autostart = Test-Autostart

  if ($up) {
    $script:notify.Icon = $script:iconUp
    $script:notify.Text = "llmproxy - 运行中 (:${Port})"
  } else {
    $script:notify.Icon = $script:iconDown
    $script:notify.Text = 'llmproxy - 已停止'
  }

  $script:itemStart.Enabled = -not $up
  $script:itemStop.Enabled = $up
  $script:itemOpen.Enabled = $up
  $script:itemAutostart.Checked = $autostart
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 4000
$timer.add_Tick({ Update-TrayState })
$timer.Start()

# 记录自己的 PID，供 manage.ps1 的 status / 排查使用。
# 托盘进程是隐藏窗口的 powershell，没有 PID 文件就只能靠遍历进程命令行去找，
# 而读命令行需要 WMI 权限（在受限环境下会被拒）。
try {
  if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
  Set-Content -Path $TrayPidFile -Value $PID -Encoding ASCII -Force
} catch {
  # 写不了 PID 文件不影响托盘本身
}

# 退出时清理 PID 文件
$script:cleanup = {
  try { if (Test-Path $TrayPidFile) { Remove-Item $TrayPidFile -Force -ErrorAction SilentlyContinue } } catch { }
}
Register-EngineEvent -SourceIdentifier PowerShell.Exiting -Action $script:cleanup | Out-Null

# ── 启动 ──────────────────────────────────────────────────────────────────────

Update-TrayState

# 托盘一起来就把服务拉起来；已在跑则什么都不做。
# -NoAutoStart 只用于单独观察托盘（测试），正常启动不走这条分支。
if (-not $NoAutoStart) {
  if (-not (Test-ServiceUp $Port)) {
    if (Start-ServiceIfNeeded) {
      $notify.ShowBalloonTip(3000, 'llmproxy', "已启动：$Url", 'Info')
    } else {
      $notify.ShowBalloonTip(5000, 'llmproxy', '启动失败，详见数据目录里的 serve.log', 'Error')
    }
  }
}

Update-TrayState

# ApplicationContext 提供消息循环；没有它托盘事件不会被处理
$context = New-Object System.Windows.Forms.ApplicationContext
[System.Windows.Forms.Application]::Run($context)

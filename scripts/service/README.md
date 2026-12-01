# 开机自启与托盘

llmproxy 的两个便利设施：**系统托盘图标**（日常用）和**开机自启**（装一次）。

## 快速开始

**双击** `scripts\service\install-autostart.cmd`，或在终端里：

```bat
cd D:\Code\LLMProxy
scripts\service\llmproxy.cmd install
scripts\service\llmproxy.cmd start
```

装好后，托盘里会出现一个 **LP** 圆形图标：

- 绿色 = 代理在跑
- 灰色 = 已停止

> **为什么用 `.cmd` 而不是直接跑 `.ps1`**
>
> 直接 `powershell -File manage.ps1` 在某些机器上会被执行策略拦住：
>
> ```
> 未对文件 manage.ps1 进行数字签名。无法在当前系统上运行该脚本。
> ```
>
> 即使 `Get-ExecutionPolicy` 显示 `RemoteSigned`（本该允许本地脚本），
> AppLocker / WDAC 之类的企业策略仍可能更严格。`llmproxy.cmd` 已经把
> `-ExecutionPolicy Bypass` 带上了——它只影响那一次调用，不修改系统设置。
>
> 自启生成的快捷方式同样带了这个参数，所以登录时不会被拦。

## 托盘菜单

右键图标：

```
打开配置页          ← 也可双击图标
──────────────────
启动 / 停止 / 重启
──────────────────
查看日志             ← 记事本打开 <数据目录>\serve.log
打开数据目录（含日志）
──────────────────
✓ 开机自启           ← 点一下切换
──────────────────
退出托盘             ← 只关图标，不停服务
```

> 「退出托盘」**不会**停止代理。代理是独立进程，关掉图标不该让你正在用的服务中断。
> 要停服务请点「停止」。

## 命令行

```bat
scripts\service\llmproxy.cmd <动作> [-Port 18900]
```

| 动作 | 作用 |
|---|---|
| `install` | 装开机自启（启动文件夹里的 `.lnk`） |
| `uninstall` | 取消开机自启（不影响正在跑的实例） |
| `start` | 启动托盘 + 代理（隐藏窗口） |
| `stop` | 停止代理 |
| `restart` | 重启代理 |
| `status` | 服务 / 托盘 / 自启 / 日志 各自状态 |
| `log` | 打印最后 40 行日志（`-Lines N` 改行数） |

不给动作时默认显示 `status`。`-Port` 默认 18900，必须与运行中的实例一致。

## 数据目录（最容易搞错的一项）

服务必须指向**你实际在用的那个数据目录**，否则页面会显示另一套账号与汇聚点，
看起来就像「我的配置全丢了，还多了一堆我没建的东西」。

默认值与直接运行 `node bin\llmproxy.mjs serve` 相同：

```
%USERPROFILE%\.llmproxy
```

`status` 会把两件事都打出来，方便对照：

```
data dir:     C:\Users\你\.llmproxy (exists)
aggregates:   deepseek-flash, glm, glm-flash
running with: C:\Users\你\.llmproxy
```

若两者不一致会醒目报错：

```
X   MISMATCH: the service is using a different data directory
!   the page shows that other profile, not '...'
```

切换数据目录：

```bat
scripts\service\llmproxy.cmd start -DataDir "D:\Code\LLMProxy\.data"
```

> 仓库里的 `.data\` 是开发/测试用的档，`~\.llmproxy\` 才是默认档。
> 两者内容不同，混用会看到完全不同的配置。

## 日志

**日志就在数据目录里**，和命令行运行时完全一致：

```
<数据目录>\serve.log        当前日志
<数据目录>\serve.log.1      上一次（超过 20 MB 时轮转）
<数据目录>\serve.log.2      上上次
<数据目录>\serve-alt.log    主日志被占用时的备用名（见下）
<数据目录>\tray.pid         托盘进程的 PID
```

数据目录默认是 `%USERPROFILE%\.llmproxy`，所以正常情况下：

```
C:\Users\你\.llmproxy\serve.log
```

> 服务**不再**在仓库里创建 `logs\`。凭据、settings、签到状态、日志都在数据目录
> 一处——「数据在哪、日志就在哪」。两处分家会让你读错日志：明明页面显示的是
> A 档，日志却是 B 档写的，排查时极易被误导。

日志头三行会自报身份，出问题时先看它：

```
============================================================
[周二 2026/12/01 15:12:55.36] starting llmproxy
  data dir : D:\Code\LLMProxy\.data
  port     : 18963
  log file : D:\Code\LLMProxy\.data\serve.log
============================================================
```

**日志被占用时会发生什么**

Windows 上 cmd 的 `>>` 重定向会锁住文件。若上一个实例还在跑（它持有
`serve.log`），新实例的每一次重定向都会失败——包括那句「端口已被占用」，
于是它**静默退出，日志里什么都没有**。

运行器的处理：启动时先探测能否写 `serve.log`，不能就自动改用
`serve-alt.log`（同一目录），再不能就用 `%TEMP%\serve.log`。
`status` 会同时看前两个文件，取最近写入的那条来判断实际在用的数据目录。

日志是 **UTF-8**。用记事本或 `Get-Content -Encoding UTF8` 看都正常；
如果你在 Windows PowerShell 5.1 里直接 `Get-Content`，中文会显示成乱码——
那是 5.1 默认按 ANSI 读文件，加 `-Encoding UTF8` 就好。

轮转发生在**启动时**：文件超过 20 MB 就把旧的重命名。所以长期不重启会持续追加，
需要控制体积时点一次「重启」即可（重启会触发轮转检查）。

## 三个刻意的设计选择

### 1. 自启用「启动文件夹」而不是计划任务

`Register-ScheduledTask` 和 `schtasks` 都依赖 CIM/RPC 通道，在受限环境
（组策略收紧的机器、沙箱）会直接报「拒绝访问」。启动文件夹只是文件系统操作，
任何环境都能用，也不需要管理员权限。

**代价**：自启发生在**登录后**，不是开机瞬间。对一个桌面托盘应用来说这是对的。

装的是一个 `.lnk`：

```
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\llmproxy.lnk
```

想手动取消，直接删掉这个快捷方式也行。

### 2. 不用 `.vbs` 隐藏窗口

最初的实现用 `wscript.exe` + VBS 启动（经典做法），但在本机实测报：

```
Windows Script Host
加载设置失败。（拒绝访问。）
```

原因是 **VBScript 已被微软标记为废弃**，Windows Script Host 在不少机器上
被安全策略禁用。改用 `powershell.exe -WindowStyle Hidden` 直接启动，
脚本内部再调一次 `ShowWindow(GetConsoleWindow(), 0)` 兜底。

### 3. 端口固定，不自动顺延

`start.bat`（前台版）在端口被占用时会自动换到 18901、18902……。
后台服务**不做**这件事：端口一换，客户端配的地址就全废了，而且你会得到
两个同时在跑的实例。

后台运行器的行为是：端口被占用 → 记一行日志 → 退出。

## 文件

| 文件 | 作用 |
|---|---|
| `llmproxy.cmd` | **入口**：带上 `-ExecutionPolicy Bypass` 调 `manage.ps1` |
| `install-autostart.cmd` | 双击即装自启并启动 |
| `tray.cmd` | 只启动托盘（快捷方式被手删后可用来恢复） |
| `tray.ps1` | 托盘应用本体（WinForms NotifyIcon） |
| `llmproxy-service.cmd` | 后台运行器：设环境变量、重定向日志、防重复启动 |
| `manage.ps1` | 命令行管理（安装/卸载/启停/状态/日志） |

`.ps1` 必须保持 **UTF-8 带 BOM**：Windows PowerShell 5.1 读取无 BOM 的
`.ps1` 时按 ANSI 解释，中文注释会变乱码并引发语法错误。用 `edit` 工具改过
这些文件后记得补 BOM：

```powershell
$p = 'scripts\service\tray.ps1'
$t = [System.IO.File]::ReadAllText($p, (New-Object System.Text.UTF8Encoding($false)))
[System.IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($true)))
```

`.cmd` 必须保持 **CRLF 换行**：cmd.exe 用裸 LF 解析批处理时，
`goto`、标签、`findstr` 都会出错（实测踩过）。内容本身是纯 ASCII，
所以不涉及代码页问题。

## 常见问题

**装了自启但重启后没出现托盘**

1. `powershell -File scripts\service\manage.ps1 status` 看 `autostart:` 那行
2. 确认 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\llmproxy.lnk` 存在
3. 手动双击那个 `.lnk`，看是否有报错弹窗

**托盘是红色但网页能打开**

说明服务在跑，但端口对不上。托盘的 `-Port` 必须与运行器一致。
检查 `logs\llmproxy.log` 里 `port :` 那一行。

**想看窗口而不是后台跑**

直接用 `start.bat`（前台版，关窗口即停止）。两者不冲突，但别同时开。

**改了 `tray.ps1` 后托盘没变化**

托盘是新进程才会加载新代码。从菜单「退出托盘」再 `manage.ps1 start`。

# llmproxy — 白嫖模型汇聚代理

把 13 个免费渠道（trae、workbuddy、qoder、lobsterai、minimax…）配成**一张有序的模型列表**，
对外只暴露你自己定义的名字，按轮询调用。带一个配置页。

```bash
node bin/llmproxy.mjs import-credentials --write   # 一次性：导入已登录账号
node bin/llmproxy.mjs serve                        # 起代理 + 配置页
```

打开 `http://127.0.0.1:18900/`，点右上角「设置 API Key」填入 `node bin/llmproxy.mjs key`
显示的值，然后在「汇聚列表」添加条目。

客户端：

```bash
export OPENAI_BASE_URL=http://127.0.0.1:18900/v1
export OPENAI_API_KEY=<node bin/llmproxy.mjs key>
# model 填你在配置页里定义的 ID，例如 fast
```

## 对外接口

一个 BaseUrl、一把 Key，用请求体里的 `model` 选汇聚点。同时支持两种协议：

| 路径 | 协议 | 说明 |
|---|---|---|
| `GET /v1/models` | OpenAI | 模型清单（免鉴权） |
| `POST /v1/chat/completions` | OpenAI Chat Completions | 最通用 |
| `POST /v1/responses` | OpenAI Responses | 新版 SDK、Codex CLI 这类客户端 |

`/v1` 前缀可省略：`/models`、`/chat/completions`、`/responses` 同样可用
（不同客户端对 `base_url` 该不该带 `/v1` 的约定相反）。单模型专用入口
`/agg/<id>/v1/...` 仍然保留。

### Responses API 的支持范围

支持**无状态**子集，足以跑通普通对话与多轮工具会话：

- `input`：字符串，或条目数组（`message` / `function_call` / `function_call_output`）
- `instructions` → system 提示；`developer` 角色等同 `system`
- `tools` 里 `type: "function"` 的工具（扁平结构 `{name, description, parameters}`）
- `max_output_tokens`、`reasoning.effort`、`stream`
- 流式走**具名事件**：`response.created` → `response.output_item.added` →
  `response.output_text.delta` / `response.function_call_arguments.delta` →
  `response.output_item.done` → `response.completed`

**明确不支持**：

| 项 | 原因 |
|---|---|
| `previous_response_id` | 需要服务端保存历史。我们是无状态代理，收了也接不上，直接返回 400 |
| `web_search` / `file_search` / `computer_use` | 这些是 OpenAI 侧的能力，转发不了 |
| `type: "custom"` 自由格式工具 | 暂未实现（后续版本） |

工具调用的往返按 Responses 的 `function_call` / `function_call_output` 条目映射，
所以多轮工具会话可以接续——**历史要由客户端放在 `input` 里带上来**。

## 最省事的启动方式

**双击 `start.bat`**。它固定了数据目录、会自动避开被占用的端口、出错时停住窗口让你看报错。

开机自启：托盘应用 + 启动文件夹快捷方式，详见
[`scripts/service/README.md`](scripts/service/README.md)。

> 旧的 `schtasks /create ... start.bat` 方式已不再推荐：它会弹一个常驻黑窗口，
> 而现在的托盘方案带状态图标、日志重定向与一键停启。

`start.bat` 的两个细节都来自实测踩坑：

- **它固定了 `LLMPROXY_DATA`**。漏掉这个变量会落到默认目录 `%USERPROFILE%\.llmproxy`，
  而那里通常没有凭据——表现为「页面能开、但账号 0 / 模型 0 / 列表空」。
  这个坑在本项目里绊过三次。
- **端口被占用时自动顺延**（18900 → 18901 → …，最多 20 个）。Windows 上常见
  「进程已退出但监听句柄没回收」的僵尸监听，会让固定端口直接启动失败。

> **改 `start.bat` 时注意编码：必须是 CRLF 换行 + GBK 编码。**
> CMD 按系统代码页（简体中文系统是 936）读取批处理，UTF-8 的中文注释会被拆错字节；
> 裸 LF 换行则会让 `goto` / `label` / `findstr` 解析错乱。两者都实测踩过。
> 用 VS Code 保存时选「GB2312/GBK」并保持 CRLF。

## 设计

### 一张列表，不是自动选路

上一版用 UCB 打分「自动挑最合适的模型」。实测后放弃了，原因不是调参，是**前提错了**：

- 打分依据是历史统计，而你心里有明确的偏好顺序；
- 免费渠道的失败大多是「这个账号今天没额度了」，不是「这个模型变差了」——
  把它计入健康分会长期污染评分；
- 探索让同一个请求在不同时刻落到不同模型上，**不可复现**。
  排查时要的是「上次用了谁」，不是「这次大概会用谁」。

现在的行为完全由配置决定。列表有序，按策略轮询，失败换下一项。

### `ID` 与底层模型分离

```json
{ "id": "fast", "provider": "trae", "model": "Doubao-Seed-Code" }
```

`id` 是**客户端里填的那个 `model`**，可以任意取。`provider` + `model` 才是真实路由目标。

好处：同一个上游模型可以有多个别名；换底层模型时只改配置、不动客户端。

### 两种策略

| 策略 | 行为 | 适合 |
| --- | --- | --- |
| `round-robin` | 每次从游标处开始，用完推进一格 | 负载均摊 |
| `ordered` | 永远从第一项开始，失败才往后 | 成本或质量阶梯 |

`maxAttempts` 控制单次请求最多试几项（默认 3）。

### 切换规则

**只在首个可提交内容之前切换。** 一旦有可见正文或工具调用交给客户端，换模型就是把两个
模型的话拼在一起。思考增量不算提交——「想很久然后撞上配额墙」正是最该切换的情形。

同一个渠道出现账号级失败（额度/鉴权/区域）时，该渠道的其余条目一并跳过——
它们共享同一个账号，不会更好。

## 命令

```bash
node bin/llmproxy.mjs serve             # 起代理 + 配置页
node bin/llmproxy.mjs status            # 渠道与列表状态
node bin/llmproxy.mjs key               # 显示 API key
node bin/llmproxy.mjs key --rotate      # 轮换
node bin/llmproxy.mjs list              # 列出汇聚列表
node bin/llmproxy.mjs add fast trae/Doubao-Seed-Code
node bin/llmproxy.mjs rm fast
node bin/llmproxy.mjs ask "你好" --id fast
npm test                                # 28 项离线测试
```

## 配置页

`serve` 后打开 `http://127.0.0.1:<port>/`。**两栏并列**，不是标签页：

```
┌─────────────────────┬──────────────────────────────────────┐
│ 汇聚列表            │ 白嫖渠道                             │
│                     │                                      │
│ ▸ 添加条目          │ ┌──────────────────────────────────┐ │
│ ▸ 轮询策略          │ │ [CB] CodeBuddy 国内版   ● 已接入 │ │
│                     │ │ ...                              │ │
│ 1  fast             │ └──────────────────────────────────┘ │
│    trae / Doubao…   │ ┌──────────────────────────────────┐ │
│ 2  cheap            │ │ [LA] LobsterAI          ● 已接入 │ │
│    lobsterai / …    │ │ ...                              │ │
└─────────────────────┴──────────────────────────────────────┘
     各自独立滚动              环境条（有警告时才出现）
```

左栏配列表，右栏管渠道。**并列的理由**：配列表时经常要对照右边有哪些模型可用，
分标签页就得来回切，切一次还会丢掉另一边滚到哪儿了。

「添加条目」与「轮询策略」收进 `<details>` 默认折叠，把版面留给条目列表。

窄屏（< 900px）自动退化为上下堆叠。

> **两栏高度用 JS 实测顶栏与信息条的高度**，不写死。`calc(100vh - 104px)` 这类
> 常量会在环境条出现时把底部裁掉一截；现在的默认值是 `0px`，宁可首屏多滚一点点，
> 也不要在某个状态下切掉内容。

### 白嫖渠道

每个渠道一张卡，结构照 OFM 的 `.ofm_chan`，**收起时只有四行**：

```
┌─────────────────────────────────────────────────────┐
│ [LA]  LobsterAI                    ● 已接入          │  ← logo + 名字/厂商 + 状态点
│       有道                                           │
│ 龙虾 · 每日签到积分                                   │  ← 描述行
│ 账号 1/1    模型 19/19    剩余积分 700                │  ← 统计行（横排）
│ [添加账号] [续期] [刷新余额] [一键领取] ▸账号 ▸模型   │  ← 操作行（含两个折叠开关）
└─────────────────────────────────────────────────────┘
```

账号与模型**各自独立折叠**，同一时间只展开一个（与 OFM 的 `open` 单值状态一致）。

**模型区**照 OFM 的 `open === 'models'` 分支：

```
已开启 24/24          [全部开启] [全部关闭]     ← 工具行：计数 + 批量按钮
┌──────────────────────────────────────────┐
│ Hy4 Preview                        [关闭] │  ← 行：名字 + 倍率标签 + 行尾动词按钮
│ DeepSeek-V4.1-Flash  x0.11         [关闭] │
│ Hy3                                [开启] │  ← 已关闭的行整体压暗
└──────────────────────────────────────────┘
        ▲ 超过 320px 就滚动，24 个模型不会撑满屏
```

> **统计行与模型区的计数口径必须一致。** 这里踩过一个真实的不一致：原来
> 「模型 12/25」的分子来自 `provider.status`（它用 `listAllModels()` 数总数再减黑名单），
> 而模型区「已开启 25/25」来自 `model.list`（另一个 RPC）。实测这两个 RPC 对同一个渠道
> 报出的 `total` 能差 9 个（16 vs 25），同一个页面上就出现了两个互相矛盾的数字。
> 现在只信 `channel.modelList`——模型区显示什么，统计行就数什么。

> **积分字段名踩过坑。** `credits.status` 给的是 `{ status: { totalCredits, todayCredit,
> streakDays } }`，`credits.balances` 给的是 `{ balance: { total, packages } }`。
> 我第一版按 `total / amount / remaining / credits / balance` 这几个**猜的**字段名去找，
> 一个都匹配不上——CodeBuddy 明明有 1293 积分，界面上什么都不显示。这类 bug 不报错，
> 只让一整块信息静默消失。现在按真实形状读，余额优先（`balance.total` 比
> `totalCredits` 更能回答「现在还能用多少」）。

**关于「关闭模型」到底改了什么**（容易误解）：

| | 折叠 `▸模型` | 行尾「关闭」 |
| --- | --- | --- |
| 改的是什么 | 界面展开状态 | pack 的模型黑名单（写入 `state.json`） |
| 是否持久化 | 否 | **是**，重启后仍生效 |
| 对代理的影响 | 无 | 该模型从选路目录里**消失** |

实测确认：隐藏一个模型后，`model.list`（配置页读的）仍返回全部并带
`disabled: true`，而 `listCatalog`（轮询器读的）少一个——配置页还看得见它，
代理已经调不到它了。**所以「汇聚列表」里指向被关闭模型的条目会静默失效**
（不报错，只是永远选不到）。

> **为什么批量按钮放在模型区内部**：上一版我把它们放在卡片操作行、与「▸账号 ▸模型」
> 并排，两者都用「显示/隐藏」措辞，结果极易被当成折叠开关误点，而误点会静默破坏
> 汇聚列表。OFM 把批量按钮放进模型区、紧挨「已开启 N/M」的计数——**位置**比措辞
> 更能表达语义。同理，行尾用动词按钮而不是复选框。

视觉细节：

- 卡片 16px 圆角、顶部 2px 主色渐变高光条、hover 上浮 3px + 双层阴影
- 38px 圆角 logo，150deg 渐变，白色字母，hover 旋转放大
- 状态点三色：`已接入`（绿）/ `未接入`（灰）/ `已关闭`（红）
- 账号行是独立小卡，待登录用虚线边框
- 折叠区用虚线分隔
- `prefers-reduced-motion` 下关闭所有动效

**登录流程与 OFM 完全一致**，只有一条路径：

```
account.create({provider})  →  { accountId, loginUrl }
   ↓ 自动打开 loginUrl（渠道自己的授权页）
   ↓ 每 3 秒 login.poll({accountId, provider})
   ↓ done:true 时账号就绪，卡片自动刷新
```

超时 10 分钟（与 pack 保留登录链接的窗口一致）。一次轮询失败**不算**登录失败——
链接可能还在走，会继续轮询。

> 我第一版在这里凭空做了手机号 + 短信表单，还加了 `login.sendSms` / `login.submitSms`
> 端点。对照 OFM 的 `client.js` 后发现 `sendSms` / `submitSms` / `needsSms` 出现次数
> 都是 **0**——短信发生在 `loginUrl` 打开的那个渠道页面里，插件侧不该替它收集。
> 现在已按真实流程重写。

### 汇聚列表

增删改条目、切换策略与重试次数、启用/停用单项。
条目左侧的蓝色圆点标出**轮询游标**，即下一次请求优先使用的项。

页面所有数据来自 `/api/admin/*`，与 CLI 共用同一套后端实现。
`GET /api/admin/channels` 一次返回 13 个渠道的账号、模型与积分（实测约 1 秒），
避免每张卡各自请求造成 50+ 次往返。

## API key

第一次 `serve` 自动生成并保存到 `<数据目录>/api-key`（0600），之后每次启动都用同一个。

| 来源（优先级从高到低） | 重启后 |
| --- | --- |
| `--key <值>` | 不保存 |
| `LLMPROXY_API_KEY` | 不保存 |
| `<数据目录>/api-key` | **不变** |

推理接口与配置页用同一个 key——单机场景下「谁能调代理」与「谁能改配置」本就是同一权限级。

## 目录

```
bin/llmproxy.mjs        CLI
lib/runtime.js          渠道运行时（13 路由、目录、单次推理）
lib/connection.js       connection 服务：让 channel-pack 的 RPC 挂载
lib/rpc.js              RPC 客户端 + 方法名清单
lib/channel-rpc.js      渠道操作（账号/模型/积分）与能力表
lib/login.js            登录状态机（account.create + login.poll）
lib/admin.js            配置页后端（渠道/登录/列表）
lib/settings.js         代理配置（列表、策略）持久化
lib/poller.js           轮询执行器
lib/server.js           HTTP：推理 + 管理 API + 静态页
lib/capabilities.js     ——已移除（不再需要能力画像）
shim/                   DSH 接口的独立实现
vendor/channel-pack/    渠道实现（来自上游，含 NOTICE 与 LICENSE）
ui/                     配置页（零依赖单页）
test/poller.test.mjs    28 项离线断言
```

## 关于 `connection` 服务

channel-pack 的**全部管理能力**（账号、登录、短信、积分、模型黑名单、渠道启停）都通过
一套 JSON-RPC 暴露，而它只在 `connection.fetch.register()` 可用时才注册：

```js
ctx.inject(['connection'], ctx => {
  // 里面第一件事：
  if (!connection || typeof connection.fetch.register !== 'function') return
})
```

没有这个服务，13 个渠道的模型能用，但**一个管理接口都没有**——配置页的每件事都依赖它。
`lib/connection.js` 实现了最小的注册表，让 RPC 得以挂载，然后在进程内直接派发。
实测 `POST /api/channel-pack` 与 `GET /api/channel-pack/captcha-carrier` 两个端点都注册成功。

## 必读的三件事

**1. 凭据是复制来的，不是共享的。** `import-credentials` 从 DSH 的 `.credentials.yaml`
单向导入到 `<数据目录>/credentials.json`（0600）。两个进程同时写同一份会让 refresh token
互相作废，所以是复制。**同一个账号可能在其中一边失效**——实测中 CodeArts 已经如此。

**2. 凭据落在明文文件里。** DSH 用宿主凭据库（钥匙串/DPAPI），这里是 0600 的 JSON。
`describe()` 如实报告 `source: 'file'`，不谎报成钥匙串。

**3. 上游侧限制不是缺陷。** 各渠道会以「额度用尽」「请求被拦截」「模型不可用」等措辞
拒绝。轮询器会按类型跳过并换下一项，`/admin/decisions` 能看到每次的实际选择。

## 常见错误

### `Could not resolve host: application`

CMD 里用了单引号。CMD 不认单引号，它把 `'content-type:...` 当成主机名去解析 DNS。

```bat
REM 对：双引号 + 反斜杠转义
curl ... -H "content-type: application/json" -d "{\"model\":\"fast\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}"
```

PowerShell 相反：单引号是字面量，且 `-Body '<字符串>'` 会按默认编码发送，中文变乱码
（模型答非所问，不报错）。用 here-string 或 `UTF8.GetBytes()`，见 `examples/`。

### `"<id>" is not in the model list`

请求的 `model` 不在配置的列表里。报错会列出当前可用的 ID。

### `the model list is empty`

还没配条目。打开配置页添加，或 `node bin/llmproxy.mjs add <id> <provider/model>`。

### `EADDRINUSE`

换端口：`node bin/llmproxy.mjs serve --port 18950`。

## 许可与出处

`vendor/channel-pack/` 来自 [dsh-codearts-auth](https://gitee.com/iJetLi/deepseek-harness-codearts)
（MIT，见该目录 `NOTICE.md` 与 `LICENSE`），经由 `dsh-our-free-model` 的 vendored 副本取得。
本仓库只做 DSH 接口的独立实现、轮询层与配置页，未修改渠道实现本身。

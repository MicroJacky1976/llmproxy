# vendor/channel-pack — 上游免费渠道包的来源与再构建

本目录是 **[dsh-codearts-auth](https://gitee.com/iJetLi/deepseek-harness-codearts)**
的完整拷贝，由 `dsh-our-free-model` 的 Host 半身在独立 fiber 上挂载，
使 CodeArts、CodeBuddy、WorkBuddy、LobsterAI、Qoder、Qoder 中国版、TRAE、
Cline、Loomy、Raccoon、MiniMax Code、ZCode、Gemini 这十三个账号渠道的
登录流程、账号池、积分领取、模型黑名单与本地 OpenAI 网关可用。OFM 挂载时关闭上游 OpenCode 账号接入，原有匿名免费车道保持独立。
目录名与内部标识符在本插件的再构建中统一改为 channel-pack；出处与许可证不变。

- 上游仓库：`https://gitee.com/iJetLi/deepseek-harness-codearts`
- 吸收的提交：`345f0a07b22713c0ae189ca7d8b97ec4f64626c6`（2026-10-06）
- 许可证：MIT（见 `LICENSE`，与上游一致）

## 目录内容

| 路径 | 说明 |
| --- | --- |
| `src/` | 上游 TypeScript 源码，包含下述 OFM 本地适配（便于审计与再构建） |
| `pack.js` | **插件运行时实际加载的代码**：直接由 `src/` 经 `scripts/build-channel-pack.mjs` 打包成单文件（jose/undici 内联，`@deepseek-ai/*` 保持外部），使发布清单不超文件上限 |
| `qoder-auth-wasm.wasm` | Qoder 加密推理所需的 WASM，必须与 `pack.js` 同目录（`pack.js` 按 `import.meta.url` 定位它） |
| `locale/` | 上游文案 |
| `scripts/`、`tsconfig.json`、`package.json` | 再构建所需的元数据（`lib/` 与 `node_modules/` 不入库，按下面步骤重建） |

宿主提供的依赖（`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-credentials`、
`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`）不在此目录，按 Node 解析规则
从安装它的 profile 的 `node_modules` 取；缺少时渠道包整体降级（`/summary.channels`
报告 `state: "failed"` 与原因），免费车道不受影响。

## 再构建

直接从受版本管理的 `src/` 打包，不使用未入库的 `lib/`：

```bash
# 在仓库外准备构建依赖，保持插件零运行依赖
npm install --prefix /tmp/ofm-channel-build --no-package-lock --ignore-scripts esbuild@0.24.2 jose@6.2.9 undici@8.11.2
mkdir -p vendor/channel-pack/node_modules
cp -R /tmp/ofm-channel-build/node_modules/jose /tmp/ofm-channel-build/node_modules/undici vendor/channel-pack/node_modules/
OFM_ESBUILD_DIR=/tmp/ofm-channel-build npm run channel-pack
# qoder-auth-wasm.wasm 沿用上游已有文件，须与 pack.js 同目录
# 清理本次创建的构建依赖；这些目录不入库、不随插件发布
rm -rf vendor/channel-pack/node_modules
```

## OFM 本地适配

- `src/index.ts`：增加可选 `disableOpencode` 挂载配置；OFM 开启它时跳过重复 OpenCode adapter、默认匿名账号和能力表预热，保留历史账号及凭据。省略时维持上游行为。
- `src/channel-pack-rpc.ts`：追加同一配置，关闭时拒绝 `opencode.*` 与通用 `account.create(provider=opencode)`。
- 打包入口改为 `src/index.ts`；宿主模块仍保持外部，jose/undici 内联。
- 构建依赖固定为 esbuild 0.24.2、jose 6.2.9、undici 8.11.2；本次重构建核对了原包的依赖代码，未借此升级运行依赖。

本目录**不含**上游的浏览器半身（`plugin-src/client`）与其设置页——
界面由 `dsh-our-free-model` 自己的三页界面取代，渠道操作经上游的
`/api/channel-pack` RPC 完成（`connection.rpc.call('/api', 'channel-pack', { method, payload })`）。

## 本仓库对 pack.js 的改动

`pack.js` 是打包产物，**原则上一律保持上游原样**。本仓库只有一处改动：

| 改动 | 脚本 | 原因 |
| --- | --- | --- |
| Gemini OAuth client 改为环境变量注入 | `scripts/strip-vendor-secrets.mjs` | GitHub push protection 拦截 `GOCSPX-…` 形态的字符串；需要时用 `LLMPROXY_GEMINI_CLIENT_ID` / `LLMPROXY_GEMINI_CLIENT_SECRET` 提供 |

脚本是**幂等**的：已打过就跳过；锚点找不到会**报错退出**，避免上游更新包之后静默漏打。

### ⚠ 不要再往 pack.js 里加功能补丁

这条是花了几轮排错换来的，写在这里是为了不再重犯。

**发生过什么**

TRAE 的 4011（`We're sorry, your requests have exceeded the rate limit`）
被误判成额度耗尽的处理链路有问题，于是往 pack.js 里加了 7 处补丁：
`TRAE_MAX_ROTATE` 3→32、递增限流窗口、全限流兜底账号、`error.code`
字符串兼容、`message` 多字段名、`reader.releaseLock`、`ReadableStream is
locked` 重发。

结果**整个 TRAE 渠道反而不能用了**，而 OFM 用**同一份上游原版**跑同一批
账号一切正常。最后把 pack.js 换回原版、撤回所有补丁，问题消失。

**根因**

最致命的一处是自己写坏了条件：

```js
// 想处理「流已锁定就重发一次」，但条件写成了 attempt < 1
if (streamLocked && attempt < 1 && ...) {
```

而实际抛出时 `attempt = 2`，于是这段兜底**永远不会触发**，错误直接冒到用户
面前。它看起来在处理问题，实际上是一段死代码——比不加还糟。

另外两处判断也是错的：

- 「软限流最多试 2 个账号，多撞只会延长窗口」——实测 5 个账号里同一时刻
  只有 1 个被限流，另外 4 个空闲。设上限等于明明有可用账号却报全部失败。
- 把 `TRAE_MAX_ROTATE` 从 3 提到 32，基于「账号越多越好」的直觉，但原版的
  3 次配合账号池的过滤逻辑本来就够用。

**为什么不该改这个文件**

1. 它是 esbuild 的单文件打包产物（6.8 万行），手改之后**没有类型检查、
   没有源码映射**，改错一处很难定位。
2. 上游已经处理过大多数边界情况（账号轮换、限流记录、SSE 错误帧解析）。
   我们的「改进」是在跟已经正确的逻辑抢控制权。
3. 上游更新时，补丁会**静默失效**或错位；重新构建又会覆盖掉。
4. 排错成本极高：pack.js 里的错误会包装成通用消息，看不出是哪一层出的问题。

**该改哪里**

- 汇聚、选路、阻断、错误分类 → `lib/`（有测试覆盖）
- 渠道内部的协议细节 → 上游；如果确实不支持，提 issue 或换渠道
- 只是想调整参数 → 优先用上游暴露的环境变量（见包内的 `DSH_*`）

**如果确实必须改**

先存一份上游原版，并写一个**对比测试**锁住「除某处之外逐字节一致」，
就像现在 `test/contract.test.mjs` 里的这两项：

```js
test('pack.js 与 OFM 原版一致（只允许有 Gemini 去密钥的差异）')
test('pack.js 不含 Gemini OAuth 密钥（GitHub push protection 会拦截）')
```

这样至少下次有人想加补丁时，测试会当场失败并把这段说明指出来。

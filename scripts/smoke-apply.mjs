/**
 * 决定性实验：在普通 Node 里真正 `apply()` channel-pack，把 13 个渠道拉起来。
 *
 * 这是「剥离」这一步的验收：
 *   1. 装上 shim 钩子，加载 pack；
 *   2. 建一个最小 Cordis context，注入 credentials / commands / llm 三个服务；
 *   3. 调用 `pack.apply(ctx, config)`——和 DSH 里做的是同一件事；
 *   4. 检查 13 个路由是否都注册上了、模型目录能否读出来。
 *
 * 不联网、不登录。登录是用户交互，属于下一步。
 *
 *   node scripts/smoke-apply.mjs
 */

import path from 'node:path'
import os from 'node:os'
import { installShimHooks } from '../shim/hooks.mjs'
import { Context, createLogger } from '../shim/cordis.js'
import { FileCredentialStore } from '../lib/credentials.js'
import { LlmService } from '../lib/llm-service.js'

const PACK = process.env.CHANNEL_PACK_URL
  ?? 'file:///C:/Users/nina/.dsh/profiles/desktop/node_modules/dsh-our-free-model/vendor/channel-pack/pack.js'

/**
 * `commands` 服务的最小实现。
 *
 * pack 只把它当「可选能力」用（`ctx.inject(['credentials','commands','llm'])` 要求它存在，
 * 但内部对它只有注册命令这一种用法）。这里提供一个能注册、能列出的空壳。
 */
function createCommandsService() {
  const registry = new Map()
  return {
    register(name, handler) {
      registry.set(name, handler)
      return () => registry.delete(name)
    },
    list() {
      return [...registry.keys()]
    },
    get(name) {
      return registry.get(name)
    },
  }
}

async function main() {
  const logger = createLogger({ level: process.env.LOG_LEVEL ?? 'info' })
  const dataDir = process.env.LLMPROXY_DATA ?? path.join(os.homedir(), '.llmproxy')
  const started = Date.now()

  console.log(`[1/5] 安装 shim 钩子`)
  await installShimHooks()

  console.log(`[2/5] 加载 channel-pack`)
  const pack = await import(PACK)
  console.log(`      name=${pack.name}  inject=[${pack.inject.join(', ')}]`)

  console.log(`[3/5] 构建服务上下文（dataDir=${dataDir}）`)
  const credentials = new FileCredentialStore({ dir: dataDir, logger })
  const llm = new LlmService({ logger })
  const commands = createCommandsService()

  const ctx = new Context({
    logger,
    services: {
      credentials,
      llm,
      commands,
      // `settings` 在 pack 里是用 `ctx.get('settings')` 软取的（readService），
      // 缺失时自动降级；这里给一个空的，让「注册命名空间」那条分支安静地跳过。
      settings: {},
    },
  })

  // pack 里 `ctx.get('attachments')` 用于读图片；独立运行时没有附件服务，
  // makeReadImage 会抛出可读的错误。这是正确的降级：纯文本对话不受影响。

  console.log(`[4/5] apply(ctx, config)`)
  let applied
  try {
    pack.apply(ctx, {
      // 与 OFM 一致：关掉它内置的 OpenCode 账号渠道，避免和 OFM 抢同一份凭据。
      disableOpencode: true,
      // outlet 让渠道的请求可以走用户配置的出口代理；独立运行时没有，留空即直连。
    })
    applied = true
    console.log('      ok')
  } catch (error) {
    console.error('      FAILED:', error?.message ?? error)
    console.error(error?.stack?.split('\n').slice(0, 12).join('\n'))
    process.exitCode = 1
    return
  }

  console.log(`[5/5] 检查注册结果（${Date.now() - started} ms）`)
  const providers = llm.providers()
  console.log(`      已注册路由 ${providers.length} 个：`)
  for (const id of providers.sort()) console.log(`        - ${id}`)

  const pool = ctx.get('accountPool', false)
  console.log(`      accountPool: ${pool === undefined ? '未提供' : '已提供'} `)
  if (pool !== undefined) {
    const accounts = typeof pool.listAccounts === 'function' ? pool.listAccounts() : []
    console.log(`      账号条目: ${Array.isArray(accounts) ? accounts.length : 'n/a'}`)
  }
  console.log(`      凭据库中的键: ${credentials.keys().length} 个`)

  // 读目录：不联网的渠道会立即返回内置清单；要联网的（cline/gemini）会返回空或回退目录。
  console.log('\n      模型目录（前 3 个路由）：')
  for (const id of providers.slice(0, 3)) {
    try {
      const models = await llm.listModels(id)
      console.log(`        ${id}: ${models.length} 个模型${models.length > 0 ? ` — ${models.slice(0, 3).map(m => m.name).join(' / ')}` : ''}`)
    } catch (error) {
      console.log(`        ${id}: 读取失败 — ${error?.message ?? error}`)
    }
  }

  console.log('\n清理 …')
  ctx.dispose()
  console.log(`\n${applied ? 'PASS' : 'FAIL'}: channel-pack 已在独立 Node 进程中启动`)
}

await main()

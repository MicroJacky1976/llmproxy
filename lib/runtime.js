/**
 * 白嫖渠道运行时：把 channel-pack 的 13 个渠道装进一个独立 Node 进程。
 *
 * 这是「剥离」的落地点。它做四件事：
 *
 *   1. 装上 shim 钩子（让 pack 的裸导入解析到本仓库的 DSH 接口实现）；
 *   2. 建服务上下文，注入 credentials / commands / llm；
 *   3. `apply()` 渠道包，等账号池加载完；
 *   4. 暴露一个稳定的对象面：路由、模型目录、健康度、单次推理。
 *
 * 刻意不在这里做「固定模型名 + 自动选路」——那是第二步，建立在
 * {@link ChannelRuntime} 暴露的这些原语之上。这样两层的分界是干净的：
 * 这一层只回答「有哪些模型、某个模型能不能用」，选哪一个是上一层的事。
 *
 * @module lib/runtime.js
 */

import path from 'node:path'
import os from 'node:os'
import { installShimHooks } from '../shim/hooks.mjs'
import { Context, createLogger } from '../shim/cordis.js'
import { FileCredentialStore } from './credentials.js'
import { LlmService } from './llm-service.js'
import { ConnectionService } from './connection.js'
import { createRpcClient } from './rpc.js'

/** 包内自带的那份 channel-pack（随 npm 发布的单文件产物）。 */
const VENDORED_PACK = new URL('../vendor/channel-pack/pack.js', import.meta.url).href

/**
 * 定位 channel-pack。
 *
 * 优先用本仓库 vendored 的那份（固定版本、可审计）；没有时回落到已安装的
 * dsh-our-free-model 里的那份，方便在开发机上直接对照上游。
 */
async function resolvePack() {
  const explicit = process.env.CHANNEL_PACK_URL
  if (explicit !== undefined && explicit !== '') return explicit
  const fs = await import('node:fs')
  if (fs.existsSync(new URL(VENDORED_PACK))) return VENDORED_PACK
  return 'file:///C:/Users/nina/.dsh/profiles/desktop/node_modules/dsh-our-free-model/vendor/channel-pack/pack.js'
}

/**
 * 13 个渠道的路由 id，与 pack 里的注册顺序一致。
 *
 * 这里写死不是为了「列举能力」，而是为了在某个渠道**没注册上**时能报出名字——
 * 只对比数量的话，一个渠道掉线会被另一个渠道补位掩盖掉。
 */
export const EXPECTED_ROUTES = [
  'codearts', 'buddy', 'workbuddy', 'lobsterai', 'qoder', 'qodercn', 'trae',
  'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini',
]

/** 一份渠道模型条目里我们对上层有用的字段。 */
function modelRow(provider, model) {
  return {
    provider,
    id: model.id,
    name: model.name,
    description: model.description ?? '',
    inputModalities: Array.isArray(model.inputModalities) ? model.inputModalities : ['text'],
    vision: Array.isArray(model.inputModalities) && model.inputModalities.includes('image'),
  }
}

/**
 * 一个跑起来的渠道运行时。
 *
 * 生命周期：`await ChannelRuntime.start()` → 用 → `await runtime.stop()`。
 */
export class ChannelRuntime {
  /**
   * @param {object} options
   * @param {string} [options.dataDir]
   * @param {object} [options.logger]
   */
  constructor({ dataDir, logger, gatewayPort }) {
    this.dataDir = dataDir
    this.logger = logger
    /** 渠道包内置网关的端口；默认 18326（与 DSH 的 8326 错开）。 */
    this.gatewayPort = gatewayPort
    /** @type {Context|null} */
    this.ctx = null
    /** @type {LlmService|null} */
    this.llm = null
    /** @type {FileCredentialStore|null} */
    this.credentials = null
    /** @type {object|null} */
    this.pool = null
    /** 每个路由的模型清单缓存，`listCatalog()` 填充。 */
    this.catalogCache = []
    this.startedAt = 0
    this.packState = 'pending'
  }

  /**
   * 启动运行时。
   *
   * @param {object} [options]
   * @param {string} [options.dataDir]
   * @param {object} [options.logger]
   * @param {number} [options.loadTimeoutMs] - 等账号池加载的上限
   * @returns {Promise<ChannelRuntime>}
   */
  static async start(options = {}) {
    const runtime = new ChannelRuntime({
      dataDir: options.dataDir ?? process.env.LLMPROXY_DATA ?? path.join(os.homedir(), '.llmproxy'),
      logger: options.logger ?? createLogger({ level: process.env.LOG_LEVEL ?? 'info' }),
      gatewayPort: options.gatewayPort,
    })
    await runtime.boot(options)
    return runtime
  }

  /** 真正的启动序列。 */
  async boot({ loadTimeoutMs = 15000 } = {}) {
    await installShimHooks()

    this.credentials = new FileCredentialStore({ dir: this.dataDir, logger: this.logger })
    this.llm = new LlmService({ logger: this.logger })
    this.connection = new ConnectionService({ logger: this.logger })

    // 状态目录：渠道包自己也要落盘（账号索引、模型黑名单、积分锁）。
    // 默认放在本进程的数据目录下，**不碰 DSH 的文件**。
    if (process.env.DSH_CHANNEL_PACK_STATE_DIR === undefined) {
      process.env.DSH_CHANNEL_PACK_STATE_DIR = path.join(this.dataDir, 'channel-pack')
    }
    // 渠道包自带一个 OpenAI 兼容网关（默认 127.0.0.1:8326）。DSH 里开着同一个，
    // 两个进程抢一个端口只会让后者启动失败——而本进程对外提供的是自己的代理端口，
    // 不需要这个内置网关。让它绑到一个本进程专属端口，既不冲突也不白占。
    if (process.env.DSH_OPENAI_GATEWAY_PORT === undefined) {
      process.env.DSH_OPENAI_GATEWAY_PORT = String(this.gatewayPort ?? 18326)
    }

    this.ctx = new Context({
      logger: this.logger,
      services: {
        credentials: this.credentials,
        llm: this.llm,
        // pack 用它挂 RPC（账号/登录/积分/模型黑名单）。没有它，13 个渠道的模型
        // 照样能用，但**一个管理接口都没有**——配置页的每件事都依赖这些 RPC。
        connection: this.connection,
        // pack 要求它存在（`inject` 里声明了），但只会往里注册命令。
        commands: { register: () => () => {}, list: () => [] },
        // 空的 settings：让 pack 走「本地文件状态」分支而不是宿主设置分支。
        // 给一个带 register() 的对象会让它以为有宿主的设置服务，
        // 进而把账号写进一个本进程读不回来的地方。
        settings: {},
      },
    })

    const packUrl = await resolvePack()
    const pack = await import(packUrl)
    this.packName = pack.name
    pack.apply(this.ctx, { disableOpencode: true })
    this.packState = 'ready'

    this.pool = this.ctx.get('accountPool', false) ?? null
    // RPC 客户端：配置页与 CLI 都通过它调 pack 的管理接口。
    this.rpc = createRpcClient({ connection: this.connection })
    await this.waitForAccounts(loadTimeoutMs)
    this.startedAt = Date.now()
  }

  /**
   * 等账号池把状态文件读进来。
   *
   * 账号池是懒加载的：`readAccounts()` 第一次调用才读盘，之后以内存副本为权威。
   * 启动时主动触发一次，避免第一个请求同时背负「读盘 + 续期 + 推理」三件事。
   */
  async waitForAccounts(timeoutMs) {
    if (this.pool === null) return
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.pool.readAccounts().length > 0) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    this.logger.warn?.('runtime: the account pool stayed empty; channels will advertise nothing')
  }

  /** 已注册的路由 id。 */
  routes() {
    return this.llm === null ? [] : this.llm.providers()
  }

  /**
   * 读全部渠道的模型目录。
   *
   * 并发读，单个路由失败只影响它自己——一个渠道读目录超时不该让整张表空掉。
   *
   * @param {{refresh?: boolean}} [options]
   * @returns {Promise<Array<object>>}
   */
  async listCatalog({ refresh = false } = {}) {
    if (!refresh && this.catalogCache.length > 0) return this.catalogCache
    const routes = this.routes()
    const settled = await Promise.all(routes.map(async provider => {
      try {
        const models = await this.llm.listModels(provider)
        return models.map(model => modelRow(provider, model))
      } catch (error) {
        this.logger.warn?.(`runtime: ${provider} model listing failed (${error?.message ?? error})`)
        return []
      }
    }))
    this.catalogCache = settled.flat()
    return this.catalogCache
  }

  /** 已登录的 provider 列表（凭据可解析、账号在池里）。 */
  async loggedInProviders() {
    if (this.pool === null) return []
    const out = []
    for (const provider of this.routes()) {
      try {
        if (await this.pool.hasLoggedInAccount(provider)) out.push(provider)
      } catch { /* 单个 provider 判断失败就当未登录 */ }
    }
    return out
  }

  /**
   * 发起一次推理。
   *
   * 这一层只负责「按给定路由与模型发出去」，不做任何选择。选路在
   * `lib/router.js`（第二步）。返回一个可迭代的 chunk 流，与适配器契约一致。
   *
   * @param {object} options
   * @param {string} options.provider
   * @param {string} options.model
   * @param {Array<object>} options.messages - harness 消息形态
   * @param {AbortSignal} [options.signal]
   * @param {string} [options.reasoningEffort]
   * @param {number} [options.maxTokens]
   * @param {object} [options.tools]
   */
  async prepareInference({ provider, model, messages, signal, reasoningEffort, maxTokens, tools }) {
    if (this.llm === null) throw new Error('runtime is not started')
    const adapter = this.llm.adapterFor(provider)
    const prepared = await adapter.prepareCall(provider, model, signal)
    const options = { provider, model, messages, signal }
    if (reasoningEffort !== undefined) options.reasoningEffort = reasoningEffort
    if (maxTokens !== undefined) options.maxTokens = maxTokens
    if (tools !== undefined) options.tools = tools
    return { prepared, options, modelInfo: prepared.model }
  }

  /** 快照：给 CLI / HTTP 层看的运行状态。 */
  async snapshot() {
    const catalog = await this.listCatalog()
    const byProvider = {}
    for (const row of catalog) {
      byProvider[row.provider] = (byProvider[row.provider] ?? 0) + 1
    }
    return {
      packName: this.packName ?? '',
      packState: this.packState,
      dataDir: this.dataDir,
      startedAt: this.startedAt,
      routes: this.routes().sort(),
      missingRoutes: EXPECTED_ROUTES.filter(id => !this.routes().includes(id)),
      accounts: this.pool === null ? 0 : this.pool.readAccounts().length,
      credentials: this.credentials === null ? 0 : this.credentials.keys().length,
      models: catalog.length,
      modelsByProvider: byProvider,
      loggedIn: await this.loggedInProviders(),
    }
  }

  /** 停机：撤销 ctx 上的所有 effect（关网关、停续期定时器）。 */
  async stop() {
    if (this.ctx !== null) {
      this.ctx.dispose()
      this.ctx = null
    }
    this.packState = 'stopped'
  }
}

/**
 * 配置页后端：把 channel-pack 的 RPC 与本地设置聚合成一组扁平 JSON 接口。
 *
 * ## 为什么不让页面直接调 pack 的 RPC
 *
 * pack 的协议是内部的（`{type, rpcId, method:"channel-pack", payload:{method,payload}}`），
 * 返回 `{ok, value}` 再包一层。让页面直接拼它有三个坏处：页面要懂 pack 的版本细节、
 * 错误处理散落在前端、无法在服务端做脱敏与降级。
 *
 * 这里提供的 `/api/admin/*` 是扁平的：`{ok:true, data}` / `{ok:false, error}`。
 *
 * ## 渠道页的聚合策略
 *
 * 一个渠道渲染需要四份数据（账号、模型、积分、余额），逐个请求会让 13 张卡
 * 产生 50+ 次往返。`GET /api/admin/channels` 一次读完，并且**单项失败不拖垮整体**：
 * 某个渠道读不到模型就返回空数组，卡片仍然可渲染。
 *
 * 这层聚合的代价是要并发控住——pack 的登录续期本身在跑网络请求，
 * 一次性打 13×4 个 RPC 会明显拖慢首屏。所以渠道之间并发、渠道内部的四件事串行，
 * 并限制同时处理的渠道数。
 *
 * @module lib/admin.js
 */

import { RPC } from './rpc.js'
import { beginLogin, pollLogin } from './login.js'
import { withChannelMeta } from './channels.js'
import { runCheckin } from './checkin.js'
import { isValidAggregateId } from './poller.js'
import {
  claimCredits,
  claimableProviders,
  listAccounts,
  listModels,
  readBalances,
  readCredits,
  removeAccount,
  setAccountEnabled,
  setAllModelsDisabled,
  setModelDisabled,
  setProviderEnabled,
  supportsBalances,
  supportsClaim,
  supportsCredits,
  testAccount,
} from './channel-rpc.js'

/** 同时处理的渠道数。13 个渠道一次全打会拖慢首屏。 */
const CHANNEL_CONCURRENCY = 4

/**
 * 管理接口版本。
 *
 * 页面用它检测「浏览器加载了新前端、进程还是旧后端」。改动管理接口的形状时
 * 必须 +1，否则页面不会提示重启，用户只会看到某个新功能 404。
 */
export const ADMIN_API_VERSION = 3

/**
 * 把 pack 的 `provider.status` 结果整理成页面好用的形状。
 *
 * ⚠ `account.list` **必须逐渠道调用**：不带 `provider` 时 pack 返回空数组。
 * 第一版假设它支持跨渠道查询（`account.list({})`），于是「账号计数」来自
 * `provider.status`、「账号明细」来自那次空查询——卡片上出现
 * 「1/1 账号」但展开后写着「还没有账号」的自相矛盾。
 *
 * @param {object} raw - `provider.status` 的返回
 * @param {Map<string, Array<object>>} accountsByProvider - 每渠道的账号明细
 * @returns {Array<object>}
 */
export function shapeChannelStatus(raw, accountsByProvider) {
  const statuses = raw?.statuses ?? {}
  const lookup = accountsByProvider instanceof Map ? accountsByProvider : new Map()
  const out = []
  for (const [provider, status] of Object.entries(statuses)) {
    const models = status?.models ?? {}
    const counts = status?.accounts ?? {}
    const list = lookup.get(provider) ?? []
    out.push({
      provider,
      closed: status?.closed === true,
      models: {
        total: Number(models.total) || 0,
        disabled: Number(models.disabled) || 0,
      },
      accounts: {
        total: Number(counts.total) || 0,
        enabled: Number(counts.enabled) || 0,
        entries: list.map(shapeAccount),
      },
    })
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider))
}

/**
 * 把一个账号整理成页面要的字段。
 *
 * 刻意只挑几个字段：pack 的账号对象有二十多个键（含限流时间戳、设备指纹等），
 * 整个透出去既臃肿又可能带上不该显示的内部状态。
 *
 * @param {object} account
 */
export function shapeAccount(account) {
  return {
    id: String(account?.id ?? ''),
    enabled: account?.enabled !== false,
    ...typeof account?.nickname === 'string' && account.nickname !== '' ? { nickname: account.nickname } : {},
    ...account?.expiresAt === undefined ? {} : { expiresAt: account.expiresAt },
    ...account?.lastError === undefined ? {} : { lastError: String(account.lastError) },
  }
}

/**
 * 建配置 API 的处理函数表。
 *
 * @param {object} context
 * @param {import('./runtime.js').ChannelRuntime} context.runtime
 * @param {import('./settings.js').SettingsStore} context.settings
 * @param {(entries: Array<object>) => void} [context.onListChanged]
 * @returns {Map<string, (body: object) => Promise<any>>}
 */
export function createAdminRoutes({ runtime, settings, onListChanged, checkinStore }) {
  const rpc = runtime.rpc
  const allProviders = () => runtime.routes()

  const routes = new Map()

  /**
   * 跑一次签到：把**支持签到且已登录**的渠道全领一遍。
   *
   * 过滤掉未登录的渠道不是洁癖：对一个没有账号的渠道发 claim 只会得到
   * 「凭据未配置」的失败，白占一次超时预算，还会把结果统计弄脏。
   *
   * @returns {Promise<object>}
   */
  const runCheckinNow = async () => {
    const snapshot = await runtime.snapshot()
    const loggedIn = new Set(Array.isArray(snapshot.loggedIn) ? snapshot.loggedIn : [])
    const providers = claimableProviders().filter(provider => loggedIn.has(provider))
    const result = await runCheckin({ rpc, providers, logger: console })
    checkinStore?.record(result)
    return result
  }

  // ── 概览 ────────────────────────────────────────────────────────────────────
  routes.set('GET /api/admin/overview', async () => {
    const snapshot = await runtime.snapshot()
    return {
      /**
       * 管理接口的版本号。
       *
       * 页面会拿它和自己期望的值比对：不一致就提示「服务端是旧版本，请重启」。
       * 这个字段存在的唯一理由是——静态文件每请求重读、后端代码要重启才生效，
       * 于是「浏览器已经是新前端、进程还是旧后端」这种组合会反复出现，
       * 表现成「新功能点一下就 404」，而用户完全看不出是没重启。
       *
       * **每次改管理接口的形状（加/删/改语义）都要 +1。**
       */
      apiVersion: ADMIN_API_VERSION,
      dataDir: snapshot.dataDir,
      packState: snapshot.packState,
      routes: snapshot.routes,
      missingRoutes: snapshot.missingRoutes,
      accounts: snapshot.accounts,
      credentials: snapshot.credentials,
      models: snapshot.models,
      loggedIn: snapshot.loggedIn,
      list: settings.snapshot(),
      rpcEndpoints: runtime.connection.describe(),
    }
  })

  // ── 渠道（聚合读）──────────────────────────────────────────────────────────
  //
  // `?provider=xxx` 只返回该渠道。这是「点一个渠道的一键领取、13 个渠道全部重刷」
  // 那个缺陷的服务端一半：前端只需换掉一张卡，后端也只该打 4 个 RPC 而不是 52 个。
  //
  // 余额（`credits.balances`）要打上游的计费接口，比 status 慢得多（实测单渠道
  // 可达 1~2 秒），所以「只刷一个渠道」带来的收益不只是渲染，还有真金白银的等待。
  routes.set('GET /api/admin/channels', async query => {
    const only = typeof query?.provider === 'string' && query.provider.trim() !== ''
      ? query.provider.trim()
      : null
    const providers = only === null ? allProviders() : [only]
    if (only !== null && !allProviders().includes(only)) {
      throw badRequest(`unknown provider "${only}"`)
    }

    // 1. 拿到汇总状态（账号计数与模型计数）
    let statusRaw = null
    try {
      statusRaw = await rpc.call(RPC.providerStatus, { providers })
    } catch {
      statusRaw = { statuses: {} }
    }

    const shaped = shapeChannelStatus(statusRaw, new Map())

    // 2. 每个渠道补上账号明细、模型清单与积分，渠道间限流。
    //
    // 账号明细必须按渠道单独取——`account.list` 不带 provider 时返回空数组，
    // 见 shapeChannelStatus 的注释。
    const enriched = await mapWithLimit(shaped, CHANNEL_CONCURRENCY, async channel => {
      const [accounts, models, credits, balances] = await Promise.all([
        listAccounts(rpc, channel.provider).catch(() => []),
        listModels(rpc, channel.provider).catch(() => []),
        readCredits(rpc, channel.provider).catch(() => []),
        readBalances(rpc, channel.provider).catch(() => []),
      ])
      return withChannelMeta({
        ...channel,
        // 用逐渠道取到的明细替换（计数仍以 provider.status 为准，那是权威值）
        accounts: { ...channel.accounts, entries: accounts.map(shapeAccount) },
        modelList: models,
        credits,
        balances,
        supportsCredits: supportsCredits(channel.provider),
        supportsBalances: supportsBalances(channel.provider),
      })
    })
    return enriched
  })

  routes.set('POST /api/admin/channels/enabled', async body => {
    const provider = readProvider(body)
    const enabled = body.enabled !== false
    await setProviderEnabled(rpc, provider, enabled)
    return { provider, enabled }
  })

  routes.set('POST /api/admin/channels/models/disabled', async body => {
    const provider = readProvider(body)
    const disabled = body.disabled !== false
    // 没有 modelId 时是「整批操作」，对应 OFM 的「全部隐藏 / 全部显示」。
    if (typeof body.modelId === 'string' && body.modelId !== '') {
      await setModelDisabled(rpc, provider, body.modelId, disabled)
      return { provider, modelId: body.modelId, disabled }
    }
    await setAllModelsDisabled(rpc, provider, disabled)
    return { provider, all: true, disabled }
  })

  // ── 登录（照 OFM 的真实流程：account.create + login.poll）──────────────────
  routes.set('POST /api/admin/login/start', async body => {
    const provider = readProvider(body)
    const session = await beginLogin({ rpc, provider })
    return { provider, ...session }
  })

  routes.set('POST /api/admin/login/poll', async body => {
    const provider = readProvider(body)
    const accountId = requiredString(body.accountId, 'accountId')
    return { provider, accountId, ...await pollLogin({ rpc, provider, accountId }) }
  })

  // ── 账号操作 ────────────────────────────────────────────────────────────────
  routes.set('POST /api/admin/accounts/enabled', async body => {
    const provider = readProvider(body)
    const accountId = requiredString(body.accountId, 'accountId')
    const enabled = body.enabled !== false
    await setAccountEnabled(rpc, provider, accountId, enabled)
    return { provider, accountId, enabled }
  })

  routes.set('POST /api/admin/accounts/remove', async body => {
    const provider = readProvider(body)
    const accountId = requiredString(body.accountId, 'accountId')
    await removeAccount(rpc, provider, accountId)
    return { provider, accountId, removed: true }
  })

  routes.set('POST /api/admin/accounts/test', async body => {
    const provider = readProvider(body)
    const accountId = requiredString(body.accountId, 'accountId')
    const value = await testAccount(rpc, provider, accountId)
    return { provider, accountId, ...(typeof value === 'object' && value !== null ? value : { result: value }) }
  })

  /**
   * 续期。
   *
   * 两种调用方式：
   * - 带 `accountId` → 只续期那一个账号（账号行上的「续期」按钮）
   * - 不带 → 续期该渠道全部可续期账号（卡片上的「续期」按钮）
   *
   * OFM 的账号行按钮也是单账号的（`account.refresh({ accountId })`），
   * 而卡片级按钮遍历所有账号。两者共用这个端点，靠 `accountId` 区分。
   *
   * 单个账号失败只记进 failures，不中断——一个账号的 refresh token 失效
   * 不该拦住其它账号。
   */
  routes.set('POST /api/admin/accounts/refresh', async body => {
    const provider = readProvider(body)
    const only = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : null
    const accounts = await listAccounts(rpc, provider).catch(() => [])
    const targets = only === null ? accounts : accounts.filter(account => account.id === only)
    if (only !== null && targets.length === 0) {
      throw badRequest(`no account "${only}" in "${provider}"`)
    }
    let refreshed = 0
    const failures = []
    for (const account of targets) {
      if (account?.refreshable !== true) continue
      try {
        // OFM 的单账号续期只传 accountId，不传 provider；这里两者都给，
        // pack 对多余字段是宽容的，而 provider 让错误信息更清楚。
        await rpc.call(RPC.accountRefresh, { provider, accountId: account.id }, { timeoutMs: 90_000 })
        refreshed += 1
      } catch (error) {
        failures.push(`${account.nickname ?? account.id}: ${error?.message ?? error}`)
      }
    }
    return {
      provider,
      ...only === null ? {} : { accountId: only },
      refreshed,
      skipped: targets.length - refreshed - failures.length,
      failures,
    }
  })

  // ── 积分与签到 ──────────────────────────────────────────────────────────────
  //
  // `provider` 有值 → 只领这一个渠道（渠道卡上的「一键领取」）
  // `provider` 缺省 → 领全部支持签到的渠道（顶部的「一键签到全部」）
  routes.set('POST /api/admin/credits/claim', async body => {
    if (typeof body?.provider === 'string' && body.provider.trim() !== '') {
      const provider = body.provider.trim()
      const value = await claimCredits(rpc, provider)
      return { provider, ...(typeof value === 'object' && value !== null ? value : { result: value }) }
    }
    return runCheckinNow()
  })

  /** 签到的状态：开关、今天跑没跑、上次结果、哪些渠道支持。 */
  routes.set('GET /api/admin/checkin', async () => {
    const all = allProviders()
    const claimable = new Set(claimableProviders())
    return {
      enabled: settings.value.checkin?.enabled !== false,
      ranToday: checkinStore?.ranToday() === true,
      lastRunAt: checkinStore?.state.lastRunAt ?? null,
      lastRunDate: checkinStore?.state.lastRunDate ?? null,
      lastResult: checkinStore?.state.lastResult ?? null,
      // 「支持的 / 不支持的」用来解释「为什么只跑了 8 个而不是 13 个」
      supported: all.filter(provider => claimable.has(provider)),
      unsupported: all.filter(provider => !claimable.has(provider)),
    }
  })

  /** 开关每日自动签到。 */
  routes.set('POST /api/admin/checkin', async body => {
    const enabled = body?.enabled !== false
    settings.updateCheckin(enabled)
    return { enabled }
  })

  /** 立刻跑一次签到（不管今天跑过没有）。 */
  routes.set('POST /api/admin/checkin/run', async () => runCheckinNow())

  // ── 汇聚点 ──────────────────────────────────────────────────────────────────
  //
  // 一个汇聚点 = 一个对外暴露的**模型名** + 一组轮询成员。
  //
  // 所有汇聚点**共用同一个 BaseUrl 和 API Key**，用请求体里的 `model` 区分。
  // 每个汇聚点自己那把 `agg-…` 仍然保留在数据里并被鉴权接受（老客户端不会失效），
  // 但界面上不再暴露——配置一次就够，不需要为每个模型复制一套凭据。

  routes.set('GET /api/admin/list', async () => {
    const snapshot = settings.snapshot()
    return {
      ...snapshot,
      /** 统一的接入地址：所有汇聚点都用它。 */
      baseUrl: '/v1',
      /** 统一的 API Key：所有汇聚点都用它。 */
      apiKey: settings.value.apiKey,
      /**
       * 每个汇聚点的接入地址（兼容 `/agg/<id>/v1`）。
       *
       * 保留它是因为「一个客户端只用一个模型」时写死路径更方便，
       * 但它不再是界面上的主推方式。
       */
      aggregates: snapshot.aggregates.map(entry => ({
        ...entry,
        baseUrl: `/agg/${encodeURIComponent(entry.id)}/v1`,
      })),
    }
  })

  /** 重置统一的服务级 API Key。 */
  routes.set('POST /api/admin/list/rotate-service-key', async body => {
    const saved = settings.rotateServiceKey(typeof body?.apiKey === 'string' ? body.apiKey : undefined)
    return { apiKey: saved.apiKey }
  })

  /**
   * 新建汇聚点。key 自动生成（也可传入，用于从别处导入）。
   *
   * id 在这里就校验：它会成为客户端填的 `model` 名、`/agg/<id>/v1` 的路径段、
   * 以及配置里的主键。建完才发现不合法只能删了重建，不如当场拦住。
   */
  routes.set('POST /api/admin/list/aggregate', async body => {
    const id = requiredString(body.id, 'id')
    if (!isValidAggregateId(id)) {
      throw badRequest(
        `"${id}" 不能用作 ID：只允许字母、数字、下划线、点、连字符和中文，`
        + '不能含空格或 / \\ ? # %，长度 1–64',
      )
    }
    if (settings.value.aggregates.some(entry => entry.id === id)) {
      throw badRequest(`an aggregate with id "${id}" already exists`)
    }
    const saved = settings.addAggregate({
      id,
      ...typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {},
      enabled: body.enabled !== false,
      ...typeof body.apiKey === 'string' && body.apiKey.trim() !== '' ? { apiKey: body.apiKey.trim() } : {},
      members: Array.isArray(body.members) ? body.members : [],
    })
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /**
   * 改汇聚点元信息（显示名 / 启停）或整体替换全部汇聚点。
   *
   * 注意**不能改 id**：id 是客户端填的 `model` 名，改它等于换身份，
   * 已配置的客户端会全部失效。要换 id 就删掉重建（成员配置一起重配）——
   * 这是刻意的取舍：让「换 id」变成一个显式、有代价的动作，而不是顺手一点。
   */
  routes.set('POST /api/admin/list/aggregate/update', async body => {
    if (Array.isArray(body.aggregates)) {
      const saved = settings.replaceAggregates(body.aggregates)
      onListChanged?.(saved.aggregates)
      return settings.snapshot()
    }
    const id = requiredString(body.id, 'id')
    const patch = {}
    if (typeof body.name === 'string') patch.name = body.name.trim()
    if (body.enabled !== undefined) patch.enabled = body.enabled !== false
    const saved = settings.updateAggregate(id, patch)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /**
   * 重置一个汇聚点的 API Key。
   *
   * 独立端点而不是 update 的一个字段：轮换 key 会让现有客户端立刻失效，
   * 值得一个单独的、显式的调用点。
   */
  routes.set('POST /api/admin/list/aggregate/rotate-key', async body => {
    const id = requiredString(body.id, 'id')
    if (!settings.value.aggregates.some(entry => entry.id === id)) {
      throw badRequest(`no aggregate "${id}"`)
    }
    const saved = settings.rotateAggregateKey(id, typeof body.apiKey === 'string' ? body.apiKey : undefined)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /** 删除汇聚点。 */
  routes.set('POST /api/admin/list/aggregate/remove', async body => {
    const id = requiredString(body.id, 'id')
    const saved = settings.removeAggregate(id)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /** 往汇聚点里加一个成员。 */
  routes.set('POST /api/admin/list/member', async body => {
    const aggregateId = requiredString(body.aggregateId ?? body.groupId, 'aggregateId')
    const provider = requiredString(body.provider, 'provider')
    const model = requiredString(body.model, 'model')
    const entry = settings.value.aggregates.find(item => item.id === aggregateId)
    if (entry === undefined) throw badRequest(`no aggregate "${aggregateId}"`)
    // 同一汇聚点内 provider+model 唯一，重复添加是无意义的
    if (entry.members.some(member => member.provider === provider && member.model === model)) {
      throw badRequest(`${provider}/${model} is already in the aggregate "${aggregateId}"`)
    }
    const saved = settings.addMember(aggregateId, {
      provider,
      model,
      ...typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {},
      enabled: body.enabled !== false,
    })
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /** 改成员（启停 / 改名）。 */
  routes.set('POST /api/admin/list/member/update', async body => {
    const aggregateId = requiredString(body.aggregateId ?? body.groupId, 'aggregateId')
    const target = readMemberTarget(body)
    const patch = {}
    if (typeof body.name === 'string') patch.name = body.name.trim()
    if (body.enabled !== undefined) patch.enabled = body.enabled !== false
    const saved = settings.updateMember(aggregateId, target, patch)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /** 移除成员。 */
  routes.set('POST /api/admin/list/member/remove', async body => {
    const aggregateId = requiredString(body.aggregateId ?? body.groupId, 'aggregateId')
    const target = readMemberTarget(body)
    const saved = settings.removeMember(aggregateId, target)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /** 调整成员顺序（轮询按这个顺序走）。 */
  routes.set('POST /api/admin/list/member/move', async body => {
    const aggregateId = requiredString(body.aggregateId ?? body.groupId, 'aggregateId')
    if (!Number.isInteger(body.from) || !Number.isInteger(body.to)) {
      throw badRequest('"from" and "to" must be integers')
    }
    const saved = settings.moveMember(aggregateId, body.from, body.to)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  /**
   * 改一个汇聚点的轮询策略与故障恢复窗口。
   *
   * 必须带 `id`：策略属于汇聚点，没有「全局策略」这个概念了。
   */
  routes.set('POST /api/admin/list/policy', async body => {
    const id = requiredString(body.id, 'id')
    if (!settings.value.aggregates.some(entry => entry.id === id)) {
      throw badRequest(`no aggregate "${id}"`)
    }
    const patch = {}
    if (typeof body.strategy === 'string') patch.strategy = body.strategy
    if (body.maxAttempts !== undefined) patch.maxAttempts = Number(body.maxAttempts)
    // 留空/非法 → 按天恢复（由 normalizeFailover 兜底），不需要单独判断
    if (body.hours !== undefined) patch.hours = Number(body.hours)
    const saved = settings.updatePolicy(id, patch)
    onListChanged?.(saved.aggregates)
    return settings.snapshot()
  })

  // ── 可选模型（配置列表时的下拉数据）────────────────────────────────────────
  routes.set('GET /api/admin/models', async () => {
    const catalog = await runtime.listCatalog({ refresh: true })
    return catalog.map(row => ({
      id: `${row.provider}/${row.id}`,
      provider: row.provider,
      model: row.id,
      name: row.name,
      vision: row.vision === true,
    }))
  })

  return routes
}

/**
 * 有并发上限的 map。
 *
 * 不是 `Promise.all` 的替代品，而是它的限制版：13 个渠道都去读模型与积分时，
 * 一次打 26 个 RPC 会明显拖慢首屏，还会和 pack 自己的续期任务抢带宽。
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

/** 从 body 里读 provider，缺失时 400。 */
function readProvider(body) {
  return requiredString(body?.provider, 'provider')
}

/**
 * 读一个成员定位符（provider + model）。
 *
 * 用 provider/model 而不是下标：下标在并发操作与重排后不稳定，
 * 而这一对在一个分组内唯一（`normalizeMembers` 已去重）。
 */
function readMemberTarget(body) {
  return {
    provider: requiredString(body?.provider, 'provider'),
    model: requiredString(body?.model, 'model'),
  }
}

/** 读一个必需的非空字符串。 */
function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw badRequest(`"${name}" is required`)
  }
  return value.trim()
}

/** 造一个 400。调用方据 status 决定 HTTP 码。 */
function badRequest(message) {
  const error = new Error(message)
  error.status = 400
  return error
}

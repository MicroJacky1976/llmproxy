/**
 * 代理配置：汇聚点表 + 切换策略。
 *
 * 与渠道凭据分开存（`settings.json` 而不是 `credentials.json`）：这里放的是
 * **用户的选择**（有哪些汇聚点、各自暴露什么、怎么切），凭据是上游给的令牌。
 *
 * ## 结构（v4）
 *
 * ```
 * aggregates: [
 *   { id: 'fast', name: '快速', enabled: true, apiKey: 'agg-…',
 *     strategy: 'sticky', maxAttempts: 3, failover: { hours?: 5 },
 *     members: [ { provider: 'trae', model: 'Doubao-Seed-Code', enabled: true }, … ] }
 * ]
 * ```
 *
 * 一个汇聚点 = 一个对上层暴露的接入点，带自己的 id / API Key / 策略 / 成员组。
 * 多个汇聚点彼此隔离：用 A 的 key 打不到 B 的模型。
 *
 * ## 迁移
 *
 * - **v1**：平铺 `entries: [{id, provider, model}]`（一个 id 一个模型，全局一个 key）
 * - **v2**：`groups: [{id, members}]`（一个 id 多个模型，仍然全局一个 key）
 * - **v3**：`aggregates: [{id, apiKey, members}]`（key 属于汇聚点）
 * - **v4**：默认策略从 `round-robin` 改为 `sticky`（粘滞，耗尽了才换）
 *
 * v1/v2 自动迁到 v3 并为每个汇聚点**生成独立的 key**（有意的行为变化：
 * 迁移后每个入口的权限边界才开始成立）。v3 → v4 把遗留的 `round-robin`
 * 改成 `sticky`——它原本只是默认值，继续每请求轮换会迅速烧光各家每日额度。
 *
 * @module lib/settings.js
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  AggregateTable,
  STRATEGIES,
  aggregatesFromEntries,
  aggregatesFromGroups,
  normalizeAggregates,
  normalizeMembers,
} from './poller.js'

/** 配置文件版本。1 = 平铺 entries，2 = groups，3 = aggregates，4 = 粘滞默认，5 = 统一 key。 */
export const SETTINGS_VERSION = 5

/**
 * 生成**服务级** API Key（所有汇聚点共用一把）。
 *
 * 前缀 `sk-llmproxy-`：形态与 OpenAI 的 key 一致，客户端把它当普通 key 填进去就行；
 * 同时又能一眼看出这是本服务签发的，不会和上游渠道令牌混淆。
 *
 * @returns {string}
 */
export function generateServiceKey() {
  return `sk-llmproxy-${crypto.randomBytes(24).toString('base64url')}`
}

/**
 * 生成一个**单个汇聚点**的 API Key（兼容旧配置用）。
 *
 * 新版默认所有汇聚点共用服务级 key，这个函数只为「从旧配置迁移」保留：
 * 迁移时把旧的 per-aggregate key 留着，老客户端不会因为升级就 401。
 *
 * @returns {string}
 */
export function generateAggregateKey() {
  return `agg-${crypto.randomBytes(24).toString('base64url')}`
}

/** 默认配置：空列表。策略不存在于这一层——它属于每个汇聚点。 */
function defaults() {
  return {
    version: SETTINGS_VERSION,
    aggregates: [],
    admin: { requireAuth: true },
    /**
     * 每日自动签到。默认**开启**：白嫖模型的积分不领就作废，
     * 而领这个动作本身是幂等的（当天领过会返回「今天已领取」）。
     */
    checkin: { enabled: true },
    /** 服务级 API Key：所有汇聚点共用，可以随时重置。 */
    apiKey: generateServiceKey(),
  }
}

/**
 * 配置存储。
 *
 * 读失败时降级为默认值并告警——一个坏掉的配置文件不应该让代理起不来，
 * 但必须在日志里说清楚，否则用户会以为「配置没生效」。
 */
export class SettingsStore {
  /**
   * @param {object} options
   * @param {string} options.file - settings.json 的绝对路径
   * @param {object} [options.logger]
   * @param {() => string} [options.makeKey] - key 生成器，便于测试注入
   */
  constructor({ file, logger, makeKey = generateAggregateKey }) {
    this.file = file
    this.logger = logger ?? console
    this.makeKey = makeKey
    const loaded = this.load()
    this.value = loaded.value
    // 迁移过的配置立刻落盘：否则每次启动都会重复迁移（每次生成不同的 key），
    // 而用户看到的是「界面上的 key 每次重启都变」。
    if (loaded.migrated) {
      this.logger.info?.(`settings: migrated ${this.file} to the aggregate format (v${SETTINGS_VERSION})`)
      this.save(this.value)
    }
    this.list = this.buildTable()
  }

  /**
   * 读盘；损坏或缺失都降级为默认值。
   * @returns {{value: object, migrated: boolean}}
   */
  load() {
    try {
      if (!fs.existsSync(this.file)) return { value: defaults(), migrated: false }
      const raw = fs.readFileSync(this.file, 'utf8')
      if (raw.trim() === '') return { value: defaults(), migrated: false }
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.logger.warn?.(`settings: ${this.file} is not a JSON object; using defaults`)
        return { value: defaults(), migrated: false }
      }
      return normalizeSettings(parsed, this.makeKey)
    } catch (error) {
      this.logger.warn?.(`settings: ${this.file} is unreadable (${error?.message ?? error}); using defaults`)
      return { value: defaults(), migrated: false }
    }
  }

  /** 用当前配置构建一张 AggregateTable。 */
  buildTable() {
    return new AggregateTable({ aggregates: this.value.aggregates })
  }

  /**
   * 原子落盘。
   * @param {object} next - 完整的配置对象
   */
  save(next) {
    const normalized = normalizeSettings(next, this.makeKey).value
    const payload = JSON.stringify(normalized, null, 2)
    const dir = path.dirname(this.file)
    const temp = `${this.file}.tmp-${process.pid}`
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 })
    // Windows 的 rename 到已存在目标会失败，先删。
    if (process.platform === 'win32' && fs.existsSync(this.file)) fs.rmSync(this.file, { force: true })
    fs.renameSync(temp, this.file)
    if (process.platform !== 'win32') fs.chmodSync(this.file, 0o600)
    this.value = normalized
    // 配置变更会重建表，但「当前固定在用谁、谁被挡住了」是运行时状态，
    // 不该因为改个成员或策略就消失。迁移过去，用户在页面上看到的状态才连贯。
    const previous = this.list
    this.list = this.buildTable()
    previous?.transferState?.(this.list)
    return this.value
  }

  /** 快照，供配置页读取。 */
  snapshot() {
    return {
      ...this.value,
      aggregates: this.value.aggregates.map(entry => ({
        ...entry,
        members: entry.members.map(member => ({ ...member })),
        // 运行时状态：谁当前固定在用、谁被挡住了、何时恢复。
        // 它不写回配置（会随时间自动清空），但配置页必须看得到，
        // 否则用户无法理解「为什么突然换了一家」。
        health: this.list.healthOf(entry.id),
        cursor: this.list.cursorOf(entry.id),
      })),
    }
  }

  /**
   * 新建一个汇聚点。key 自动生成（或由 body 指定，便于从别处导入）。
   * @param {{id: string, name?: string, enabled?: boolean, apiKey?: string, members?: Array<object>}} entry
   */
  addAggregate(entry) {
    if (this.value.aggregates.some(existing => existing.id === entry.id)) {
      const error = new Error(`an aggregate with id "${entry.id}" already exists`)
      error.status = 400
      throw error
    }
    const apiKey = typeof entry.apiKey === 'string' && entry.apiKey.trim() !== ''
      ? entry.apiKey.trim()
      : this.makeKey(entry.id)
    if (this.value.aggregates.some(existing => existing.apiKey === apiKey)) {
      const error = new Error('that API key is already used by another aggregate')
      error.status = 400
      throw error
    }
    return this.save({
      ...this.value,
      aggregates: [...this.value.aggregates, { ...entry, apiKey }],
    })
  }

  /**
   * 更新一个汇聚点的元信息（不含成员）。
   * @param {string} id
   * @param {{name?: string, enabled?: boolean}} patch
   */
  updateAggregate(id, patch) {
    const aggregates = this.value.aggregates.map(entry => (
      entry.id === id ? { ...entry, ...patch, id: entry.id, apiKey: entry.apiKey } : entry
    ))
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 重置一个汇聚点的 API Key。
   *
   * 单独一个方法而不是 `updateAggregate` 的字段：轮换 key 是个「请确认」级别的操作，
   * 混在普通字段更新里容易被误调。
   *
   * @param {string} id
   * @param {string} [apiKey] - 省略则生成新的
   */
  rotateAggregateKey(id, apiKey) {
    const next = typeof apiKey === 'string' && apiKey.trim() !== '' ? apiKey.trim() : this.makeKey(id)
    if (this.value.aggregates.some(entry => entry.id !== id && entry.apiKey === next)) {
      const error = new Error('that API key is already used by another aggregate')
      error.status = 400
      throw error
    }
    const aggregates = this.value.aggregates.map(entry => (
      entry.id === id ? { ...entry, apiKey: next } : entry
    ))
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 删除一个汇聚点。
   * @param {string} id
   */
  removeAggregate(id) {
    return this.save({
      ...this.value,
      aggregates: this.value.aggregates.filter(entry => entry.id !== id),
    })
  }

  /**
   * 整体替换全部汇聚点（配置页「保存」走这条）。
   * @param {Array<object>} aggregates
   */
  replaceAggregates(aggregates) {
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 往一个汇聚点里加成员。
   * @param {string} aggregateId
   * @param {object} member - { provider, model, name?, enabled? }
   */
  addMember(aggregateId, member) {
    const aggregates = this.value.aggregates.map(entry => {
      if (entry.id !== aggregateId) return entry
      return { ...entry, members: [...entry.members, member] }
    })
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 更新一个成员（按 provider/model 定位）。
   * @param {string} aggregateId
   * @param {{provider: string, model: string}} target
   * @param {object} patch
   */
  updateMember(aggregateId, target, patch) {
    const aggregates = this.value.aggregates.map(entry => {
      if (entry.id !== aggregateId) return entry
      return {
        ...entry,
        members: entry.members.map(member => (
          member.provider === target.provider && member.model === target.model
            ? { ...member, ...patch, provider: member.provider, model: member.model }
            : member
        )),
      }
    })
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 从一个汇聚点里移除成员。
   * @param {string} aggregateId
   * @param {{provider: string, model: string}} target
   */
  removeMember(aggregateId, target) {
    const aggregates = this.value.aggregates.map(entry => {
      if (entry.id !== aggregateId) return entry
      return {
        ...entry,
        members: entry.members.filter(member => (
          !(member.provider === target.provider && member.model === target.model)
        )),
      }
    })
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 重排一个汇聚点的成员顺序。
   * @param {string} aggregateId
   * @param {number} from
   * @param {number} to
   */
  moveMember(aggregateId, from, to) {
    const aggregates = this.value.aggregates.map(entry => {
      if (entry.id !== aggregateId) return entry
      const members = [...entry.members]
      if (from < 0 || from >= members.length) return entry
      const clamped = Math.max(0, Math.min(to, members.length - 1))
      const [moved] = members.splice(from, 1)
      members.splice(clamped, 0, moved)
      return { ...entry, members }
    })
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 改**一个汇聚点**的轮询策略、重试次数与故障恢复窗口。
   *
   * 早期这个方法改的是全局策略。策略下移到汇聚点后，语义变成「只影响这一个入口」。
   *
   * @param {string} aggregateId
   * @param {{strategy?: string, maxAttempts?: number, hours?: number}} patch
   */
  updatePolicy(aggregateId, patch) {
    const next = {}
    if (Object.values(STRATEGIES).includes(patch?.strategy)) next.strategy = patch.strategy
    if (patch?.maxAttempts !== undefined) next.maxAttempts = Number(patch.maxAttempts)
    // failover.hours：留空或非法值表示「按天恢复」，由 normalizeFailover 处理
    if (patch?.hours !== undefined) {
      next.failover = { ...next.failover, hours: Number(patch.hours) }
    }
    const aggregates = this.value.aggregates.map(entry => (
      entry.id === aggregateId ? { ...entry, ...next, id: entry.id } : entry
    ))
    return this.save({ ...this.value, aggregates })
  }

  /**
   * 开关每日自动签到。
   *
   * @param {boolean} enabled
   */
  updateCheckin(enabled) {
    return this.save({
      ...this.value,
      checkin: { ...this.value.checkin, enabled: enabled !== false },
    })
  }

  /**
   * 重置**服务级** API Key（所有汇聚点共用的那一把）。
   *
   * @param {string} [apiKey] - 省略则生成新的
   */
  rotateServiceKey(apiKey) {
    const next = typeof apiKey === 'string' && apiKey.trim() !== ''
      ? apiKey.trim()
      : generateServiceKey()
    return this.save({ ...this.value, apiKey: next })
  }
}

/**
 * 归一化整份配置，顺带做历史版本迁移。
 *
 * @param {object} raw
 * @param {() => string} [makeKey]
 * @returns {{value: object, migrated: boolean}}
 */
export function normalizeSettings(raw, makeKey = generateAggregateKey) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const fromVersion = Number.isInteger(source.version) ? source.version : 0

  // v3 之前的策略是全局的（settings.strategy / settings.maxAttempts）。
  // 迁移时把它**拷贝给每个汇聚点**——那是它此刻实际生效的语义。
  const legacyStrategy = Object.values(STRATEGIES).includes(source.strategy)
    ? source.strategy
    : STRATEGIES.roundRobin
  const legacyMaxAttempts = Number.isInteger(source.maxAttempts) && source.maxAttempts > 0
    ? Math.min(source.maxAttempts, 10)
    : 3

  let aggregates
  let migrated = false
  /**
   * 是否从 v1/v2 的旧结构转换而来。
   *
   * 必须与 `migrated` 分开：`migrated` 还包含「只是版本号变了」的情形（v3 → v4）。
   * v3 的配置里每个汇聚点**已经**有自己的策略，不该被旧的全局值覆盖——
   * 我第一版混用了两者，结果把用户显式选的 `ordered` 静默改成了 sticky。
   */
  let structureMigrated = false
  if (Array.isArray(source.aggregates)) {
    aggregates = normalizeAggregates(source.aggregates)
    if (source.version !== SETTINGS_VERSION) migrated = true
  } else if (Array.isArray(source.groups)) {
    // v2：分组没有 key，迁移时为每个分组生成
    aggregates = aggregatesFromGroups(source.groups, makeKey)
    migrated = true
    structureMigrated = true
  } else if (Array.isArray(source.entries)) {
    // v1：平铺条目
    aggregates = aggregatesFromEntries(source.entries, makeKey)
    migrated = true
    structureMigrated = true
  } else {
    aggregates = []
  }

  // 只有结构转换（v1/v2）才需要把旧的**全局**策略写进每个汇聚点：
  // 那时候汇聚点还没有策略字段。归一化时已经填了默认值，所以要覆盖，
  // 而不是 `??`——否则用户原来设的 ordered 会被默认值吃掉。
  if (structureMigrated) {
    aggregates = aggregates.map(entry => ({
      ...entry,
      strategy: legacyStrategy,
      maxAttempts: legacyMaxAttempts,
    }))
  }

  // ── v4：默认策略从「每请求轮换」改成「粘滞」 ──
  //
  // `round-robin` 在 v4 之前是**默认值**，绝大多数配置里它就是「没选过」的意思，
  // 而不是用户真的想要负载均摊。留着它会让老配置继续每请求换一家，
  // 迅速花光各家每日额度——正是 v4 要解决的问题。
  //
  // 所以升级时把 `round-robin` 映射成 `sticky`。`ordered` 是用户显式选过的语义
  // （固定优先第一项），保留不动。
  //
  // 只做一次：迁移后落盘的 version 是 SETTINGS_VERSION，下次加载不再走这里。
  // 想回到轮询的人可以在配置页重新选。
  if (fromVersion < 4) {
    aggregates = aggregates.map(entry => (
      entry.strategy === STRATEGIES.roundRobin
        ? { ...entry, strategy: STRATEGIES.sticky }
        : entry
    ))
    migrated = true
  }

  const admin = source.admin !== null && typeof source.admin === 'object' ? source.admin : {}
  const checkin = source.checkin !== null && typeof source.checkin === 'object' ? source.checkin : {}

  // ── v5：所有汇聚点共用一把服务级 key ──
  //
  // 旧配置里每个汇聚点各有一把 `agg-…`。用户明确希望「统一成一个」：
  // 客户端只填一次 BaseUrl + key，用 `model` 字段区分汇聚点。
  //
  // 旧的 per-aggregate key **保留在数据里**（鉴权仍然接受），
  // 这样已经配好的客户端不会因为升级就 401。
  let apiKey = typeof source.apiKey === 'string' ? source.apiKey.trim() : ''
  if (apiKey === '') {
    apiKey = generateServiceKey()
    migrated = true
  }

  return {
    value: {
      version: SETTINGS_VERSION,
      aggregates,
      admin: { requireAuth: admin.requireAuth !== false },
      // 缺省为开启：老配置升级后也该享受自动签到，用户不想要可以关掉
      checkin: { enabled: checkin.enabled !== false },
      apiKey,
    },
    migrated,
  }
}

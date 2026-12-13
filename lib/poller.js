/**
 * 轮询执行器：在汇聚点的成员之间做**粘滞式故障切换**。
 *
 * ## 一个汇聚点（aggregate）
 *
 * 一个**汇聚点**是对上层暴露的独立接入点：它有自己的 id、BaseUrl、API Key，
 * 以及一组用来轮询的 `provider/model` 成员。多个汇聚点彼此完全隔离——
 * 用 A 的 key 打不到 B 的模型。
 *
 * ```
 * aggregates: [
 *   { id: 'fast', apiKey: 'agg-…', strategy: 'sticky',
 *     members: [ { provider: 'trae', model: 'Doubao-Seed-Code' }, … ] }
 * ]
 * ```
 *
 * ## 策略：粘滞，不是负载均摊
 *
 * 早期的 `round-robin` 每请求轮换。但白嫖渠道的现实是：**每个账号每天只有固定
 * 积分，用完了要等明天**。每请求换一家意味着每家天天都烧额度，一家用够今天就把
 * 别人挤到明天——这不是负载均衡，是自找麻烦。
 *
 * 所以默认策略是 `sticky`：
 *
 *   1. **固定在当前能用的成员上**，不用完额度、不在它报错前就换。
 *   2. 只有它**真的被挡下来**（积分耗尽 / 限流 / 认证失效 / 区域封锁）才切换。
 *   3. 被挡的成员记下恢复时刻，**到时间自动恢复**，不永久搁置也不需人工重置。
 *
 * 需要区分的两类失败：
 *
 *   - **可阻挡**（quota / rate_limit / auth / region）：这个成员在一段时间内
 *     就是不可用，记下来别再试它。
 *   - **瞬时**（transport / server / timeout / empty / unknown）：只是这一把不行，
 *     保留粘滞，下次还从它开始，避免「网络抖一下就永久换人」。
 *
 * ## 切换规则
 *
 * **只在首个可提交内容之前切换。** 一旦有可见正文或工具调用交给调用方，
 * 换模型就是把两个模型的话拼在一起。思考增量不算提交——「想很久然后撞上配额墙」
 * 正是最该切换的情形。
 *
 * @module lib/poller.js
 */

/** 轮询策略。 */
export const STRATEGIES = Object.freeze({
  /**
   * 粘滞：固定在当前能用的成员上，只有它被额度/限流挡住时才换。
   * 这是默认值，也是针对「每日固定积分」场景的正确语义。
   */
  sticky: 'sticky',
  /** 每请求从游标处轮换，用完推进一格（负载均摊，会迅速花光各家额度）。 */
  roundRobin: 'round-robin',
  /** 永远从第一项开始，失败才往后。 */
  ordered: 'ordered',
})

/** 默认策略。 */
export const DEFAULT_STRATEGY = STRATEGIES.sticky

/**
 * 会**触发阻断**的失败类别：这类错误意味着该成员在一段时间内就是不可用。
 *
 * 对照 `classifyError()` 的返回值。不含 transport/server/timeout——
 * 那些是瞬时故障，不该让一个成员被永久搁置。
 */
const BLOCKABLE_KINDS = new Set(['quota', 'rate_limit', 'auth', 'region'])

/**
 * 一旦命中就**不该再试其它成员**的失败类别。
 *
 * `context_length`（请求超出模型上下文窗口）是**请求本身**的问题：
 * 换一个成员只会得到同样的拒绝，还白烧其它渠道的额度、把响应时间拖长。
 * 实测踩过：某个 1M 上下文的会话超出 buddy 的限制 267 tokens，
 * 轮询器继续去试 trae，把 trae 的每日额度也打掉了一个窗口。
 *
 * 这类错误也不该记成成员被阻断——不是它的错。
 */
const FATAL_KINDS = new Set(['context_length'])

/**
 * 限流窗口的递增档位：60s → 5min → 15min → 1h。
 *
 * 上游不会告诉我们真实的恢复时刻，之前一律写死 1 小时。实测的后果是：
 * 一个只被限流几十秒的账号，在界面上被停用一小时，看起来像「这渠道废了」。
 *
 * 先短后长更接近事实，而且**失败了才升级**——连续被限才说明窗口确实很长。
 * 计数在恢复后清零（见 `setActive`）。
 */
const RATE_LIMIT_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]

/**
 * 判断一个 chunk 是否已经携带了「调用方看过的答案」。
 *
 * @param {object} chunk
 * @returns {boolean}
 */
export function commitsAnswer(chunk) {
  if (chunk === null || typeof chunk !== 'object') return false
  if (chunk.type === 'text-delta') return typeof chunk.text === 'string' && chunk.text.trim() !== ''
  if (chunk.type === 'tool-call-delta') return true
  if (chunk.type !== 'block-end') return false
  if (chunk.block?.type === 'reasoning') return false
  if (chunk.block?.type === 'text') return typeof chunk.block.text === 'string' && chunk.block.text.trim() !== ''
  return true
}

/**
 * 下一个本地零点的时间戳。
 *
 * 积分按天重置，「明天能用」最自然的表达就是到下一个零点。
 *
 * @param {number} [now]
 * @returns {number}
 */
export function nextMidnight(now = Date.now()) {
  const date = new Date(now)
  date.setHours(24, 0, 0, 0)
  return date.getTime()
}

/**
 * 等一段时间，但可以被 AbortSignal 提前打断。
 *
 * 用它而不是裸 `setTimeout`：等限流恢复的几十秒里，客户端可能已经断开——
 * 那时该立刻结束，而不是白白占着一个连接继续等。
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleepAbortable(ms, signal) {
  if (signal?.aborted === true) return Promise.reject(new Error('request aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('request aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 日期时间片段：`2026-11-29 08:08:25` / `2026-11-29T13:51:19.158Z`。
 *
 * 末尾的 `Z` 必须一起匹配掉，否则「这是 UTC」这条信息会丢——
 * 我第一版只在匹配后往前看两个字符，`T13:51:19.158Z` 的小数部分把 `Z` 挡在外面，
 * 结果把一个明确的 UTC 时刻误当本地时间、多加了 8 小时。
 */
const DATE_TIME = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z)?/

/** 时区片段：`(UTC+08:00)` / `(UTC+8)`。 */
const ZONE = /\(\s*(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?\s*\)/

/** 暗示「这是个恢复时刻」的关键词。 */
const RESTORE_HINT = /恢复|重置|重试|解封|reset|retry|try again|available again/i

/**
 * 尝试从上游的错误文案里读出**它自己声明的恢复时刻**。
 *
 * 这比我们推测要准得多。实测到的原文：
 *
 *   lobsterai: …预计于 2026-11-29 08:08:25 (UTC+08:00) 恢复。…
 *   channel-pack: 已记录限流 … 重置于 2026-11-28T13:51:19.158Z
 *
 * 有了它就按上游说的等，不必在「1 小时」和「到明天」之间猜。
 *
 * 只认**附近有恢复类关键词**的日期，否则消息里随便一个时间戳都会被当成恢复时刻
 * （比如请求 id 里带的时间）。
 *
 * @param {string} detail - 错误详情
 * @returns {number|null} 恢复时刻的时间戳；读不出返回 null
 */
export function parseRestoreHint(detail) {
  if (typeof detail !== 'string' || detail === '') return null

  const date = DATE_TIME.exec(detail)
  if (date === null) return null

  // 关键词必须在日期附近，避免把无关时间戳当成恢复时刻
  const start = Math.max(0, date.index - 40)
  const window = detail.slice(start, date.index + date[0].length + 40)
  if (!RESTORE_HINT.test(window)) return null

  const [, year, month, day, hour, minute, second, zulu] = date

  let offsetMinutes = null
  if (zulu === 'Z') {
    offsetMinutes = 0
  } else {
    const zone = ZONE.exec(window)
    if (zone !== null) {
      const sign = zone[1] === '-' ? -1 : 1
      offsetMinutes = sign * (Number(zone[2]) * 60 + Number(zone[3] ?? 0))
    }
  }

  const asUtc = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second ?? 0),
  )

  /*
   * 把「墙上时间」换算成真正的 UTC 时间戳。两种时区来源的符号约定相反，
   * 混用会整整差 2 倍偏移（实测差 8 小时），所以这里分开写清楚：
   *
   *   - 显式 `(UTC+08:00)`：表示本地 = UTC + 8h，因此 UTC = 墙上时间 - 8h
   *   - 未声明时区：按本机本地时间解释。`getTimezoneOffset()` 返回
   *     「本地相对 UTC 的分钟数」（东八区为 -480），即 UTC = 本地 + 该值，
   *     所以是 **加** offset 而不是减。
   */
  let ms
  if (offsetMinutes === null) {
    const localOffset = new Date(asUtc).getTimezoneOffset()
    ms = asUtc + localOffset * 60 * 1000
  } else {
    ms = asUtc - offsetMinutes * 60 * 1000
  }

  if (!Number.isFinite(ms)) return null
  // 过去的时间没有意义（上游有时会给出已过期的时刻）
  if (ms <= Date.now()) return null
  // 超过 30 天多半是解析错了，别把成员封一年
  if (ms - Date.now() > 30 * 24 * 3600 * 1000) return null
  return ms
}

/**
 * 一个汇聚点表。
 *
 * 每个汇聚点：`{ id, name?, enabled, apiKey, strategy?, maxAttempts?, failover?,
 *              members: [{ provider, model, name?, enabled }] }`。
 *
 * **策略属于汇聚点**，不是全局。理由很实际：`fast` 想一直用一个渠道、
 * `cheap` 可能想固定优先最便宜的那个——两种语义本该并存。
 *
 * 健康状态是**运行时状态**，不写回配置：它会随时间推进自动清空，
 * 不必每次启动都重算、也不需要用户手工重置。
 */
export class AggregateTable {
  /**
   * @param {object} options
   * @param {Array<object>} [options.aggregates]
   */
  constructor({ aggregates = [] } = {}) {
    this.aggregates = normalizeAggregates(aggregates)
    /**
     * 每个汇聚点各自的轮询游标：aggregateId → 成员下标。
     * 仅 round-robin 使用；sticky 与 ordered 不需要。
     */
    this.cursors = new Map()

    /**
     * 当前固定使用的成员：aggregateId → memberKey。
     *
     * 粘滞策略的核心状态：一旦某个成员成功交付过答案，就优先继续用它。
     * 被可阻挡错误挡住时清掉，让下次重新挑选。
     */
    this.active = new Map()

    /**
     * 被挡的成员：memberKey → { until, kind, at }。
     *
     * `until` 是恢复时刻，到时后成员自动重新可用（不永久搁置，也不需人工重置）。
     * 这是「按时间窗口自动恢复」的落点。
     */
    this.blocked = new Map()
  }

  /** 启用的汇聚点。 */
  enabled() {
    return this.aggregates.filter(entry => entry.enabled !== false)
  }

  /** 按 id 找一个汇聚点。 */
  byId(id) {
    return this.aggregates.find(entry => entry.id === id) ?? null
  }

  /**
   * 按 API Key 找汇聚点。
   *
   * 返回**第一个**匹配的启用汇聚点。key 生成时保证全局唯一，
   * 所以理论上不存在多个匹配；真出现了也取第一个而不是报错——
   * 一次鉴权失败对调用方毫无帮助，而可用的那个能继续工作。
   *
   * @param {string} apiKey
   * @returns {object|null}
   */
  byApiKey(apiKey) {
    if (typeof apiKey !== 'string' || apiKey === '') return null
    return this.enabled().find(entry => entry.apiKey === apiKey) ?? null
  }

  /** 一个汇聚点里启用的成员。 */
  static activeMembers(entry) {
    if (entry === null || entry === undefined) return []
    return (entry.members ?? []).filter(member => member.enabled !== false)
  }

  /**
   * 某个汇聚点实际生效的策略。
   *
   * 归一化时已经把默认值写进去了，这里再做一次兜底是为了让「从磁盘读到
   * 半成品对象」这种情形也有确定行为，而不是 undefined 参与比较。
   *
   * @param {object} entry
   * @returns {'sticky'|'round-robin'|'ordered'}
   */
  static strategyOf(entry) {
    return Object.values(STRATEGIES).includes(entry?.strategy)
      ? entry.strategy
      : DEFAULT_STRATEGY
  }

  /**
   * 某个汇聚点实际生效的重试上限。
   * @param {object} entry
   * @returns {number}
   */
  static maxAttemptsOf(entry) {
    const value = entry?.maxAttempts
    return Number.isInteger(value) && value > 0 ? Math.min(value, 10) : 3
  }

  /**
   * 成员健康状态的键。一个成员在同一个汇聚点内由 provider+model 唯一定位。
   *
   * @param {string} aggregateId
   * @param {{provider: string, model: string}} member
   * @returns {string}
   */
  static memberKey(aggregateId, member) {
    return `${aggregateId}/${member.provider}/${member.model}`
  }

  /**
   * 某个被挡住的成员预计**何时恢复**。
   *
   * 优先级：显式配置 > 按失败类型推断。
   *
   * 按类型推断的依据来自实测：channel-pack 自己遇到 trae 的 "exceeded the quota
   * (code=4008)" 时会记一条「已记录限流 … 重置于 1 小时后」——它把这当成小时级
   * 限流，而不是每日额度。如果我们统一封到次日零点，就会**多封 22 小时**，
   * 明明一小时后就能用了却整天不用。
   *
   * 所以：
   *   - `rate_limit` → 1 小时（上游的滑动窗口，pack 的实测值）
   *   - `quota`      → 下一个本地零点（每日积分用完，确实要等明天）
   *   - `auth`/`region` → 下一个本地零点（需要人工处理，保守一点）
   *
   * 任何类型都能被 `failover.hours` 覆盖。
   *
   * @param {object} entry
   * @param {string} [kind] - `classifyError()` 的返回值
   * @returns {number} 恢复时刻的时间戳
   */
  restoreUntil(entry, kind, memberKey) {
    const hours = entry?.failover?.hours
    if (Number.isFinite(hours) && hours > 0 && hours <= 720) {
      return Date.now() + hours * 3600 * 1000
    }
    // 限流是滑动窗口，而且窗口长度未知：按连续命中次数从 60 秒起递增
    if (kind === 'rate_limit') {
      return Date.now() + this.rateLimitWindowMs(memberKey)
    }
    return nextMidnight()
  }

  /**
   * 取这次限流该挡多久，并累加该成员的连续命中次数。
   *
   * 上一次的窗口还没过 → 说明窗口真的比我们估的长，升一档；
   * 已经过了 → 说明恢复过一次，重新从 60 秒算。
   *
   * @param {string} memberKey
   * @returns {number} 毫秒
   */
  rateLimitWindowMs(memberKey) {
    if (!(this.rateLimitStrikes instanceof Map)) this.rateLimitStrikes = new Map()
    const now = Date.now()
    const prev = this.rateLimitStrikes.get(memberKey)
    const strikes = prev !== undefined && prev.until > now ? prev.strikes + 1 : 1
    const windowMs = RATE_LIMIT_STEPS_MS[Math.min(strikes - 1, RATE_LIMIT_STEPS_MS.length - 1)]
    this.rateLimitStrikes.set(memberKey, { strikes, until: now + windowMs })
    return windowMs
  }

  /**
   * 判断成员当前是否被挡。已过恢复时刻的自动清理并视为可用。
   *
   * @param {string} aggregateId
   * @param {object} member
   * @returns {boolean}
   */
  isBlocked(aggregateId, member) {
    const key = AggregateTable.memberKey(aggregateId, member)
    const state = this.blocked.get(key)
    if (state === undefined) return false
    if (state.until <= Date.now()) {
      // 恢复时间已过：立刻失效这条记录，让成员重新可用
      this.blocked.delete(key)
      return false
    }
    return true
  }

  /**
   * 把一个成员标记为被挡住，并让该汇聚点重新挑选。
   *
   * 只有 `quota / rate_limit / auth / region` 这类错误才走这条路；
   * 瞬时故障（网络、500、超时）不调用它，保持粘滞。
   *
   * 恢复时刻按可信度从高到低取：
   *   1. **上游在错误文案里自己声明的时刻**（最准，见 `parseRestoreHint`）
   *   2. 汇聚点的 `failover.hours`
   *   3. 按失败类型的默认值（限流 1 小时 / 额度到次日零点）
   *
   * @param {string} aggregateId
   * @param {object} member
   * @param {string} kind - `classifyError()` 的返回值
   * @param {string} [detail] - 错误详情，用于解析上游声明的恢复时刻
   * @returns {{until: number, source: 'hint'|'policy'}}
   */
  block(aggregateId, member, kind, detail) {
    const entry = this.byId(aggregateId)
    const key = AggregateTable.memberKey(aggregateId, member)
    const hint = parseRestoreHint(detail)
    const until = hint ?? this.restoreUntil(entry, kind, key)
    this.blocked.set(key, {
      until,
      // 记下来源：「上游说了算」的时刻不该在配置变更时被重算掉
      source: hint === null ? 'policy' : 'hint',
      kind,
      at: Date.now(),
    })
    // 它正是当前固定项 → 清掉，下次从其余健康成员里重选
    if (this.active.get(aggregateId) === key) this.active.delete(aggregateId)
    return { until, source: hint === null ? 'policy' : 'hint' }
  }

  /**
   * 记录一个成员成功交付过答案，让它成为下一个请求的固定目标。
   *
   * @param {string} aggregateId
   * @param {object} member
   */
  setActive(aggregateId, member) {
    if (this.isBlocked(aggregateId, member)) return
    const key = AggregateTable.memberKey(aggregateId, member)
    // 成功交付说明它恢复了：清掉限流计数，下次再被限从 60 秒重新算
    this.rateLimitStrikes?.delete(key)
    this.active.set(aggregateId, key)
  }

  /**
   * 该汇聚点当前固定的成员 key（没有固定项时为 null）。
   * @param {string} aggregateId
   * @returns {string|null}
   */
  activeOf(aggregateId) {
    return this.active.get(aggregateId) ?? null
  }

  /** 某个汇聚点当前的轮询游标（仅 round-robin，用于展示与测试）。 */
  cursorOf(aggregateId) {
    return this.cursors.get(aggregateId) ?? 0
  }

  /**
   * 为一次请求排出候选顺序。
   *
   * 只在该汇聚点内部排序：汇聚点之间互不影响，所以一次请求永远不会「跳到另一个汇聚点」。
   * 策略与重试上限都取自**这个汇聚点自己**，与其它汇聚点无关。
   *
   * 被挡的成员会被彻底跳过——再试也是同样的错误，还白烧一次额度。
   *
   * @param {string} requestedId - 调用方请求的模型名（= 汇聚点 id）
   * @returns {Array<object>} 可尝试的成员，按优先级排序（含所属 aggregateId）
   */
  candidatesFor(requestedId) {
    const entry = this.byId(requestedId)
    if (entry === null || entry.enabled === false) return []

    const strategy = AggregateTable.strategyOf(entry)
    const maxAttempts = AggregateTable.maxAttemptsOf(entry)

    // 过滤掉被挡的成员
    const healthy = AggregateTable.activeMembers(entry).filter(
      member => !this.isBlocked(entry.id, member),
    )
    if (healthy.length === 0) return []

    if (strategy === STRATEGIES.sticky) {
      // 固定项排最前，其余按原顺序兜底——同一次请求内仍会逐个尝试。
      // 没有固定项时就是普通的从第一项开始。
      const activeKey = this.active.get(entry.id)
      const active = healthy.find(
        member => AggregateTable.memberKey(entry.id, member) === activeKey,
      )
      const rest = active === undefined ? healthy : healthy.filter(member => member !== active)
      const order = active === undefined ? healthy : [active, ...rest]
      return order.slice(0, maxAttempts).map(member => ({ ...member, aggregateId: entry.id }))
    }

    if (strategy === STRATEGIES.ordered) {
      return healthy.slice(0, maxAttempts).map(member => ({ ...member, aggregateId: entry.id }))
    }

    // round-robin：从该汇聚点自己的游标处绕一圈
    const base = this.cursorOf(entry.id) % healthy.length
    const rotated = [...healthy.slice(base), ...healthy.slice(0, base)]
    return rotated.slice(0, maxAttempts).map(member => ({ ...member, aggregateId: entry.id }))
  }

  /**
   * 请求结束后推进游标（仅 round-robin）。
   *
   * 粘滞策略不需要游标，也不该推进——它的价值正是「别动」。
   *
   * @param {string} aggregateId
   * @param {number} [by] - 推进几步
   */
  advance(aggregateId, by = 1) {
    const entry = this.byId(aggregateId)
    if (entry === null) return
    if (AggregateTable.strategyOf(entry) !== STRATEGIES.roundRobin) return
    const count = AggregateTable.activeMembers(entry).length
    if (count === 0) return
    this.cursors.set(aggregateId, ((this.cursorOf(aggregateId) + by) % count + count) % count)
  }

  /**
   * 成员健康状态快照，供配置页展示「谁在用、谁被挡了、多久恢复」。
   *
   * @param {string} aggregateId
   * @returns {Array<object>}
   */
  healthOf(aggregateId) {
    const entry = this.byId(aggregateId)
    if (entry === null) return []
    return AggregateTable.activeMembers(entry).map(member => {
      const key = AggregateTable.memberKey(aggregateId, member)
      const state = this.blocked.get(key)
      return {
        provider: member.provider,
        model: member.model,
        ...member.name === undefined ? {} : { name: member.name },
        enabled: member.enabled !== false,
        active: this.active.get(aggregateId) === key,
        blocked: state !== undefined && state.until > Date.now(),
        blockedUntil: state === undefined ? null : state.until,
        blockedKind: state === undefined ? null : state.kind,
      }
    })
  }

  /** 快照，供配置页与诊断用。 */
  snapshot() {
    return {
      aggregates: this.aggregates.map(entry => ({
        ...entry,
        members: entry.members.map(member => ({ ...member })),
        health: this.healthOf(entry.id),
        cursor: this.cursorOf(entry.id),
      })),
    }
  }

  /**
   * 把运行时状态迁移到另一张表上。
   *
   * **为什么需要它**：配置一保存，`SettingsStore` 就会重建一张全新的表。
   * 如果不迁移，改一次成员或策略就会把「当前固定在用谁」「谁被挡住了」
   * 全部清空——用户刚在配置页看到的状态，保存完就消失了，看起来像被重置。
   *
   * 只迁移**仍然存在**的成员：被删掉的成员，其状态随之丢弃。
   *
   * 恢复时刻的处理分两种：
   *   - `source: 'policy'`（我们按策略推的）→ 用新表配置重算，改了恢复时长才对
   *   - `source: 'hint'`（上游自己声明的）→ **原样保留**，上游说了算
   *
   * @param {AggregateTable} target
   */
  transferState(target) {
    for (const entry of target.aggregates) {
      const members = AggregateTable.activeMembers(entry)

      for (const member of members) {
        const key = AggregateTable.memberKey(entry.id, member)
        const blocked = this.blocked.get(key)
        if (blocked === undefined || blocked.until <= Date.now()) continue
        /*
         * 已有阻断**原样搬过去**，不重算。
         *
         * 曾经这里对 `source === 'policy'` 的阻断调 `restoreUntil()` 重算，
         * 理由是「配置变了，按新策略重新决定」。这个理由不成立：
         *
         *   - `rateLimitWindowMs()` 每调用一次就把失败计数 +1（因为上次窗口
         *     还没过），所以「重算」实际是「升级」。
         *   - 保存配置会触发 `transferState`，而一次编辑可能保存多次。
         *     实测删 8 个汇聚点产生 8 次 `model list changed`，把一个本该
         *     60 秒恢复的限流升级成了 1 小时（次日本地零点）。
         *
         * 阻断是**已经发生的事实**，配置改动不该让它变长。
         */
        target.blocked.set(key, blocked)
        if (blocked.kind === 'rate_limit') {
          // 把计数也搬过去，否则下次真被限流时会从 60 秒重新算起，
          // 丢掉「这个账号已经连续被限过几次」的信息。
          const strikes = this.rateLimitStrikes?.get(key)
          if (strikes !== undefined && strikes.until === blocked.until) {
            if (!(target.rateLimitStrikes instanceof Map)) target.rateLimitStrikes = new Map()
            target.rateLimitStrikes.set(key, strikes)
          }
        }
      }

      const activeKey = this.active.get(entry.id)
      if (activeKey === undefined) continue
      const member = members.find(
        member => AggregateTable.memberKey(entry.id, member) === activeKey,
      )
      // 成员已被删除，或它在新表里又被挡住了 → 不要保留这个固定项
      if (member !== undefined && !target.isBlocked(entry.id, member)) {
        target.active.set(entry.id, activeKey)
      }
    }
  }
}

/**
 * 校验一个汇聚点 id 是否可用。
 *
 * id 身兼三职：客户端填的 `model` 名、`/agg/<id>/v1` 的路径段、配置里的主键。
 * 所以它必须是 URL 安全、能完整往返的字符串：
 *
 *   - 不能空、不能超过 64 字符
 *   - 不能含空白、`/`、`\`、`?`、`#`、`%`——这些会破坏路径解析或需要转义，
 *     而「需要转义的 id」在复制粘贴时最容易出错
 *   - 允许字母、数字、`_`、`.`、`-` 与中文（渠道名用中文很常见）
 *
 * 这条规则**前后端共用同一个判断口径**：后端是权威（不合法直接 400），
 * 前端用它做即时提示。
 *
 * @param {any} id
 * @returns {boolean}
 */
export function isValidAggregateId(id) {
  if (typeof id !== 'string') return false
  const value = id.trim()
  if (value === '' || value.length > 64) return false
  if (/[\s/\\?#%]/.test(value)) return false
  return /^[\w.\-\u4e00-\u9fff]+$/u.test(value)
}

/**
 * 归一化汇聚点：丢掉不合法项，去重 id 与 apiKey。
 *
 * 配置来自磁盘，可能是任意形状，所以每个字段都当不可信处理。
 *
 * @param {Array<object>} raw
 * @returns {Array<object>}
 */
export function normalizeAggregates(raw) {
  const out = []
  const seenIds = new Set()
  const seenKeys = new Set()
  for (const row of Array.isArray(raw) ? raw : []) {
    if (row === null || typeof row !== 'object') continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (id === '' || seenIds.has(id)) continue
    const members = normalizeMembers(row.members)
    // 没有成员的汇聚点等于一个永远失败的入口，直接丢掉而不是留着
    if (members.length === 0) continue
    const apiKey = typeof row.apiKey === 'string' ? row.apiKey.trim() : ''
    // key 为空或与已有的重复：空 key 会让「鉴权」变成「随便进」，
    // 重复 key 会让两个汇聚点无法区分。两者都丢弃这一项，由调用方补一个。
    if (apiKey === '' || seenKeys.has(apiKey)) continue
    seenIds.add(id)
    seenKeys.add(apiKey)
    out.push({
      id,
      /**
       * 显示名。**总是有值**：旧配置没有 name 就用 id 顶上。
       *
       * 让它总存在有两个好处：界面不用到处判空；用户在卡片上看到的
       * 永远是一个可读的名字，而不是「有的有名字、有的只有一串 id」。
       * `id` 仍然是客户端填的 model 名，`name` 只用于展示。
       */
      name: typeof row.name === 'string' && row.name.trim() !== '' ? row.name.trim() : id,
      enabled: row.enabled !== false,
      apiKey,
      // 策略随汇聚点走。归一化时就把默认值写进去，让下游不必到处判空。
      strategy: AggregateTable.strategyOf(row),
      maxAttempts: AggregateTable.maxAttemptsOf(row),
      failover: normalizeFailover(row.failover),
      members,
    })
  }
  return out
}

/**
 * 归一化故障切换（failover）配置。
 *
 * 目前只有一个开关：**被挡的成员多久恢复**。
 *
 *   - `hours: 5`  → 从被挡住起 5 小时后恢复
 *   - 缺省         → 到下一个本地零点（积分按天重置，最贴合「明天能用」）
 *
 * 不做本地 token 统计、也不做主动提前切换——用户明确选择「只等报错后切换」，
 * 那我们就不引入需要自己算预算的复杂度。
 *
 * @param {any} raw
 * @returns {{hours?: number}}
 */
export function normalizeFailover(raw) {
  const failover = {}
  if (raw !== null && typeof raw === 'object') {
    const hours = Number(raw.hours)
    if (Number.isFinite(hours) && hours > 0 && hours <= 720) failover.hours = hours
  }
  return failover
}

/**
 * 归一化成员。
 *
 * @param {Array<object>} raw
 * @returns {Array<object>}
 */
export function normalizeMembers(raw) {
  const out = []
  const seen = new Set()
  for (const row of Array.isArray(raw) ? raw : []) {
    if (row === null || typeof row !== 'object') continue
    const provider = typeof row.provider === 'string' ? row.provider.trim() : ''
    const model = typeof row.model === 'string' ? row.model.trim() : ''
    if (provider === '' || model === '') continue
    const key = `${provider}/${model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider,
      model,
      ...typeof row.name === 'string' && row.name.trim() !== '' ? { name: row.name.trim() } : {},
      enabled: row.enabled !== false,
    })
  }
  return out
}

/**
 * 从 v2 的 `groups`（无 apiKey）迁移到 v3 的 `aggregates`。
 *
 * v2 的分组只有 id + members，全局共用一个 key。迁移时给每个分组生成自己的 key——
 * 这是行为变化，但方向是对的：迁移后每个汇聚点的权限边界与它该有的样子一致。
 *
 * @param {Array<object>} groups
 * @param {(id: string) => string} makeKey - 由调用方注入的 key 生成器（便于测试）
 * @returns {Array<object>}
 */
export function aggregatesFromGroups(groups, makeKey) {
  const out = []
  for (const group of Array.isArray(groups) ? groups : []) {
    if (group === null || typeof group !== 'object') continue
    const id = typeof group.id === 'string' ? group.id.trim() : ''
    if (id === '') continue
    const members = normalizeMembers(group.members)
    if (members.length === 0) continue
    out.push({
      id,
      ...typeof group.name === 'string' && group.name.trim() !== '' ? { name: group.name.trim() } : {},
      enabled: group.enabled !== false,
      apiKey: makeKey(id),
      members,
    })
  }
  return normalizeAggregates(out)
}

/**
 * 从 v1 的平铺 `entries` 直接迁到 v3。
 *
 * @param {Array<object>} entries
 * @param {(id: string) => string} makeKey
 * @returns {Array<object>}
 */
export function aggregatesFromEntries(entries, makeKey) {
  /** @type {Map<string, {id: string, members: Array<object>, enabled: boolean}>} */
  const byId = new Map()
  for (const row of Array.isArray(entries) ? entries : []) {
    if (row === null || typeof row !== 'object') continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const provider = typeof row.provider === 'string' ? row.provider.trim() : ''
    const model = typeof row.model === 'string' ? row.model.trim() : ''
    if (id === '' || provider === '' || model === '') continue
    const group = byId.get(id) ?? { id, members: [], enabled: row.enabled !== false }
    group.members.push({
      provider,
      model,
      ...typeof row.name === 'string' && row.name.trim() !== '' ? { name: row.name.trim() } : {},
      enabled: row.enabled !== false,
    })
    if (row.enabled !== false) group.enabled = true
    byId.set(id, group)
  }
  return aggregatesFromGroups([...byId.values()], makeKey)
}

/**
 * 执行一次请求，在汇聚点内的成员之间按优先级尝试。
 *
 * 与轮询版本的关键差别在于**状态会被记录**：
 *   - 某个成员成功交付 → 固定为下一次请求的首选（粘滞）
 *   - 某个成员被额度/限流挡住 → 记入 `blocked`，到时间自动恢复
 *
 * @param {object} options
 * @param {AggregateTable} options.list
 * @param {object} options.runtime - ChannelRuntime
 * @param {object} [options.logger]
 * @param {object} options.request - { model, messages, tools?, maxTokens?, reasoningEffort?, signal? }
 * @param {(attempt: object) => void} [options.onAttempt] - 每次尝试的回调，供 HTTP 层透出
 * @returns {AsyncGenerator<object>} harness chunk 流
 */
export async function * runPoller({ list, runtime, logger, request, onAttempt }) {
  const entry = list.byId(request.model)
  const candidates = list.candidatesFor(request.model)

  if (candidates.length === 0) {
    // 各种失败要分开讲，一句话「模型不可用」会让用户不知道去改哪里。
    const enabledCount = list.enabled().length
    let message
    let code
    let retryAfterMs
    if (entry === null) {
      message = enabledCount === 0
        ? 'no aggregate is configured — add one in the config page'
        : `"${request.model}" is not configured — available: `
          + `${list.enabled().map(item => item.id).join(', ')}`
      code = enabledCount === 0 ? 'EMPTY_LIST' : 'UNKNOWN_MODEL'
    } else if (entry.enabled === false) {
      message = `the aggregate "${request.model}" is disabled`
      code = 'AGGREGATE_DISABLED'
    } else if (AggregateTable.activeMembers(entry).length === 0) {
      message = `the aggregate "${request.model}" has no enabled member — `
        + 'open it in the config page and turn on at least one model'
      code = 'EMPTY_AGGREGATE'
    } else {
      // 所有成员都被挡住：把每个的恢复时间一起讲出来，这比一句「不可用」有用得多。
      // 时间用**本地时区**（服务就在用户机器上跑，UTC 还得让人自己换算）。
      const blocked = list.healthOf(entry.id).filter(row => row.blocked)
      const lines = blocked.map(row => {
        const until = localTimeOf(row.blockedUntil)
        const when = until === null ? '' : ` 恢复 ${until}`
        return `  - ${row.provider}/${row.model} (${row.blockedKind})${when}`
      })
      const soonestMs = Math.min(...blocked.map(row => row.blockedUntil).filter(ms => Number.isFinite(ms)))
      const soonest = localTimeOf(soonestMs)
      message = `every member of "${request.model}" is blocked right now:\n${lines.join('\n')}`
        + (soonest === null ? '' : `\n最近一个将在 ${soonest} 自动恢复。想立刻可用：加一个新成员，或等到恢复时刻。`)
        // healthOf 只含**启用**的成员。若不提停用的那些，用户会以为这个汇聚点
        // 就这两个成员——而实际上可能有能用的成员被自己停掉了（实测踩过：
        // buddy/loomy 明明可用，却在 deepseek-flash 里被禁用，错误信息只报了
        // qodercn 和 trae，完全看不出问题在哪）。
        + describeDisabled(entry)
      code = 'ALL_BLOCKED'
      /*
       * 把最近的恢复时刻一并交出去，供 HTTP 层生成 `Retry-After`。
       *
       * 这样**由调用方（Agent）决定什么时候重试**，而不是代理在这里傻等：
       * 代理等几十秒会占住连接，而 Agent 有自己的调度、能并发做别的事。
       * 429 + Retry-After 也是 HTTP 的标准做法，各家 SDK 认得。
       */
      if (Number.isFinite(soonestMs)) retryAfterMs = Math.max(0, soonestMs - Date.now())
    }
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { message, code, ...retryAfterMs === undefined ? {} : { retryAfterMs } } },
    }
    return
  }

  const tried = []
  let progressed = 0
  for (let index = 0; index < candidates.length; index += 1) {
    const member = candidates[index]
    const attempt = {
      index: index + 1,
      total: candidates.length,
      aggregateId: member.aggregateId,
      provider: member.provider,
      model: member.model,
    }
    onAttempt?.(attempt)
    logger?.info?.(
      `poller: aggregate "${member.aggregateId}" attempt ${attempt.index}/${attempt.total} → `
      + `${member.provider}/${member.model}`,
    )

    const held = []
    let committed = false
    let outcome = null
    progressed += 1

    const iterator = attemptOnce({ runtime, member, request, logger })
    while (true) {
      let row
      try {
        row = await iterator.next()
      } catch (error) {
        outcome = { ok: false, kind: classifyError(error), detail: String(error?.message ?? error) }
        break
      }
      if (row.done === true) { outcome = row.value; break }
      const chunk = row.value
      if (committed) { yield chunk; continue }
      held.push(chunk)
      if (commitsAnswer(chunk)) {
        committed = true
        for (const buffered of held) yield buffered
        held.length = 0
      }
    }

    if (committed) {
      // 成功交付 → 粘滞到这个成员，下次还优先用它
      list.setActive(member.aggregateId, member)
      return
    }
    if (outcome?.ok === true) {
      // 没交付内容但正常结束（例如只有思考）：如实交出，让调用方看到真实结局。
      for (const buffered of held) yield buffered
      return
    }
    if (outcome?.kind === 'aborted') {
      for (const buffered of held) yield buffered
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }

    // 未交付就失败：整段丢弃，换组内下一个。
    const kind = outcome?.kind ?? 'unknown'
    const detail = String(outcome?.detail ?? '').trim()
    logger?.warn?.(
      `poller: ${member.provider}/${member.model} failed before any answer (${kind}): ${detail}`,
    )

    // 只有「可阻挡」的错误才记状态：网络抖动、500、超时都是瞬时的，
    // 不该让一个成员被搁置到明天。
    let blockedUntil = null
    if (BLOCKABLE_KINDS.has(kind)) {
      // detail 里可能写着上游自己声明的恢复时刻，交给 block 去解析
      const blocked = list.block(member.aggregateId, member, kind, outcome?.detail)
      blockedUntil = blocked.until
      logger?.info?.(
        `poller: blocked ${member.aggregateId}/${member.provider}/${member.model} `
        + `(${kind}, source=${blocked.source}) `
        + `until ${new Date(blocked.until).toISOString()}`,
      )
    }

    /*
     * 记下这次失败的完整信息。
     *
     * 只写 `provider/model (kind)` 的代价是：用户看到
     * 「every member failed: trae/... (quota)」时完全不知道上面到底说了什么，
     * 而真正的原文（"exceeded the rate limit"）恰恰是判断该等 1 小时还是
     * 等到明天的唯一依据。所以把原文与恢复时刻一并带上。
     */
    tried.push({ label: `${member.provider}/${member.model}`, kind, detail, blockedUntil })

    // 请求本身有问题（例如上下文超限）：换成员也不会成功，直接如实上报。
    if (FATAL_KINDS.has(kind)) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: String(outcome?.detail ?? 'the request exceeds the model context window'),
            code: 'CONTEXT_TOO_LONG',
          },
        },
      }
      // 不推进游标：这不是成员的锅，下次还该优先用它。
      return
    }
  }

  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        message: describeAllFailed(request.model, tried) + describeDisabled(entry),
        code: 'ALL_FAILED',
      },
    },
  }
  // 全部失败也推进游标：下次从别的成员开始，避免永远卡在坏的那一项上。
  // （sticky 与 ordered 下 advance() 会自行忽略。）
  list.advance(entry.id, progressed)
}

/**
 * 把一个时间戳格式成本地时间（只到分钟）。
 *
 * @param {number} ms
 * @returns {string|null}
 */
function localTimeOf(ms) {
  if (!Number.isFinite(ms)) return null
  try {
    const date = new Date(ms)
    const pad = value => String(value).padStart(2, '0')
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
      + `${pad(date.getHours())}:${pad(date.getMinutes())}`
  } catch {
    return null
  }
}

/**
 * 说明这个汇聚点里有几个成员处于「已停用」状态。
 *
 * `healthOf()` 只返回启用的成员，所以「全部被挡」的错误里看不到停用的那些。
 * 实测踩过：buddy 与 loomy 明明可用，却被自己停用了，而错误只列出
 * qodercn 和 trae 两个耗尽的成员——用户完全看不出问题在哪。
 *
 * @param {object} entry 汇聚点
 * @returns {string}
 */
function describeDisabled(entry) {
  const disabled = (entry?.members ?? []).filter(member => member.enabled === false)
  if (disabled.length === 0) return ''
  const names = disabled.map(member => `${member.provider}/${member.model}`).join('、')
  return `\n另有 ${disabled.length} 个成员已停用：${names}`
    + '\n在配置页启用它们即可立刻恢复（这些没有试过，不代表不可用）。'
}

/**
 * 拼「全部成员都失败」的错误信息。
 *
 * 一行一个成员，带上类别、上游原文、以及（若被阻断）恢复时刻：
 *
 *   every member of "deepseek-flash" failed:
 *     - trae/deepseek-v4.1-flash (rate_limit) 恢复 01:31: trae: ... rate limit ... (code=4011)
 *     - raccoon/sn-... (quota) 恢复 12-13 00:00: raccoon: 积分余额不足，请充值后重试
 *
 * 为什么要这么细：`(unknown)`/`(quota)` 单独一个词无法支撑任何决策——
 * 用户既不知道该等一小时还是等到明天，也不知道是自己该去充值还是加账号。
 *
 * @param {string} model
 * @param {Array<{label: string, kind: string, detail: string, blockedUntil: number|null}>} tried
 * @returns {string}
 */
function describeAllFailed(model, tried) {
  const rows = tried.map(item => {
    const until = localTimeOf(item.blockedUntil)
    const when = until === null ? '' : ` 恢复 ${until}`
    // 上游原文可能很长（整段 HTML/JSON），只留头一段，够判断即可。
    const detail = item.detail === '' ? '' : `: ${item.detail.split(/\\r?\\n/)[0].slice(0, 300)}`
    return `  - ${item.label} (${item.kind})${when}${detail}`
  })

  // 全部被阻断时再给一句总结：最近的恢复时刻，省得用户自己比。
  const recoveries = tried
    .map(item => item.blockedUntil)
    .filter(ms => Number.isFinite(ms))
  const allBlocked = recoveries.length === tried.length && tried.length > 0
  const soonest = allBlocked ? localTimeOf(Math.min(...recoveries)) : null
  const tail = soonest === null
    ? ''
    : `\n所有成员当前都被限制，最近一个将在 ${soonest} 恢复。`

  return `every member of "${model}" failed:\n${rows.join('\n')}${tail}`
}

/**
 * 对一个成员跑一次，返回结果摘要。
 *
 * @returns {AsyncGenerator<object, {ok: boolean, kind?: string, detail?: string}>}
 */
async function * attemptOnce({ runtime, member, request, logger }) {
  let sawFinish = false
  let ok = false
  let kind = 'unknown'

  try {
    const { prepared, options } = await runtime.prepareInference({
      provider: member.provider,
      model: member.model,
      messages: request.messages,
      signal: request.signal,
      reasoningEffort: request.reasoningEffort,
      maxTokens: request.maxTokens,
      tools: request.tools,
    })
    for await (const chunk of prepared.stream(options)) {
      if (chunk.type === 'finish') {
        sawFinish = true
        if (chunk.reason?.kind === 'stop') {
          ok = true
          yield chunk
          continue
        }
        if (chunk.reason?.kind === 'aborted') {
          yield chunk
          return { ok: false, kind: 'aborted', detail: chunk.reason.failure?.message }
        }
        kind = classifyError(chunk.reason?.failure)
        return { ok: false, kind, detail: chunk.reason?.failure?.message }
      }
      yield chunk
    }
  } catch (error) {
    kind = classifyError(error)
    const detail = String(error?.message ?? error)
    // 适配器自己的 bug（未包装的 TypeError）重试同一项必然复现。
    if (error instanceof TypeError || error instanceof ReferenceError) {
      logger?.warn?.(`poller: ${member.provider} adapter bug (${error?.constructor?.name}): ${detail}`)
      kind = 'unavailable'
    }
    return { ok: false, kind, detail }
  }

  if (ok) return { ok: true }
  if (!sawFinish) return { ok: false, kind: 'empty', detail: 'stream ended without a finish chunk' }
  return { ok: false, kind, detail: 'finished without a stop reason' }
}

/**
 * 把一次错误归一化成便于阅读的类别。
 *
 * 判据沿用实测校正过的版本，只用于日志与「是否跳过同渠道其余项」。
 *
 * @param {any} error
 * @returns {string}
 */
export function classifyError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const status = Number.isInteger(error?.status) ? error.status : undefined
  const message = String(error?.message ?? '')

  /*
   * 先看上游**原文**里的限流措辞，再看包装层给的 code。
   *
   * 实测踩过：trae 的 4011 是「软限流」（渠道包自己按 1 小时记录），
   * 但它最终可能被包成一个 QUOTA 类的 code。严格按 code 判就会当成
   * 「额度用尽」阻断到**次日零点** —— 一个只是被限流一小时的账号，
   * 在界面上被停用 15 个小时，看起来就像「这个渠道废了」。
   *
   * 上游自己说了 "rate limit"，那就是限流，别信包装层的 code。
   */
  if (/限流|频繁|rate[\s_-]?limit|too many requests|frequency|异常调用|exceeded.*(?:rate|frequency)/i.test(message)) {
    return 'rate_limit'
  }

  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || code === 'QUOTA_EXCEEDED') return 'quota'
  if (code === 'RATE_LIMIT' || status === 429) return 'rate_limit'
  if (code === 'AUTH' || code === 'ACCOUNT_TOKEN_INVALID' || code === 'ACCOUNT_SIGN_IN_REQUIRED'
    || code === 'INVALID_CREDENTIAL' || status === 401 || status === 403) return 'auth'
  if (code === 'REGION_BLOCKED' || status === 451) return 'region'
  if (code === 'TIMEOUT' || status === 408) return 'timeout'
  if (code === 'TRANSPORT') return 'transport'
  if (code === 'EMPTY_RESPONSE' || /empty (?:response|reply)/i.test(message)) return 'empty'
  /*
   * 上下文超限。这类错误是**请求**的问题，不是成员的问题，所以单独成一类：
   * 轮询器据此不再去试别的成员（见 FATAL_KINDS），HTTP 层也会回 400 而不是 502。
   *
   * 实测原话长这样：
   *   buddy: 内容过长，请精简或新建任务 prompt is too long: 1048843 tokens > 1048576 maximum
   */
  if (code === 'CONTEXT_LENGTH' || code === 'PROMPT_TOO_LONG'
    || /prompt is too long|内容过长|上下文过长|context[_ ]length|maximum context|too many tokens|exceeds? the (?:maximum )?context|reduce the (?:length|size) of/i.test(message)) {
    return 'context_length'
  }
  if (/pricingUrl|pricing\?client|model_error/i.test(message)) return 'quota'
  /*
   * 额度/余额耗尽。中文渠道的说法很不统一，实测见过：
   *   raccoon: 积分余额不足，请充值后重试        ← 之前漏了这条，落到 unknown
   *   trae:    exceeded the quota
   *   其它:    额度已用尽 / 没有可用权益 / 余额不足
   * 漏判的代价不只是提示不准：成员不会被隔离，于是每次请求都先去撞一遍。
   * `status === 402`（Payment Required）同理。
   */
  if (status === 402
    || /额度|权益|quota|credit|用尽|耗尽|积分(?:余额)?不足|积分用尽|余额不足|余额不够|充值|insufficient (?:credit|balance|quota|funds|points)|out of (?:credits?|quota)/i.test(message)) {
    return 'quota'
  }
  if (/限流|频繁|rate limit|frequency|too many|异常调用|exceeded.*(?:rate|frequency)/i.test(message)) return 'rate_limit'
  if (/登录|token.*(?:失效|过期)|unauthorized|sign in/i.test(message)) return 'auth'
  if (/模型.*不可用|not allowed for user type|service info not found|不支持该模型|no such model|unknown model|model.*not.*(?:found|available)/i.test(message)) return 'unavailable'
  if (/请求被拦截|request illegal|forbidden|blocked/i.test(message)) return 'region'
  if (code === 'SERVER' || (status !== undefined && status >= 500)) return 'server'
  return 'unknown'
}

/**
 * 每日签到：把各渠道的「每日免费额度」领掉。
 *
 * ## 为什么需要它
 *
 * 白嫖渠道的模型大多每天发一笔积分，**不领就作废**。而领的动作在渠道自己那边
 * 是「签到」——每天一次。手动点十几个渠道毫无意义，所以这里做两件事：
 *
 *   1. **一键全部**：一次请求把支持签到的渠道全领一遍
 *   2. **每日自动**：每天自动跑一次，跑过就不再重复
 *
 * ## 哪些渠道能签到
 *
 * 不是每个渠道都有签到。对不支持的渠道发 `credits.claimAll` 只会拿到错误，
 * 而错误在界面上表现为「这张卡坏了」——所以先查表（口径取自 OFM 的
 * `CHANNEL_CREDITS`：`claim` 为真才试）。
 *
 * ## 结果怎么记
 *
 * 一个渠道的返回里每个账号一个 `outcome`：
 *
 *   - `claimed`          —— 这次真领到了
 *   - `already-claimed`  —— 今天已经领过（不是失败）
 *   - `inactive`         —— 签到活动没开
 *   - `failed`           —— 失败
 *
 * 界面上「N 个今天已领」= `coversToday` 的合计（claimed + already-claimed），
 * 因为对用户来说这两种都是「今天的额度到手了」。
 *
 * @module lib/checkin.js
 */

import fs from 'node:fs'
import path from 'node:path'

/** 状态文件版本。 */
export const CHECKIN_VERSION = 1

/** 自动签到的检查间隔（毫秒）。 */
export const CHECKIN_TICK_MS = 5 * 60 * 1000

/**
 * 本地日期，形如 `2026-11-29`。
 *
 * 不用 `toISOString()`：那是 UTC 日期，东八区凌晨 0-8 点会算成前一天，
 * 导致「今天已经签过」判断在早上失效、一天签两次。
 *
 * @param {number} [now]
 * @returns {string}
 */
export function localDateKey(now = Date.now()) {
  const date = new Date(now)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 签到状态的持久化存储。
 *
 * 单独一个文件（`checkin.json`）而不是塞进 `settings.json`：
 * 这是**运行时状态**（每天都会变），写进配置文件会让用户看到配置频繁变动，
 * 也让「配置已被手改」这类判断变得混乱。
 */
export class CheckinStore {
  /**
   * @param {object} options
   * @param {string} options.file - checkin.json 的绝对路径
   * @param {object} [options.logger]
   */
  constructor({ file, logger }) {
    this.file = file
    this.logger = logger ?? console
    this.state = this.load()
  }

  /** 读盘；损坏或缺失都当作「从没跑过」。 */
  load() {
    const empty = { version: CHECKIN_VERSION, lastRunAt: null, lastRunDate: null, lastResult: null }
    try {
      if (!fs.existsSync(this.file)) return empty
      const raw = fs.readFileSync(this.file, 'utf8')
      if (raw.trim() === '') return empty
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
      return {
        version: CHECKIN_VERSION,
        lastRunAt: Number.isFinite(parsed.lastRunAt) ? parsed.lastRunAt : null,
        lastRunDate: typeof parsed.lastRunDate === 'string' ? parsed.lastRunDate : null,
        lastResult: parsed.lastResult !== null && typeof parsed.lastResult === 'object'
          ? parsed.lastResult
          : null,
      }
    } catch (error) {
      this.logger.warn?.(`checkin: ${this.file} 不可读（${error?.message ?? error}），按未签到处理`)
      return empty
    }
  }

  /** 原子落盘。写失败不该让签到本身失败，只告警。 */
  persist() {
    try {
      const dir = path.dirname(this.file)
      const temp = `${this.file}.tmp-${process.pid}`
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(temp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 })
      if (process.platform === 'win32' && fs.existsSync(this.file)) fs.rmSync(this.file, { force: true })
      fs.renameSync(temp, this.file)
    } catch (error) {
      this.logger.warn?.(`checkin: 无法写入 ${this.file}（${error?.message ?? error}）`)
    }
  }

  /** 今天是否已经跑过（本地日期）。 */
  ranToday(now = Date.now()) {
    return this.state.lastRunDate === localDateKey(now)
  }

  /** 记录一次运行结果并落盘。 */
  record(result) {
    this.state = {
      version: CHECKIN_VERSION,
      lastRunAt: result.at,
      lastRunDate: localDateKey(result.at),
      lastResult: result,
    }
    this.persist()
    return this.state
  }
}

/**
 * 从 pack 的 `credits.claimAll` 返回里抽出可读的统计。
 *
 * pack 返回 `{ results: [{accountId, nickname, outcome}], summary: {...} }`，
 * 但形状在不同渠道间可能略有差异，所以每个字段都兜底。
 *
 * @param {any} value
 * @returns {{accounts: number, claimed: number, alreadyClaimed: number, inactive: number, failed: number, coversToday: number, credits: number}}
 */
export function summarizeClaim(value) {
  const summary = value?.summary ?? {}
  const numeric = key => (Number.isFinite(summary[key]) ? summary[key] : 0)

  const results = Array.isArray(value?.results) ? value.results : []
  // 只有在 pack 没给 summary 时才自己数一遍
  if (Object.keys(summary).length === 0 && results.length > 0) {
    let claimed = 0
    let alreadyClaimed = 0
    let inactive = 0
    let failed = 0
    let credits = 0
    for (const row of results) {
      const kind = row?.outcome?.kind
      if (kind === 'claimed') {
        claimed += 1
        if (Number.isFinite(row?.outcome?.credit)) credits += row.outcome.credit
      } else if (kind === 'already-claimed') alreadyClaimed += 1
      else if (kind === 'inactive') inactive += 1
      else failed += 1
    }
    return {
      accounts: results.length,
      claimed,
      alreadyClaimed,
      inactive,
      failed,
      coversToday: claimed + alreadyClaimed,
      credits,
    }
  }

  const claimed = numeric('claimed')
  const alreadyClaimed = numeric('alreadyClaimed')
  return {
    accounts: results.length,
    claimed,
    alreadyClaimed,
    inactive: numeric('inactive'),
    failed: numeric('failed'),
    // coversToday 缺失时用 claimed + alreadyClaimed 兜底
    coversToday: Number.isFinite(summary.coversToday) ? summary.coversToday : claimed + alreadyClaimed,
    credits: numeric('totalCredit'),
  }
}

/**
 * 对一组渠道跑一次签到。
 *
 * 单个渠道失败不影响其它渠道——这正是「一键全部」该有的行为：能领的先领，
 * 领不到的记下原因。
 *
 * @param {object} options
 * @param {{call: Function}} options.rpc
 * @param {string[]} options.providers - 要尝试的渠道（调用方已过滤掉不支持/未登录的）
 * @param {object} [options.logger]
 * @param {(value: any, provider: string) => any} [options.claim] - 领取函数，便于测试注入
 * @param {number} [options.concurrency] - 同时打几个渠道
 * @returns {Promise<object>} 可持久化的结果
 */
export async function runCheckin({ rpc, providers, logger, claim, concurrency = 3 }) {
  const claimOne = claim ?? (async provider => rpc.call(
    'credits.claimAll',
    { provider },
    { timeoutMs: 180_000 },
  ))

  const at = Date.now()
  const rows = []
  let cursor = 0

  /** 取下一个任务的游标（并发工作者共用）。 */
  const next = () => {
    if (cursor >= providers.length) return null
    const index = cursor
    cursor += 1
    return index
  }

  /** 一个工作者：不停地领下一个渠道，直到取完。 */
  const worker = async () => {
    while (true) {
      const index = next()
      if (index === null) return
      const provider = providers[index]
      try {
        const value = await claimOne(provider)
        rows[index] = { provider, ok: true, ...summarizeClaim(value) }
        logger?.info?.(
          `checkin: ${provider} → 今天已领 ${rows[index].coversToday} 个账号`
          + (rows[index].failed > 0 ? `，失败 ${rows[index].failed}` : ''),
        )
      } catch (error) {
        rows[index] = {
          provider,
          ok: false,
          error: String(error?.message ?? error).slice(0, 300),
          accounts: 0,
          claimed: 0,
          alreadyClaimed: 0,
          inactive: 0,
          failed: 0,
          coversToday: 0,
          credits: 0,
        }
        logger?.warn?.(`checkin: ${provider} 失败：${rows[index].error}`)
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, providers.length)) }, worker),
  )

  const ok = rows.filter(row => row?.ok === true)
  const failed = rows.filter(row => row?.ok === false)
  const sum = key => ok.reduce((total, row) => total + (Number.isFinite(row[key]) ? row[key] : 0), 0)

  return {
    at,
    date: localDateKey(at),
    providers: rows.filter(row => row !== undefined),
    summary: {
      /** 支持的渠道数 */
      supported: providers.length,
      /** 成功的渠道数 */
      ok: ok.length,
      /** 失败的渠道数 */
      failed: failed.length,
      /** 今天已领的账号数（含本来就领过的） */
      accountsCovered: sum('coversToday'),
      /** 这次真正领到的账号数 */
      accountsClaimed: sum('claimed'),
      /** 这次真正领到的积分合计 */
      credits: sum('credits'),
      /** 失败/未开的账号数 */
      accountsFailed: sum('failed') + sum('inactive'),
    },
  }
}

/**
 * 自动签到的调度器。
 *
 * 语义：**每天最多跑一次**。服务可能不是全天开着，所以不按「某个时刻」触发，
 * 而是每次 tick 检查「今天跑过没有」——今天没跑过就跑。
 * 这比「每天 0 点触发」实用：0 点时机器多半没开。
 *
 * @param {object} options
 * @param {() => Promise<object>} options.run - 真正执行签到并返回结果
 * @param {() => boolean} options.enabled - 是否启用
 * @param {() => boolean} options.ranToday - 今天是否已跑过
 * @param {object} [options.logger]
 * @param {number} [options.tickMs]
 * @param {boolean} [options.runOnStart] - 启动后立刻检查一次
 * @returns {() => void} 停止函数
 */
export function startCheckinScheduler({
  run,
  enabled,
  ranToday,
  logger,
  tickMs = CHECKIN_TICK_MS,
  runOnStart = true,
}) {
  let busy = false
  let timer = null

  /** 检查一次：该跑就跑。 */
  const tick = async () => {
    if (busy) return
    try {
      if (!enabled()) return
      if (ranToday()) return
      busy = true
      logger?.info?.('checkin: 今天还没签到，开始自动签到')
      const result = await run()
      logger?.info?.(
        `checkin: 自动签到完成 —— ${result.summary.ok}/${result.summary.supported} 个渠道，`
        + `今天已领 ${result.summary.accountsCovered} 个账号`,
      )
    } catch (error) {
      logger?.warn?.(`checkin: 自动签到失败：${error?.message ?? error}`)
    } finally {
      busy = false
    }
  }

  timer = setInterval(() => void tick(), tickMs)
  // 不让这个定时器拖住进程退出
  timer.unref?.()

  if (runOnStart) {
    // 启动后稍等再跑：让渠道包先把凭据加载完，避免一上来就撞「未登录」
    const kickoff = setTimeout(() => void tick(), 8000)
    kickoff.unref?.()
  }

  return () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
}

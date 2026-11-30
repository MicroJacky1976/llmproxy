/**
 * 凭据服务：`ctx.credentials` 的独立实现。
 *
 * channel-pack 的 13 个渠道把登录令牌、refresh token 全部存进这个服务，用法只有四个
 * 方法（数字来自静态清点：resolve 98 次、set 53 次、unset 8 次、describe 6 次）：
 *
 *   resolve(ref)  → { value: string, source: string } | undefined
 *   set(ref, value)          // value 是字符串，多数是 JSON
 *   unset(ref)
 *   describe(ref) → { configured: boolean, source: string }
 *
 * 真实服务把值写进宿主凭据库（钥匙串 / DPAPI）。独立运行时我们写一个本机文件，
 * 权限 0600。这比钥匙串弱，但**明示**：README 与启动日志都会说明凭据落在哪里。
 *
 * 一个刻意的设计：`source` 字段如实报告 `'file'`，因为 pack 会把它在 UI 上显示为
 * 「凭据来源」。谎报成 `'keychain'` 会让用户以为凭据被系统保护了。
 *
 * @module lib/credentials.js
 */

import fs from 'node:fs'
import path from 'node:path'

/** 凭据文件名。 */
const FILE = 'credentials.json'

/**
 * 一个基于文件的凭据存储。
 *
 * 写入策略：每次 `set`/`unset` 立即落盘（渠道的 refresh token 轮换必须持久，
 * 否则进程重启后旧 token 已失效、新 token 没存，用户被迫重新登录）。
 * 落盘用「临时文件 + rename」保证原子性，崩溃不会留下半个 JSON。
 */
export class FileCredentialStore {
  /**
   * @param {object} options
   * @param {string} options.dir - 数据目录
   * @param {object} [options.logger]
   */
  constructor({ dir, logger }) {
    this.dir = dir
    this.logger = logger ?? console
    this.file = path.join(dir, FILE)
    /** @type {Record<string, string>} */
    this.entries = {}
    this.load()
  }

  /** 从磁盘读入；损坏的文件降级为「空」并告警，绝不让进程起不来。 */
  load() {
    try {
      if (!fs.existsSync(this.file)) return
      const raw = fs.readFileSync(this.file, 'utf8')
      if (raw.trim() === '') return
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string') this.entries[key] = value
        }
      }
    } catch (error) {
      this.logger.warn?.(`credentials: ${this.file} is unreadable (${error?.message ?? error}); starting empty`)
    }
  }

  /** 原子落盘，权限 0600。 */
  flush() {
    const payload = JSON.stringify(this.entries, null, 2)
    const temp = `${this.file}.tmp-${process.pid}`
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 })
      // Windows 的 rename 在目标存在时会失败，先删；两个调用之间没有原子性，
      // 但 temp 已经完整写好，最坏情况是丢一次更新而不是留半个文件。
      if (process.platform === 'win32' && fs.existsSync(this.file)) fs.rmSync(this.file, { force: true })
      fs.renameSync(temp, this.file)
      if (process.platform !== 'win32') fs.chmodSync(this.file, 0o600)
    } catch (error) {
      this.logger.error?.(`credentials: failed to write ${this.file}: ${error?.message ?? error}`)
      try { fs.rmSync(temp, { force: true }) } catch { /* 清不掉就算了 */ }
      throw error
    }
  }

  /**
   * `ctx.credentials.resolve`
   * @param {string} ref
   * @returns {Promise<{value: string, source: string}|undefined>}
   */
  async resolve(ref) {
    const value = this.entries[normalizeRef(ref)]
    if (value === undefined) return undefined
    return { value, source: 'file' }
  }

  /**
   * `ctx.credentials.set`
   * @param {string} ref
   * @param {string} value
   */
  async set(ref, value) {
    const key = normalizeRef(ref)
    if (typeof value !== 'string') {
      throw new TypeError(`credentials.set("${key}"): value must be a string`)
    }
    this.entries[key] = value
    this.flush()
  }

  /**
   * `ctx.credentials.unset`
   * @param {string} ref
   */
  async unset(ref) {
    const key = normalizeRef(ref)
    if (this.entries[key] === undefined) return
    delete this.entries[key]
    this.flush()
  }

  /**
   * `ctx.credentials.describe`
   * @param {string} ref
   * @returns {Promise<{configured: boolean, source: string}>}
   */
  async describe(ref) {
    const key = normalizeRef(ref)
    const configured = this.entries[key] !== undefined
    return { configured, source: configured ? 'file' : '' }
  }

  /** 已配置的引用名，供诊断与设置面使用。 */
  keys() {
    return Object.keys(this.entries).sort()
  }
}

/**
 * 引用归一化。
 *
 * 引用本身就是字符串（见 `shim/dsh-credentials.js`），但真实服务允许带前后空白，
 * 且不同渠道可能用不同的引号风格复用同一个名字。这里只做 trim，不做其它改写——
 * 改写会让两个本该是同一个的引用悄悄分家。
 */
function normalizeRef(ref) {
  if (typeof ref !== 'string') throw new TypeError('credentials: a credential reference must be a string')
  const trimmed = ref.trim()
  if (trimmed === '') throw new TypeError('credentials: a credential reference must not be empty')
  return trimmed
}

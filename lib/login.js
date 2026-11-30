/**
 * 登录流程：照 OFM 的实际实现。
 *
 * ## 真实流程（从 dsh-our-free-model 的 client.js 逐行读出来的）
 *
 * OFM 的渠道页只有一个「添加账号」按钮，背后是三步：
 *
 *   1. `account.create({ provider })`               → `{ accountId, loginUrl }`
 *   2. 打开 `loginUrl`（浏览器 OAuth / 扫码页）
 *   3. 每 3 秒 `login.poll({ accountId, provider })` → `{ done, success?, login?, error? }`
 *      直到 `done: true`；超过 10 分钟视为链接过期。
 *
 * **没有单独的短信分支。** 我第一版凭空发明了 `login.start` / `login.sendSms` /
 * `login.submitSms` 三个端点，还在 UI 上做了手机号表单——而 OFM 的客户端代码里
 * `sendSms` / `submitSms` / `needsSms` 出现次数都是 0。那是凭想象设计的东西，
 * 不可能和真实渠道对上。现在按真实流程重写。
 *
 * 短信验证码确实存在（pack 的 RPC 里有 `login.sendSms` / `login.submitSms`），
 * 但它由**渠道自己的登录页**处理（`loginUrl` 打开的就是那个页面），
 * 插件侧不需要也不应该替它收集手机号。
 *
 * ## 为什么轮询上限是 10 分钟
 *
 * pack 自己对一条待登录链接只保留 10 分钟。轮询超过这个窗口只会拿到
 * 已经失效的 `accountId`，所以在客户端侧先停，比等上游报错更诚实。
 *
 * @module lib/login.js
 */

import { RPC } from './rpc.js'

/** 轮询上限：与 pack 保留登录链接的窗口一致。 */
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/** 轮询间隔：与 OFM 客户端一致。 */
export const LOGIN_POLL_INTERVAL_MS = 3000

/**
 * 发起一次登录。
 *
 * @param {object} options
 * @param {{call: Function}} options.rpc
 * @param {string} options.provider
 * @returns {Promise<{accountId: string, loginUrl: string, startedAt: number}>}
 */
export async function beginLogin({ rpc, provider }) {
  const value = await rpc.call(RPC.accountCreate, { provider }, { timeoutMs: 90_000 })
  const accountId = typeof value?.accountId === 'string' ? value.accountId : ''
  if (accountId === '') {
    // OFM 在这里抛 `bad-answer`：把上游的畸形回复当成一次明确的失败，
    // 而不是让 UI 拿着空 id 去轮询一个不存在的账号。
    throw new Error(`${provider}: account.create returned no accountId (got ${JSON.stringify(value)})`)
  }
  return {
    accountId,
    loginUrl: typeof value?.loginUrl === 'string' ? value.loginUrl : '',
    startedAt: Date.now(),
  }
}

/**
 * 查询一次登录进度。
 *
 * @param {object} options
 * @param {{call: Function}} options.rpc
 * @param {string} options.provider
 * @param {string} options.accountId
 * @returns {Promise<{done: boolean, success?: boolean, login?: string, error?: string}>}
 */
export async function pollLogin({ rpc, provider, accountId }) {
  const value = await rpc.call(RPC.loginPoll, { provider, accountId })
  return {
    done: value?.done === true,
    ...value?.success === undefined ? {} : { success: value.success === true },
    ...typeof value?.login === 'string' ? { login: value.login } : {},
    ...typeof value?.error === 'string' && value.error !== '' ? { error: value.error } : {},
  }
}

/**
 * 一次登录会话的完整状态机。
 *
 * 把「轮询到完成」这件事从 UI 里拿出来，是因为它有三个边界情况容易写错：
 * 超时、失败、以及用户中途离开页面。放在这里可以用一个 `tick()` 表达，
 * 且 CLI 与页面共用同一份逻辑。
 */
export class LoginSession {
  /**
   * @param {object} options
   * @param {{call: Function}} options.rpc
   * @param {string} options.provider
   * @param {string} options.accountId
   * @param {string} [options.loginUrl]
   * @param {number} [options.startedAt]
   * @param {() => number} [options.now] - 可注入的时钟，便于测试
   */
  constructor({ rpc, provider, accountId, loginUrl = '', startedAt, now = () => Date.now() }) {
    this.rpc = rpc
    this.provider = provider
    this.accountId = accountId
    this.loginUrl = loginUrl
    this.startedAt = startedAt ?? now()
    this.now = now
    /** 'pending' | 'done' | 'failed' | 'expired' */
    this.state = 'pending'
    this.result = null
  }

  /** 是否还在等待。 */
  isPending() {
    return this.state === 'pending'
  }

  /** 还剩多少毫秒过期。 */
  remainingMs() {
    return Math.max(0, this.startedAt + LOGIN_TIMEOUT_MS - this.now())
  }

  /**
   * 推进一步。
   *
   * @returns {Promise<{state: string, done: boolean, login?: string, error?: string}>}
   */
  async tick() {
    if (this.state !== 'pending') {
      return { state: this.state, done: true, ...this.result ?? {} }
    }
    if (this.remainingMs() === 0) {
      this.state = 'expired'
      this.result = { error: `the login link expired after ${Math.round(LOGIN_TIMEOUT_MS / 60_000)} minutes` }
      return { state: this.state, done: true, ...this.result }
    }

    let value
    try {
      value = await pollLogin({ rpc: this.rpc, provider: this.provider, accountId: this.accountId })
    } catch (error) {
      // 一次轮询失败不代表登录失败：链接可能还在走，浏览器可能刚提交。
      // OFM 的客户端也是这么处理的（catch 之后继续轮询）。
      return { state: 'pending', done: false, error: String(error?.message ?? error) }
    }

    if (value.done !== true) {
      // 上游明确报错时收工；否则继续等。
      if (value.error !== undefined) {
        this.state = 'failed'
        this.result = { error: value.error }
        return { state: this.state, done: true, ...this.result }
      }
      return { state: 'pending', done: false }
    }

    if (value.success === false) {
      this.state = 'failed'
      this.result = { error: value.error ?? 'the channel reported the login did not complete' }
      return { state: this.state, done: true, ...this.result }
    }

    this.state = 'done'
    this.result = value.login === undefined ? {} : { login: value.login }
    return { state: this.state, done: true, ...this.result }
  }
}

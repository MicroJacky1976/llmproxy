/**
 * channel-pack RPC 客户端：配置页的后端。
 *
 * pack 把全部管理能力（账号、登录、短信、积分、模型黑名单、渠道启停、网关开关…）
 * 实现成一套 JSON-RPC，形状是：
 *
 *     POST /api/channel-pack
 *     { type: "client-request", rpcId: "<uuid>", method: "channel-pack",
 *       payload: { method: "account.list", payload: { ... } } }
 *
 * 回复：
 *
 *     { type: "server-response", rpcId: "<同一个>",
 *       result: { ok: true, data } | { ok: false, error: { code, message, details } } }
 *
 * 本模块做三件事：
 *
 * 1. 提供一个 `call(rpcMethod, payload)` 的**进程内**调用方式——不绕 HTTP，
 *    直接构造一个 `Request` 交给 `ConnectionService.dispatch()`。这样 CLI/测试
 *    与配置页走的是同一条代码路径，不会出现「页面能点、脚本不行」。
 * 2. 把 RPC 的名字与参数**类型化**（`listAccounts` / `startLogin` / …），
 *    让调用方不必记住 60 个字符串。
 * 3. 把结果里的 `ok:false` 变成抛错，但保留 `code` 与 `details`——pack 的失败
 *    信息很有用（「该账号今日积分已领」「验证码错误」），丢掉就是自断诊断能力。
 *
 * @module lib/rpc.js
 */

import crypto from 'node:crypto'

/** pack 注册 RPC 的路径与协议名，与 pack.js 里的常量一一对应。 */
export const RPC_PATH = '/api/channel-pack'
export const RPC_PROTOCOL = 'channel-pack'

/** 一次 RPC 失败的形状。 */
export class RpcError extends Error {
  /**
   * @param {string} method - RPC 方法名，便于定位
   * @param {{code?: string, message?: string, details?: object}} error
   */
  constructor(method, error) {
    const message = typeof error?.message === 'string' && error.message !== ''
      ? error.message
      : `RPC "${method}" failed`
    super(message)
    this.name = 'RpcError'
    this.rpcMethod = method
    this.code = typeof error?.code === 'string' ? error.code : 'unknown'
    this.details = error?.details ?? {}
  }
}

/**
 * 一套 RPC 调用接口。
 *
 * @param {object} options
 * @param {import('./connection.js').ConnectionService} options.connection
 */
export function createRpcClient({ connection }) {
  /**
   * 调一个 RPC。
   *
   * @param {string} method - 如 `account.list`
   * @param {object} [payload]
   * @param {object} [options]
   * @param {number} [options.timeoutMs] - 超时；`account.create` 这类要等浏览器
   *   授权的调用需要远长于默认值（OFM 给 90 秒）
   * @returns {Promise<any>} `result.value`（pack 把业务数据放在这里）
   * @throws {RpcError} pack 返回 `ok:false` 时
   */
  async function call(method, payload = {}, options = {}) {
    const rpcId = `llmproxy-${crypto.randomUUID()}`
    const body = JSON.stringify({
      type: 'client-request',
      rpcId,
      method: RPC_PROTOCOL,
      payload: { method, payload },
    })
    const signal = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? AbortSignal.timeout(options.timeoutMs)
      : undefined
    const request = new Request(`http://127.0.0.1${RPC_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      ...signal === undefined ? {} : { signal },
    })

    let response
    try {
      response = await connection.dispatch(RPC_PATH, request)
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new RpcError(method, {
          code: 'timeout',
          message: `RPC "${method}" did not answer within ${options.timeoutMs}ms`,
        })
      }
      throw error
    }
    if (response === null) {
      throw new RpcError(method, {
        code: 'no-endpoint',
        message: `no handler is registered for ${RPC_PATH}; the channel pack did not mount its RPC `
          + `(it needs the "connection" service at load time)`,
      })
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new RpcError(method, { code: 'http-error', message: `HTTP ${response.status}: ${text.slice(0, 200)}` })
    }
    let envelope
    try {
      envelope = await response.json()
    } catch {
      throw new RpcError(method, { code: 'bad-response', message: 'the RPC reply was not JSON' })
    }
    if (envelope?.type !== 'server-response' || envelope?.rpcId !== rpcId) {
      throw new RpcError(method, {
        code: 'bad-envelope',
        message: `unexpected reply envelope (rpcId ${envelope?.rpcId ?? 'missing'} vs ${rpcId})`,
      })
    }
    const result = envelope.result
    if (result?.ok === false) throw new RpcError(method, result.error)
    // ⚠ pack 把业务数据放在 **`result.value`** 而不是 `result.data`。
    // 第一版按 `data` 取，于是每个调用都返回 `{ok:true, value:{...}}` 这个包装本身
    // ——调用方拿到的是一个「成功」的空壳，字段全在下一层，非常难察觉。
    // 这里对两种形状都放宽，但优先 `value`。
    if (result?.value !== undefined) return result.value
    if (result?.data !== undefined) return result.data
    return result
  }

  return { call }
}

/**
 * 配置页需要的全部 RPC，按用途分组并带上参数说明。
 *
 * 这些名字是从 pack.js 的 `case "…": {` 分支里逐个抄出来的，不是猜的。
 * 把它们集中在这里的用途有两个：让页面与 CLI 共用一份清单，以及在 pack 升级
 * 改名时**一处失败**而不是散落各处。
 */
export const RPC = Object.freeze({
  // ── 账号 ──
  accountList: 'account.list',
  accountCreate: 'account.create',
  accountUpdate: 'account.update',
  accountDelete: 'account.delete',
  accountTest: 'account.test',
  accountRetest: 'account.retest',
  accountRetestAll: 'account.retestAll',
  accountRefresh: 'account.refresh',
  accountReset: 'account.reset',
  accountResetAll: 'account.resetAll',
  accountReorder: 'account.reorder',
  // ── 登录 ──
  loginPoll: 'login.poll',
  loginSendSms: 'login.sendSms',
  loginSubmitSms: 'login.submitSms',
  // ── 渠道 ──
  providerStatus: 'provider.status',
  providerSetEnabled: 'provider.setEnabled',
  providerGetOrder: 'provider.getOrder',
  providerSetOrder: 'provider.setOrder',
  // ── 模型 ──
  modelList: 'model.list',
  modelSetDisabled: 'model.setDisabled',
  modelSetDisabledMany: 'model.setDisabledMany',
  modelSetAllDisabled: 'model.setAllDisabled',
  modelClearDead: 'model.clearDead',
  // ── 积分 / 用量 ──
  creditsStatus: 'credits.status',
  creditsBalances: 'credits.balances',
  creditsClaimAll: 'credits.claimAll',
  usageBadge: 'usage.badge',
  usageTokenLedger: 'usage.tokenLedger',
  // ── 网关 ──
  gatewayGetEnabled: 'gateway.getEnabled',
  gatewaySetEnabled: 'gateway.setEnabled',
  // ── 备份 ──
  backupExport: 'backup.export',
  backupImport: 'backup.import',
  backupStatus: 'backup.status',
})

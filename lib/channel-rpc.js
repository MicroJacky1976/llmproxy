/**
 * 渠道 RPC 客户端：与 OFM 的 client.js 用同一套调用形状。
 *
 * ## 为什么单独一层
 *
 * OFM 的渠道页对每个渠道做四件事：读账号、读模型、读积分、读余额。这四件事各自
 * 需要不同的参数、超时与降级策略（例如「积分」只有部分渠道支持，读失败不该让
 * 整张卡片出错）。把这些收在一处，页面就只剩渲染。
 *
 * ## 从 OFM 抄来的两个决定
 *
 * **1. 积分/余额是可选能力。** OFM 用一张 `CHANNEL_CREDITS` 表声明哪些渠道支持
 * 积分与余额查询。不是每个渠道都有积分体系，对不支持的渠道发请求只会拿到错误，
 * 而错误在界面上表现为「这张卡坏了」——所以必须先查表。
 *
 * **2. `account.create` 要给 90 秒。** 它内部会打开浏览器授权流程并等回调，
 * 默认超时必然不够。OFM 那里写的就是 90_000。
 *
 * @module lib/channel-rpc.js
 */

import { RPC } from './rpc.js'

/**
 * 支持积分 / 余额查询 / 每日签到的渠道。
 *
 * 三个标志互相独立，口径取自 OFM 的 `CHANNEL_CREDITS`：
 *
 *   - `status`   —— 能查积分状态（今日是否已领、连续天数）
 *   - `balances` —— 能查每个账号的余额
 *   - `claim`    —— 能执行每日签到（`credits.claimAll`）
 *
 * ⚠ `claim` 必须单独声明，不能拿 `status` 代替。实测有渠道能查积分但**没有**
 * 签到动作（workbuddy / raccoon），也有渠道只能领不能查（codearts / trae 等）。
 * 对不支持的渠道发 `credits.claimAll` 只会拿到错误，界面上表现为「这张卡坏了」。
 */
export const CHANNEL_CREDITS = Object.freeze({
  codearts: { status: true, balances: true, claim: true },
  buddy: { status: true, balances: true, claim: true },
  workbuddy: { status: true, balances: true },
  lobsterai: { status: true, balances: true, claim: true },
  qoder: { status: true, balances: true, claim: true },
  qodercn: { status: true, balances: true, claim: true },
  trae: { status: true, balances: true, claim: true },
  loomy: { status: true, balances: true, claim: true },
  minimax: { status: true, balances: true, claim: true },
  zcode: { status: true, balances: true, claim: true, unit: 'tokens' },
  raccoon: { status: true, balances: true },
  cline: { status: true, balances: false },
  gemini: { status: false, balances: false },
})

/** 一个渠道是否支持积分查询。 */
export function supportsCredits(provider) {
  return CHANNEL_CREDITS[provider]?.status === true
}

/** 一个渠道是否支持余额查询。 */
export function supportsBalances(provider) {
  return CHANNEL_CREDITS[provider]?.balances === true
}

/** 一个渠道是否支持每日签到。 */
export function supportsClaim(provider) {
  return CHANNEL_CREDITS[provider]?.claim === true
}

/** 支持签到的渠道列表。 */
export function claimableProviders() {
  return Object.keys(CHANNEL_CREDITS).filter(provider => CHANNEL_CREDITS[provider]?.claim === true)
}

/**
 * 读一个渠道的账号。
 *
 * pack 的返回形状是 `{ accounts: [...] }`；每项至少含 `id` / `provider` / `enabled`，
 * 多数还带 `nickname`、`expiresAt`、限流标记。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @returns {Promise<Array<object>>}
 */
export async function listAccounts(rpc, provider) {
  const value = await rpc.call(RPC.accountList, { provider })
  return Array.isArray(value?.accounts) ? value.accounts : []
}

/**
 * 读一个渠道的模型。
 *
 * pack 的返回形状是 `{ models: [...] }`，每项含 `id` / `name` / `disabled`。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @returns {Promise<Array<{id: string, name: string, disabled: boolean}>>}
 */
export async function listModels(rpc, provider) {
  const value = await rpc.call(RPC.modelList, { provider })
  const rows = Array.isArray(value?.models) ? value.models : Array.isArray(value) ? value : []
  return rows.map(model => ({
    id: String(model?.id ?? ''),
    name: String(model?.name ?? model?.id ?? ''),
    disabled: model?.disabled === true,
  }))
}

/**
 * 读一个渠道的积分状态。
 *
 * 不支持积分的渠道返回空数组，**不抛错**——调用方据此决定「不显示这一块」，
 * 而不是「显示一个错误」。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @returns {Promise<Array<object>>}
 */
export async function readCredits(rpc, provider) {
  if (!supportsCredits(provider)) return []
  try {
    const value = await rpc.call(RPC.creditsStatus, { provider })
    return Array.isArray(value?.accounts) ? value.accounts : []
  } catch {
    return []
  }
}

/**
 * 读一个渠道每个账号的**余额**。
 *
 * 与 `credits.status` 是不同的一份数据，别混用：
 *
 *   credits.status   → `{ accounts: [{ status: { totalCredits, todayCredit, streakDays } }] }`
 *   credits.balances → `{ accounts: [{ balance: { total, packages: [...] } }] }`
 *
 * `balance.total` 是「现在还能用多少」，`totalCredits` 是历史累计——
 * 界面上想看的是前者。这个调用比 status 慢得多（要打上游的计费接口），
 * 所以 OFM 给它 90 秒，且只在需要的渠道上调用。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @returns {Promise<Array<object>>}
 */
export async function readBalances(rpc, provider) {
  if (!supportsBalances(provider)) return []
  try {
    const value = await rpc.call(RPC.creditsBalances, { provider }, { timeoutMs: 90_000 })
    return Array.isArray(value?.accounts) ? value.accounts : []
  } catch {
    return []
  }
}

/**
 * 一键领取所有账号的每日积分。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 */
export async function claimCredits(rpc, provider) {
  return rpc.call(RPC.creditsClaimAll, { provider }, { timeoutMs: 120_000 })
}

/**
 * 开关一个渠道。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @param {boolean} enabled
 */
export async function setProviderEnabled(rpc, provider, enabled) {
  return rpc.call(RPC.providerSetEnabled, { provider, enabled })
}

/**
 * 开关一个模型。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @param {string} modelId
 * @param {boolean} disabled
 */
export async function setModelDisabled(rpc, provider, modelId, disabled) {
  return rpc.call(RPC.modelSetDisabled, { provider, modelId, disabled })
}

/**
 * 一次性开关该渠道的全部模型。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @param {boolean} disabled
 */
export async function setAllModelsDisabled(rpc, provider, disabled) {
  return rpc.call(RPC.modelSetAllDisabled, { provider, disabled })
}

/**
 * 删除一个账号。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @param {string} accountId
 */
export async function removeAccount(rpc, provider, accountId) {
  return rpc.call(RPC.accountDelete, { provider, accountId })
}

/**
 * 启用 / 停用一个账号。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @param {string} accountId
 * @param {boolean} enabled
 */
export async function setAccountEnabled(rpc, provider, accountId, enabled) {
  return rpc.call(RPC.accountUpdate, { provider, accountId, enabled })
}

/**
 * 重新检测一个账号的凭据。
 *
 * @param {{call: Function}} rpc
 * @param {string} provider
 * @param {string} accountId
 */
export async function testAccount(rpc, provider, accountId) {
  return rpc.call(RPC.accountTest, { provider, accountId }, { timeoutMs: 60_000 })
}

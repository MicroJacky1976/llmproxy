/**
 * 登录状态机与渠道 RPC 的离线测试。
 *
 * 不联网：`rpc` 全部用桩替代。这一套锁住的是「状态迁移错了不会报错、只会卡住」
 * 的部分——超时、失败、以及一次轮询抛错该不该算登录失败。
 *
 *   node test/login.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { LOGIN_POLL_INTERVAL_MS, LOGIN_TIMEOUT_MS, LoginSession, beginLogin, pollLogin } from '../lib/login.js'
import { CHANNEL_CREDITS, supportsBalances, supportsCredits } from '../lib/channel-rpc.js'

/** 造一个可控时钟 + 桩 rpc。 */
function harness(responses) {
  let clock = 1_000_000
  const calls = []
  const rpc = {
    async call(method, payload) {
      calls.push({ method, payload })
      const next = responses.shift()
      if (next instanceof Error) throw next
      return next
    },
  }
  return {
    rpc,
    calls,
    now: () => clock,
    advance: ms => { clock += ms },
    get time() { return clock },
  }
}

// ── beginLogin ───────────────────────────────────────────────────────────────

test('beginLogin: 用 account.create 拿 accountId 与 loginUrl', async () => {
  const h = harness([{ accountId: 'trae-abc', loginUrl: 'https://example.com/auth' }])
  const session = await beginLogin({ rpc: h.rpc, provider: 'trae' })

  assert.equal(session.accountId, 'trae-abc')
  assert.equal(session.loginUrl, 'https://example.com/auth')
  assert.equal(h.calls[0].method, 'account.create')
  assert.equal(h.calls[0].payload.provider, 'trae')
})

test('beginLogin: 没有 accountId 时明确报错（OFM 的 bad-answer）', async () => {
  const h = harness([{}])
  await assert.rejects(
    () => beginLogin({ rpc: h.rpc, provider: 'trae' }),
    /returned no accountId/,
  )
})

test('beginLogin: loginUrl 缺失时降级为空串而不是失败', async () => {
  const h = harness([{ accountId: 'x-1' }])
  const session = await beginLogin({ rpc: h.rpc, provider: 'x' })
  assert.equal(session.loginUrl, '')
})

// ── pollLogin ────────────────────────────────────────────────────────────────

test('pollLogin: 归一化上游的返回形状', async () => {
  const h = harness([
    { done: false },
    { done: true, success: true, login: 'alice' },
    { done: true, success: false, error: 'denied' },
    { done: true, success: true, error: '' },
  ])
  assert.deepEqual(await pollLogin({ rpc: h.rpc, provider: 'p', accountId: 'a' }), { done: false })
  assert.deepEqual(await pollLogin({ rpc: h.rpc, provider: 'p', accountId: 'a' }), { done: true, success: true, login: 'alice' })
  assert.deepEqual(await pollLogin({ rpc: h.rpc, provider: 'p', accountId: 'a' }), { done: true, success: false, error: 'denied' })
  // 空字符串的 error 不该被当成失败
  assert.deepEqual(await pollLogin({ rpc: h.rpc, provider: 'p', accountId: 'a' }), { done: true, success: true })
})

// ── LoginSession 状态机 ──────────────────────────────────────────────────────

test('LoginSession: 等待中 → 成功', async () => {
  const h = harness([{ done: false }, { done: true, success: true, login: 'alice' }])
  const session = new LoginSession({
    rpc: h.rpc,
    provider: 'p',
    accountId: 'a',
    startedAt: h.time,
    now: h.now,
  })

  assert.equal(session.isPending(), true)
  assert.equal((await session.tick()).state, 'pending')
  const done = await session.tick()
  assert.equal(done.state, 'done')
  assert.equal(done.done, true)
  assert.equal(done.login, 'alice')
  assert.equal(session.isPending(), false)
  // 完成后再 tick 不该再发请求
  const before = h.calls.length
  await session.tick()
  assert.equal(h.calls.length, before)
})

test('LoginSession: 上游明确报错即失败', async () => {
  const h = harness([{ done: true, success: false, error: 'user denied' }])
  const session = new LoginSession({ rpc: h.rpc, provider: 'p', accountId: 'a', startedAt: h.time, now: h.now })
  const result = await session.tick()
  assert.equal(result.state, 'failed')
  assert.equal(result.error, 'user denied')
})

test('LoginSession: done 但 success 缺省时算成功（上游只说完成了）', async () => {
  const h = harness([{ done: true }])
  const session = new LoginSession({ rpc: h.rpc, provider: 'p', accountId: 'a', startedAt: h.time, now: h.now })
  const result = await session.tick()
  assert.equal(result.state, 'done')
})

test('LoginSession: 轮询抛错不算登录失败，继续等', async () => {
  // 这是实测要点：链接可能还在走，一次网络抖动不该把整个登录判死。
  const h = harness([new Error('network blip'), { done: true, success: true }])
  const session = new LoginSession({ rpc: h.rpc, provider: 'p', accountId: 'a', startedAt: h.time, now: h.now })

  const first = await session.tick()
  assert.equal(first.state, 'pending')
  assert.equal(first.done, false)
  assert.match(first.error, /network blip/)

  const second = await session.tick()
  assert.equal(second.state, 'done')
})

test('LoginSession: 超过 10 分钟判过期，且不再发请求', async () => {
  const h = harness([{ done: false }])
  const session = new LoginSession({ rpc: h.rpc, provider: 'p', accountId: 'a', startedAt: h.time, now: h.now })
  await session.tick()
  assert.equal(h.calls.length, 1)

  h.advance(LOGIN_TIMEOUT_MS + 1)
  const result = await session.tick()
  assert.equal(result.state, 'expired')
  assert.match(result.error, /expired/)
  // 过期后不该再打上游
  assert.equal(h.calls.length, 1)
})

test('LoginSession: remainingMs 随时间递减并在 0 处停住', () => {
  const h = harness([])
  const session = new LoginSession({ rpc: h.rpc, provider: 'p', accountId: 'a', startedAt: h.time, now: h.now })
  assert.equal(session.remainingMs(), LOGIN_TIMEOUT_MS)
  h.advance(60_000)
  assert.equal(session.remainingMs(), LOGIN_TIMEOUT_MS - 60_000)
  h.advance(LOGIN_TIMEOUT_MS)
  assert.equal(session.remainingMs(), 0)
})

test('LOGIN_POLL_INTERVAL_MS 与 OFM 一致（3 秒）', () => {
  assert.equal(LOGIN_POLL_INTERVAL_MS, 3000)
})

// ── 渠道能力表 ───────────────────────────────────────────────────────────────

test('CHANNEL_CREDITS: 不是每个渠道都支持积分/余额', () => {
  // 这两条是从 OFM 的表里抄的关键差异，写错会让界面显示一个必然失败的面板
  assert.equal(supportsCredits('gemini'), false)
  assert.equal(supportsBalances('cline'), false)
  assert.equal(supportsCredits('trae'), true)
  assert.equal(supportsBalances('trae'), true)
  // 未知渠道一律不支持，而不是默认支持
  assert.equal(supportsCredits('made-up'), false)
  assert.equal(supportsBalances('made-up'), false)
})

test('CHANNEL_CREDITS: 覆盖 pack 的 13 个渠道', () => {
  const expected = [
    'codearts', 'buddy', 'workbuddy', 'lobsterai', 'qoder', 'qodercn',
    'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini',
  ]
  for (const provider of expected) {
    assert.ok(provider in CHANNEL_CREDITS, `missing ${provider}`)
  }
})

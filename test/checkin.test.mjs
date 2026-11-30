/**
 * 每日签到：状态持久化、结果归一化、并发执行、自动调度。
 *
 * 全离线：RPC 由调用方注入，不碰任何渠道。锁住的是「错了不会报错、
 * 只会悄悄少领」的部分——日期算错会一天签两次，结果归一化错了会显示 0 个。
 *
 *   node test/checkin.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  CHECKIN_VERSION,
  CheckinStore,
  localDateKey,
  runCheckin,
  startCheckinScheduler,
  summarizeClaim,
} from '../lib/checkin.js'
import { CHANNEL_CREDITS, claimableProviders, supportsClaim } from '../lib/channel-rpc.js'

/** 临时目录里的一个文件路径（用完由调用方清掉父目录）。 */
function tempFile(name = 'checkin.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmproxy-checkin-'))
  return { dir, file: path.join(dir, name) }
}

/** 等一个条件成立，超时则报错。 */
async function waitFor(predicate, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  return predicate()
}

// ── 本地日期 ──────────────────────────────────────────────────────────────────

test('localDateKey: 用本地日期，不是 UTC 日期', () => {
  // 这是真实的坑：`toISOString().slice(0,10)` 在东八区凌晨 0-8 点会给出前一天，
  // 于是「今天已经签过」判断失效，一天签两次。
  const morning = new Date(2026, 10, 29, 0, 30, 0) // 本地 11-29 00:30
  assert.equal(localDateKey(morning.getTime()), '2026-11-29')

  const night = new Date(2026, 10, 29, 23, 30, 0)
  assert.equal(localDateKey(night.getTime()), '2026-11-29')
})

test('localDateKey: 跨天会变', () => {
  const before = new Date(2026, 10, 29, 23, 59, 59)
  const after = new Date(2026, 10, 30, 0, 0, 1)
  assert.notEqual(localDateKey(before.getTime()), localDateKey(after.getTime()))
  assert.equal(localDateKey(after.getTime()), '2026-11-30')
})

// ── 结果归一化 ────────────────────────────────────────────────────────────────

test('summarizeClaim: 优先用 pack 给的 summary', () => {
  const out = summarizeClaim({
    results: [
      { accountId: 'a', outcome: { kind: 'claimed', credit: 100 } },
      { accountId: 'b', outcome: { kind: 'already-claimed' } },
    ],
    summary: {
      claimed: 1,
      alreadyClaimed: 1,
      inactive: 0,
      failed: 0,
      coversToday: 2,
      totalCredit: 100,
    },
  })
  assert.equal(out.claimed, 1)
  assert.equal(out.alreadyClaimed, 1)
  assert.equal(out.coversToday, 2, 'claimed + already-claimed 都算「今天已领」')
  assert.equal(out.credits, 100)
  assert.equal(out.accounts, 2)
})

test('summarizeClaim: pack 没给 summary 时自己数', () => {
  // 形状在不同渠道间有差异，缺 summary 不能直接返回 0
  const out = summarizeClaim({
    results: [
      { outcome: { kind: 'claimed', credit: 50 } },
      { outcome: { kind: 'claimed', credit: 30 } },
      { outcome: { kind: 'already-claimed' } },
      { outcome: { kind: 'inactive' } },
      { outcome: { kind: 'failed', message: 'boom' } },
    ],
  })
  assert.equal(out.claimed, 2)
  assert.equal(out.alreadyClaimed, 1)
  assert.equal(out.inactive, 1)
  assert.equal(out.failed, 1)
  assert.equal(out.coversToday, 3)
  assert.equal(out.credits, 80)
})

test('summarizeClaim: 空输入不炸', () => {
  for (const input of [null, undefined, {}, { results: [] }]) {
    const out = summarizeClaim(input)
    assert.equal(out.coversToday, 0)
    assert.equal(out.failed, 0)
  }
})

// ── 状态存储 ──────────────────────────────────────────────────────────────────

test('CheckinStore: 文件不存在时视为从没跑过', () => {
  const { dir, file } = tempFile()
  try {
    const store = new CheckinStore({ file, logger: console })
    assert.equal(store.state.version, CHECKIN_VERSION)
    assert.equal(store.state.lastRunAt, null)
    assert.equal(store.ranToday(), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CheckinStore: 记录后落盘，重新打开仍然认得', () => {
  const { dir, file } = tempFile()
  try {
    const store = new CheckinStore({ file, logger: console })
    const result = {
      at: Date.now(),
      date: localDateKey(),
      providers: [{ provider: 'a', ok: true, coversToday: 2 }],
      summary: { supported: 1, ok: 1, failed: 0, accountsCovered: 2 },
    }
    store.record(result)

    const reopened = new CheckinStore({ file, logger: console })
    assert.equal(reopened.ranToday(), true, '同一天再打开应认为已跑过')
    assert.equal(reopened.state.lastResult.summary.accountsCovered, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CheckinStore: 昨天的记录不算今天跑过', () => {
  const { dir, file } = tempFile()
  try {
    const yesterday = Date.now() - 24 * 3600 * 1000
    fs.writeFileSync(file, JSON.stringify({
      version: CHECKIN_VERSION,
      lastRunAt: yesterday,
      lastRunDate: localDateKey(yesterday),
      lastResult: null,
    }))
    const store = new CheckinStore({ file, logger: console })
    assert.equal(store.ranToday(), false, 'crossing midnight must allow a new run')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CheckinStore: 坏文件降级为「从没跑过」而不是抛错', () => {
  const { dir, file } = tempFile()
  try {
    fs.writeFileSync(file, '{ not json')
    const store = new CheckinStore({ file, logger: { warn() {} } })
    assert.equal(store.state.lastRunAt, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ── 渠道能力 ──────────────────────────────────────────────────────────────────

test('supportsClaim: 只有声明了 claim 的渠道才算', () => {
  assert.equal(supportsClaim('buddy'), true)
  assert.equal(supportsClaim('codearts'), true)
  assert.equal(supportsClaim('trae'), true)
  // 这三个能查积分但没有签到动作
  assert.equal(supportsClaim('workbuddy'), false)
  assert.equal(supportsClaim('raccoon'), false)
  assert.equal(supportsClaim('gemini'), false)
  assert.equal(supportsClaim('nonexistent'), false)
})

test('claimableProviders: 与能力表一致，不含不支持签到的渠道', () => {
  const list = claimableProviders()
  assert.ok(list.length > 0)
  for (const provider of list) {
    assert.equal(CHANNEL_CREDITS[provider].claim, true)
  }
  for (const unsupported of ['workbuddy', 'raccoon', 'gemini', 'cline']) {
    assert.equal(list.includes(unsupported), false, `${unsupported} must not be claimable`)
  }
})

// ── 执行 ──────────────────────────────────────────────────────────────────────

test('runCheckin: 汇总多个渠道', async () => {
  const results = {
    a: { summary: { claimed: 1, alreadyClaimed: 1, failed: 0, inactive: 0, coversToday: 2, totalCredit: 100 }, results: [] },
    b: { summary: { claimed: 0, alreadyClaimed: 3, failed: 0, inactive: 0, coversToday: 3, totalCredit: 0 }, results: [] },
  }
  const out = await runCheckin({
    rpc: {},
    providers: ['a', 'b'],
    claim: async provider => results[provider],
    logger: { info() {}, warn() {} },
  })

  assert.equal(out.summary.supported, 2)
  assert.equal(out.summary.ok, 2)
  assert.equal(out.summary.failed, 0)
  assert.equal(out.summary.accountsCovered, 5, '2 + 3 个账号今天已领')
  assert.equal(out.summary.accountsClaimed, 1)
  assert.equal(out.summary.credits, 100)
})

test('runCheckin: 一个渠道失败不影响其它渠道', async () => {
  const out = await runCheckin({
    rpc: {},
    providers: ['good', 'bad', 'also-good'],
    claim: async provider => {
      if (provider === 'bad') throw new Error('boom')
      return { summary: { claimed: 1, alreadyClaimed: 0, coversToday: 1, totalCredit: 10, failed: 0, inactive: 0 }, results: [] }
    },
    logger: { info() {}, warn() {} },
  })

  assert.equal(out.summary.ok, 2)
  assert.equal(out.summary.failed, 1)
  assert.equal(out.summary.accountsCovered, 2)
  const bad = out.providers.find(row => row.provider === 'bad')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /boom/)
})

test('runCheckin: 失败渠道的统计全为 0（不能污染总数）', async () => {
  const out = await runCheckin({
    rpc: {},
    providers: ['bad'],
    claim: async () => { throw new Error('nope') },
    logger: { info() {}, warn() {} },
  })
  assert.equal(out.summary.accountsCovered, 0)
  assert.equal(out.summary.credits, 0)
  assert.equal(out.summary.accountsFailed, 0)
})

test('runCheckin: 结果顺序与传入的渠道顺序一致（并发不乱序）', async () => {
  const out = await runCheckin({
    rpc: {},
    providers: ['p1', 'p2', 'p3', 'p4', 'p5'],
    // 故意让后面的先返回，验证结果按下标回填
    claim: async provider => {
      const delay = { p1: 30, p2: 20, p3: 10, p4: 0, p5: 5 }[provider]
      await new Promise(resolve => setTimeout(resolve, delay))
      return { summary: { coversToday: 1, failed: 0, inactive: 0, claimed: 1, alreadyClaimed: 0, totalCredit: 0 }, results: [] }
    },
    concurrency: 5,
    logger: { info() {}, warn() {} },
  })
  assert.deepEqual(out.providers.map(row => row.provider), ['p1', 'p2', 'p3', 'p4', 'p5'])
})

test('runCheckin: 空渠道列表返回空结果而不是报错', async () => {
  const out = await runCheckin({
    rpc: {},
    providers: [],
    claim: async () => { throw new Error('should not be called') },
    logger: { info() {}, warn() {} },
  })
  assert.equal(out.summary.supported, 0)
  assert.equal(out.summary.ok, 0)
  assert.deepEqual(out.providers, [])
})

// ── 自动调度 ──────────────────────────────────────────────────────────────────

test('scheduler: 启用且今天没跑过时会跑', async () => {
  let runs = 0
  const stop = startCheckinScheduler({
    run: async () => {
      runs += 1
      return { summary: { ok: 1, supported: 1, accountsCovered: 1 } }
    },
    enabled: () => true,
    ranToday: () => false,
    logger: { info() {}, warn() {} },
    tickMs: 20,
    runOnStart: false,
  })
  try {
    assert.equal(await waitFor(() => runs > 0, 1500), true, 'the scheduler must trigger a run')
  } finally {
    stop()
  }
})

test('scheduler: 今天已经跑过就不再跑', async () => {
  let runs = 0
  const stop = startCheckinScheduler({
    run: async () => { runs += 1; return { summary: {} } },
    enabled: () => true,
    ranToday: () => true,
    logger: { info() {}, warn() {} },
    tickMs: 20,
    runOnStart: false,
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(runs, 0, 'must not run twice in a day')
  } finally {
    stop()
  }
})

test('scheduler: 关闭时一次都不跑', async () => {
  let runs = 0
  const stop = startCheckinScheduler({
    run: async () => { runs += 1; return { summary: {} } },
    enabled: () => false,
    ranToday: () => false,
    logger: { info() {}, warn() {} },
    tickMs: 20,
    runOnStart: false,
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(runs, 0)
  } finally {
    stop()
  }
})

test('scheduler: 上一次还在跑时不会重入', async () => {
  let runs = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const stop = startCheckinScheduler({
    run: async () => {
      runs += 1
      await gate
      return { summary: {} }
    },
    enabled: () => true,
    ranToday: () => false,
    logger: { info() {}, warn() {} },
    tickMs: 10,
    runOnStart: false,
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(runs, 1, 'a slow run must not be started again')
  } finally {
    release()
    stop()
  }
})

test('scheduler: 运行抛错不会让后续 tick 停止', async () => {
  let runs = 0
  const stop = startCheckinScheduler({
    run: async () => {
      runs += 1
      throw new Error('network hiccup')
    },
    enabled: () => true,
    ranToday: () => false,
    logger: { info() {}, warn() {} },
    tickMs: 20,
    runOnStart: false,
  })
  try {
    assert.equal(await waitFor(() => runs >= 2, 1500), true, 'it must keep retrying')
  } finally {
    stop()
  }
})

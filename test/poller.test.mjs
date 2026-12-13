/**
 * 离线测试：汇聚点粘滞切换、配置归一化、迁移、协议转换。
 *
 * 全部不联网、不碰渠道。锁住的是「错了不会报错、只会悄悄选错」的部分：
 * 粘滞与阻断状态、恢复窗口、旧配置迁移、API Key 隔离、协议转换。
 *
 *   node test/poller.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  AggregateTable,
  DEFAULT_STRATEGY,
  STRATEGIES,
  aggregatesFromEntries,
  aggregatesFromGroups,
  classifyError,
  commitsAnswer,
  nextMidnight,
  normalizeAggregates,
  normalizeFailover,
  isValidAggregateId,
  normalizeMembers,
  parseRestoreHint,
  runPoller,
} from '../lib/poller.js'
import { normalizeSettings, generateAggregateKey, SETTINGS_VERSION } from '../lib/settings.js'
import {
  parseChatRequest,
  routeAggregate,
  toHarnessMessages,
  toHarnessTools,
  ChatCompletionsWriter,
} from '../lib/server.js'
import { shapeChannelStatus } from '../lib/admin.js'

/** 一个确定性的 key 生成器，便于断言。 */
const keyFor = id => `agg-test-${id}-0000000000000000`

/**
 * 造一个双汇聚点的表。
 *
 * `options.strategy` 会同时应用到两个汇聚点——策略是挂在汇聚点上的，
 * 所以这里显式写进去，而不是传给 AggregateTable（它不再接收该选项）。
 */
function sampleTable(options = {}) {
  const strategy = options.strategy
  return new AggregateTable({
    aggregates: [
      {
        id: 'fast',
        apiKey: keyFor('fast'),
        ...(strategy === undefined ? {} : { strategy }),
        members: [
          { provider: 'trae', model: 'Doubao-Seed-Code' },
          { provider: 'lobsterai', model: 'deepseek-flash' },
          { provider: 'minimax', model: 'MiniMax-M3.1-Flash' },
        ],
      },
      {
        id: 'cheap',
        apiKey: keyFor('cheap'),
        ...(strategy === undefined ? {} : { strategy }),
        members: [
          { provider: 'buddy', model: 'deepseek-v4.1-flash' },
          { provider: 'workbuddy', model: 'default-model' },
        ],
      },
    ],
  })
}

// ── 汇聚点结构 ────────────────────────────────────────────────────────────────

test('enabled(): 只返回启用的汇聚点', () => {
  const table = new AggregateTable({
    aggregates: [
      { id: 'a', apiKey: 'k1', members: [{ provider: 'p', model: 'm' }] },
      { id: 'b', apiKey: 'k2', enabled: false, members: [{ provider: 'p', model: 'n' }] },
    ],
  })
  assert.deepEqual(table.enabled().map(entry => entry.id), ['a'])
})

test('candidatesFor: 只在一个汇聚点内部排序，绝不跨点', () => {
  const table = sampleTable()
  const candidates = table.candidatesFor('fast')
  assert.equal(candidates.length, 3)
  for (const member of candidates) assert.equal(member.aggregateId, 'fast')
  assert.equal(candidates.some(member => member.provider === 'buddy'), false)
})

test('candidatesFor: 未知 / 停用 / 无成员 都返回空', () => {
  assert.deepEqual(sampleTable().candidatesFor('nope'), [])
  const disabled = new AggregateTable({
    aggregates: [{ id: 'a', apiKey: 'k', enabled: false, members: [{ provider: 'p', model: 'm' }] }],
  })
  assert.deepEqual(disabled.candidatesFor('a'), [])
  const emptyMembers = new AggregateTable({
    aggregates: [{ id: 'a', apiKey: 'k', members: [{ provider: 'p', model: 'm', enabled: false }] }],
  })
  assert.deepEqual(emptyMembers.candidatesFor('a'), [])
})

test('candidatesFor: 停用的成员被排除', () => {
  const table = new AggregateTable({
    aggregates: [{
      id: 'a',
      apiKey: 'k',
      members: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2', enabled: false },
        { provider: 'p3', model: 'm3' },
      ],
    }],
  })
  assert.deepEqual(table.candidatesFor('a').map(member => member.provider), ['p1', 'p3'])
})

// ── API Key 隔离（v3 的核心）──────────────────────────────────────────────────

test('byApiKey: 每个 key 只认出自己所属的汇聚点', () => {
  const table = sampleTable()
  assert.equal(table.byApiKey(keyFor('fast')).id, 'fast')
  assert.equal(table.byApiKey(keyFor('cheap')).id, 'cheap')
})

test('byApiKey: 未知 / 空 key 返回 null', () => {
  const table = sampleTable()
  assert.equal(table.byApiKey('agg-not-a-real-key'), null)
  assert.equal(table.byApiKey(''), null)
  assert.equal(table.byApiKey(undefined), null)
})

test('byApiKey: 停用的汇聚点即使 key 对也不算数', () => {
  // 停用意味着这个入口关掉了；key 正确也不该放行
  const table = new AggregateTable({
    aggregates: [{ id: 'a', apiKey: 'k', enabled: false, members: [{ provider: 'p', model: 'm' }] }],
  })
  assert.equal(table.byApiKey('k'), null)
})

test('normalizeAggregates: 缺少 apiKey 的汇聚点被丢弃（否则鉴权形同虚设）', () => {
  const out = normalizeAggregates([
    { id: 'ok', apiKey: 'k1', members: [{ provider: 'p', model: 'm' }] },
    { id: 'nokey', members: [{ provider: 'p', model: 'm' }] },
    { id: 'emptykey', apiKey: '', members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.deepEqual(out.map(entry => entry.id), ['ok'])
})

test('normalizeAggregates: 重复 apiKey 会被丢弃（两个入口无法区分）', () => {
  const out = normalizeAggregates([
    { id: 'a', apiKey: 'same', members: [{ provider: 'p', model: 'm' }] },
    { id: 'b', apiKey: 'same', members: [{ provider: 'p', model: 'n' }] },
  ])
  assert.deepEqual(out.map(entry => entry.id), ['a'])
})

test('normalizeAggregates: 重复 id 与无成员项被丢弃', () => {
  const out = normalizeAggregates([
    { id: 'a', apiKey: 'k1', members: [{ provider: 'p', model: 'm' }] },
    { id: 'a', apiKey: 'k2', members: [{ provider: 'p', model: 'n' }] },
    { id: 'b', apiKey: 'k3', members: [] },
    { id: '', apiKey: 'k4', members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.deepEqual(out.map(entry => entry.id), ['a'])
})

// ── 轮询 ──────────────────────────────────────────────────────────────────────

test('round-robin: 游标真正前进', () => {
  const table = sampleTable({ strategy: STRATEGIES.roundRobin })
  const first = table.candidatesFor('fast').map(member => member.provider)
  table.advance('fast')
  const second = table.candidatesFor('fast').map(member => member.provider)
  table.advance('fast')
  const third = table.candidatesFor('fast').map(member => member.provider)

  assert.deepEqual(first, ['trae', 'lobsterai', 'minimax'])
  assert.deepEqual(second, ['lobsterai', 'minimax', 'trae'])
  assert.deepEqual(third, ['minimax', 'trae', 'lobsterai'])
})

test('round-robin: 每个汇聚点的游标互相独立', () => {
  // 游标只属于 round-robin；必须显式指定，因为默认现在是 sticky
  const table = sampleTable({ strategy: STRATEGIES.roundRobin })
  table.advance('fast')
  table.advance('fast')
  assert.equal(table.cursorOf('fast'), 2)
  assert.equal(table.cursorOf('cheap'), 0, 'cheap must not be affected')
  assert.deepEqual(table.candidatesFor('cheap').map(member => member.provider), ['buddy', 'workbuddy'])
})

test('round-robin: advance 越过末尾会绕回开头', () => {
  const table = sampleTable({ strategy: STRATEGIES.roundRobin })
  for (let index = 0; index < 7; index += 1) table.advance('fast')
  assert.equal(table.cursorOf('fast'), 1, '7 步后在 index 1（3 个成员）')
})

test('round-robin: advance 按试过的数量推进（避免卡在坏项）', () => {
  const table = sampleTable({ strategy: STRATEGIES.roundRobin })
  table.advance('fast', 2)
  assert.equal(table.cursorOf('fast'), 2)
})

test('ordered: 永远从第一项开始，advance 无效（策略属于汇聚点）', () => {
  const table = new AggregateTable({
    aggregates: [{
      id: 'fast',
      apiKey: keyFor('fast'),
      strategy: STRATEGIES.ordered,
      members: [
        { provider: 'trae', model: 'Doubao-Seed-Code' },
        { provider: 'lobsterai', model: 'deepseek-flash' },
        { provider: 'minimax', model: 'MiniMax-M3.1-Flash' },
      ],
    }],
  })
  assert.deepEqual(table.candidatesFor('fast').map(member => member.provider), ['trae', 'lobsterai', 'minimax'])
  table.advance('fast')
  assert.deepEqual(table.candidatesFor('fast').map(member => member.provider), ['trae', 'lobsterai', 'minimax'])
  assert.equal(table.cursorOf('fast'), 0)
})

test('maxAttempts 限制一次请求试几个成员（策略属于汇聚点）', () => {
  const table = new AggregateTable({
    aggregates: [{
      id: 'fast',
      apiKey: keyFor('fast'),
      maxAttempts: 2,
      members: [
        { provider: 'trae', model: 'Doubao-Seed-Code' },
        { provider: 'lobsterai', model: 'deepseek-flash' },
        { provider: 'minimax', model: 'MiniMax-M3.1-Flash' },
      ],
    }],
  })
  assert.equal(table.candidatesFor('fast').length, 2)
})

// ── 策略属于汇聚点（不是全局）─────────────────────────────────────────────────

test('两个汇聚点可以有不同的策略，互不干扰', () => {
  // 这是「策略应该设置在汇聚点上」的核心断言：
  // fast 负载均摊（round-robin），cheap 固定优先（ordered），两者并存。
  const table = new AggregateTable({
    aggregates: [
      {
        id: 'fast',
        apiKey: keyFor('fast'),
        strategy: STRATEGIES.roundRobin,
        members: [{ provider: 'p1', model: 'a' }, { provider: 'p2', model: 'b' }],
      },
      {
        id: 'cheap',
        apiKey: keyFor('cheap'),
        strategy: STRATEGIES.ordered,
        members: [{ provider: 'q1', model: 'c' }, { provider: 'q2', model: 'd' }],
      },
    ],
  })

  // fast 会轮换
  assert.deepEqual(table.candidatesFor('fast').map(m => m.provider), ['p1', 'p2'])
  table.advance('fast')
  assert.deepEqual(table.candidatesFor('fast').map(m => m.provider), ['p2', 'p1'])

  // cheap 不动：ordered 下 advance 被自身策略拦掉
  assert.deepEqual(table.candidatesFor('cheap').map(m => m.provider), ['q1', 'q2'])
  table.advance('cheap')
  assert.equal(table.cursorOf('cheap'), 0, 'ordered aggregate must not advance')
  assert.deepEqual(table.candidatesFor('cheap').map(m => m.provider), ['q1', 'q2'])
})

test('两个汇聚点可以有不同的 maxAttempts', () => {
  const table = new AggregateTable({
    aggregates: [
      {
        id: 'a',
        apiKey: 'k1',
        maxAttempts: 1,
        members: [{ provider: 'p1', model: 'x' }, { provider: 'p2', model: 'y' }],
      },
      {
        id: 'b',
        apiKey: 'k2',
        maxAttempts: 2,
        members: [{ provider: 'q1', model: 'x' }, { provider: 'q2', model: 'y' }],
      },
    ],
  })
  assert.equal(table.candidatesFor('a').length, 1)
  assert.equal(table.candidatesFor('b').length, 2)
})

test('strategyOf / maxAttemptsOf: 缺失或非法值退回默认', () => {
  // 默认是 sticky —— 「固定在能用的上」才是每日积分场景的正确语义
  assert.equal(AggregateTable.strategyOf({}), STRATEGIES.sticky)
  assert.equal(AggregateTable.strategyOf({ strategy: 'nope' }), STRATEGIES.sticky)
  assert.equal(AggregateTable.strategyOf({ strategy: 'ordered' }), STRATEGIES.ordered)
  assert.equal(AggregateTable.strategyOf({ strategy: 'round-robin' }), STRATEGIES.roundRobin)

  assert.equal(AggregateTable.maxAttemptsOf({}), 3)
  assert.equal(AggregateTable.maxAttemptsOf({ maxAttempts: 0 }), 3)
  assert.equal(AggregateTable.maxAttemptsOf({ maxAttempts: -2 }), 3)
  assert.equal(AggregateTable.maxAttemptsOf({ maxAttempts: 'x' }), 3)
  assert.equal(AggregateTable.maxAttemptsOf({ maxAttempts: 5 }), 5)
  assert.equal(AggregateTable.maxAttemptsOf({ maxAttempts: 99 }), 10, 'capped at 10')
})

test('normalizeAggregates 把策略字段写进每个汇聚点', () => {
  const [entry] = normalizeAggregates([
    { id: 'a', apiKey: 'k', strategy: 'ordered', maxAttempts: 2, members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.equal(entry.strategy, 'ordered')
  assert.equal(entry.maxAttempts, 2)
})

test('配置里没有策略时，每个汇聚点各自拿到默认值', () => {
  const out = normalizeAggregates([
    { id: 'a', apiKey: 'k1', members: [{ provider: 'p', model: 'm' }] },
    { id: 'b', apiKey: 'k2', members: [{ provider: 'p', model: 'n' }] },
  ])
  for (const entry of out) {
    assert.equal(entry.strategy, STRATEGIES.sticky)
    assert.equal(entry.maxAttempts, 3)
    assert.deepEqual(entry.failover, {}, '缺省 failover 表示「到下一个零点恢复」')
  }
})

// ── 粘滞切换（sticky）────────────────────────────────────────────────────────
//
// 这一组锁的是本次策略改动的核心语义：**固定在一个能用的成员上，
// 只有它被额度/限流挡住时才换**，而不是每个请求都轮换。

/** 造一个只有一个汇聚点、成员可控的表。 */
function stickyTable(members, extra = {}) {
  return new AggregateTable({
    aggregates: [{
      id: 'fast',
      apiKey: keyFor('fast'),
      strategy: STRATEGIES.sticky,
      ...extra,
      members,
    }],
  })
}

test('sticky: 默认策略就是粘滞', () => {
  assert.equal(DEFAULT_STRATEGY, STRATEGIES.sticky)
  assert.equal(AggregateTable.strategyOf({}), STRATEGIES.sticky)
})

test('sticky: 没有固定项时从第 1 个开始，且连续请求不换', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
    { provider: 'p3', model: 'c' },
  ])

  // 三次调用都该给出同一个首选，而不是轮流
  for (let index = 0; index < 3; index += 1) {
    assert.equal(table.candidatesFor('fast')[0].provider, 'p1', `第 ${index + 1} 次`)
  }
})

test('sticky: setActive 之后优先用它，即使它不是第 1 个', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
    { provider: 'p3', model: 'c' },
  ])
  table.setActive('fast', { provider: 'p2', model: 'b' })

  const order = table.candidatesFor('fast').map(member => member.provider)
  assert.equal(order[0], 'p2', 'pinned member must come first')
  // 其余仍按原顺序兜底，保证同一次请求内还能继续尝试
  assert.deepEqual(order.slice(1), ['p1', 'p3'])
})

test('sticky: advance 不会改变顺序（游标对它无效）', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  table.advance('fast')
  table.advance('fast')
  assert.equal(table.cursorOf('fast'), 0)
  assert.equal(table.candidatesFor('fast')[0].provider, 'p1')
})

// ── 阻断与自动恢复 ────────────────────────────────────────────────────────────

test('block: 被挡后跳过它，换下一个', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
    { provider: 'p3', model: 'c' },
  ])
  table.setActive('fast', { provider: 'p1', model: 'a' })
  assert.equal(table.candidatesFor('fast')[0].provider, 'p1')

  table.block('fast', { provider: 'p1', model: 'a' }, 'quota')

  assert.equal(table.isBlocked('fast', { provider: 'p1', model: 'a' }), true)
  const order = table.candidatesFor('fast').map(member => member.provider)
  assert.equal(order[0], 'p2', 'must fall through to the next member')
  assert.equal(order.includes('p1'), false, 'blocked member must not be tried at all')
  // 固定项被清掉了
  assert.equal(table.activeOf('fast'), null)
})

test('block: 到恢复时刻自动可用，不需要人工重置', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  const member = { provider: 'p1', model: 'a' }
  table.block('fast', member, 'quota')
  assert.equal(table.isBlocked('fast', member), true)

  // 把恢复时刻拨到过去，模拟「时间到了」
  table.blocked.get('fast/p1/a').until = Date.now() - 1
  assert.equal(table.isBlocked('fast', member), false, 'expired block must be ignored')
  assert.equal(table.candidatesFor('fast')[0].provider, 'p1', 'it is usable again')
})

test('restoreUntil: quota / auth / 未知 都到下一个本地零点', () => {
  const table = stickyTable([{ provider: 'p1', model: 'a' }])
  const expected = nextMidnight()
  for (const kind of ['quota', 'auth', 'region', 'unknown', undefined]) {
    const until = table.restoreUntil({ failover: {} }, kind)
    assert.ok(
      Math.abs(until - expected) < 1000,
      `${kind ?? '(none)'} should restore at the next midnight`,
    )
    assert.ok(until > Date.now(), 'and it is in the future')
  }
})

test('restoreUntil: rate_limit 从 60 秒起递增（不再是固定 1 小时）', () => {
  // 上游不给真实重置时间。原来一律写死 1 小时，实测后果是：
  // 一个只被限流几十秒的账号在界面上停用一小时，看起来像「这渠道废了」。
  // 现在按连续命中次数递增：60s → 5min → 15min → 1h。
  const table = stickyTable([{ provider: 'p1', model: 'a' }])
  const key = 'fast/p1/a'

  const first = table.restoreUntil({ failover: {} }, 'rate_limit', key)
  assert.ok(Math.abs(first - (Date.now() + 60_000)) < 1500, '首次限流应只等 60 秒')

  // 窗口还没过就再被限 → 升一档
  const second = table.restoreUntil({ failover: {} }, 'rate_limit', key)
  assert.ok(Math.abs(second - (Date.now() + 5 * 60_000)) < 1500, '连续第二次应升到 5 分钟')

  const third = table.restoreUntil({ failover: {} }, 'rate_limit', key)
  assert.ok(Math.abs(third - (Date.now() + 15 * 60_000)) < 1500, '连续第三次应升到 15 分钟')

  const fourth = table.restoreUntil({ failover: {} }, 'rate_limit', key)
  assert.ok(Math.abs(fourth - (Date.now() + 60 * 60_000)) < 1500, '连续第四次应封顶 1 小时')

  // 但无论如何都比「次日零点」近得多
  assert.ok(fourth < nextMidnight(), '限流恢复应早于次日零点')
})

test('restoreUntil: failover.hours 覆盖按类型的推断', () => {
  const table = stickyTable([{ provider: 'p1', model: 'a' }])
  const before = Date.now()
  // 显式配置优先：即使是 rate_limit 也按 5 小时算
  const until = table.restoreUntil({ failover: { hours: 5 } }, 'rate_limit')
  assert.ok(Math.abs(until - (before + 5 * 3600 * 1000)) < 1000, 'explicit hours wins')
})

test('block: 恢复时刻按失败类型区分', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  table.block('fast', { provider: 'p1', model: 'a' }, 'rate_limit')
  table.block('fast', { provider: 'p2', model: 'b' }, 'quota')

  const health = table.healthOf('fast')
  const byProvider = Object.fromEntries(health.map(row => [row.provider, row]))
  assert.equal(byProvider.p1.blockedKind, 'rate_limit')
  assert.equal(byProvider.p2.blockedKind, 'quota')
  // 限流那次应当明显早于额度那次
  assert.ok(
    byProvider.p1.blockedUntil < byProvider.p2.blockedUntil,
    'rate_limit recovers sooner than a daily quota',
  )
})

test('nextMidnight: 落在明天的 00:00', () => {
  const now = new Date('2026-03-15T13:24:00')
  const next = new Date(nextMidnight(now.getTime()))
  assert.equal(next.getFullYear(), 2026)
  assert.equal(next.getMonth(), 2)
  assert.equal(next.getDate(), 16)
  assert.equal(next.getHours(), 0)
  assert.equal(next.getMinutes(), 0)
})

// ── 上游声明的恢复时刻（优先于一切推测）──────────────────────────────────────
//
// 这两个测试必须**相对当前时间**构造时间戳：写死具体日期的话，等那一天过去，
// `parseRestoreHint` 会把它们判成「过去的时间」而返回 null，
// 测试会在与代码毫无关系的时候变红（踩过一次）。

/** 把一个时间戳格式化成北京时间的墙上时钟 `YYYY-MM-DD HH:MM:SS`。 */
function beijingStamp(ms) {
  const shifted = new Date(ms + 8 * 3600 * 1000)
  return shifted.toISOString().replace('T', ' ').slice(0, 19)
}

test('parseRestoreHint: 读得懂 (UTC+08:00) 后缀', () => {
  // 形如 lobsterai 的真实报错：给的是北京时间墙上时钟 + 时区标注
  const target = Date.now() + 6 * 3600 * 1000
  const hint = parseRestoreHint(
    `lobsterai: 所有账号均不可用（预计于 ${beijingStamp(target)} (UTC+08:00) 恢复。请通过官方客户端使用）。`,
  )
  assert.ok(hint !== null, 'must parse a future timestamp')
  // 允许 1 秒误差（墙上时钟只精确到秒）
  assert.ok(Math.abs(hint - target) < 2000, `expected ~${new Date(target).toISOString()}`)
})

test('parseRestoreHint: Z 后缀是 UTC，不能再叠加本地时区', () => {
  // 第一版在这里错了：小数部分把 Z 挡在切片外，UTC 被当成本地时间多加了 8 小时
  const target = Date.now() + 6 * 3600 * 1000
  const iso = new Date(target).toISOString() // 形如 2026-11-29T12:00:00.000Z
  const hint = parseRestoreHint(`已记录限流: 重置于 ${iso.slice(0, 23)}Z`)
  assert.ok(hint !== null, 'must parse a future timestamp')
  assert.ok(Math.abs(hint - target) < 2000, `expected ~${iso}`)
})

test('parseRestoreHint: 带 Z 与不带 Z 的同一时刻相差一个时区', () => {
  // 这直接锁住符号错误：若把 UTC 当本地时间，两者会差 8 小时
  const target = Date.now() + 8 * 3600 * 1000
  const utcText = new Date(target).toISOString().slice(0, 19) + 'Z'
  const localText = beijingStamp(target)

  const asUtc = parseRestoreHint(`重置于 ${utcText} 恢复`)
  const asCst = parseRestoreHint(`重置于 ${localText} (UTC+08:00) 恢复`)

  assert.ok(Math.abs(asUtc - target) < 2000, 'Z form resolves to the same instant')
  assert.ok(Math.abs(asCst - target) < 2000, 'UTC+08:00 form resolves to the same instant')
  assert.ok(Math.abs(asUtc - asCst) < 2000, 'both forms describe the same instant')
})

test('parseRestoreHint: 没有恢复时刻就返回 null（交给策略推断）', () => {
  assert.equal(parseRestoreHint('Your requests have exceeded the quota. (code=4008)'), null)
  assert.equal(parseRestoreHint(''), null)
  assert.equal(parseRestoreHint(undefined), null)
  assert.equal(parseRestoreHint(123), null)
})

test('parseRestoreHint: 附近没有恢复类关键词的时间戳不算数', () => {
  // 否则请求 id、日志前缀里的时间会被误当成恢复时刻
  assert.equal(parseRestoreHint('request id 2026-11-29 08:08:25 failed'), null)
})

test('parseRestoreHint: 已过期或过远的时刻一律忽略', () => {
  assert.equal(parseRestoreHint('重置于 2020-01-01 00:00:00 恢复'), null, '过去的时间没有意义')
  assert.equal(
    parseRestoreHint('重置于 2099-01-01 00:00:00 恢复'),
    null,
    '超过 30 天多半是解析错了，别把成员封一年',
  )
})

test('block: 上游给了恢复时刻就用它，而不是按策略推测', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  // 给一个 3 小时后的时刻，明确不同于「1 小时」与「次日零点」两个默认值
  const target = Date.now() + 3 * 3600 * 1000
  const stamp = new Date(target - new Date(target).getTimezoneOffset() * 60 * 1000)
    .toISOString().replace('T', ' ').slice(0, 19)

  const result = table.block(
    'fast',
    { provider: 'p1', model: 'a' },
    'quota',
    `所有账号均不可用（预计于 ${stamp} 恢复）`,
  )

  assert.equal(result.source, 'hint', 'the hint must win over the policy guess')
  assert.ok(Math.abs(result.until - target) < 2000, 'restore time comes from the message')
})

test('block: 读不出恢复时刻时退回按类型的默认值', () => {
  const table = stickyTable([{ provider: 'p1', model: 'a' }])
  const result = table.block('fast', { provider: 'p1', model: 'a' }, 'rate_limit', 'too many requests')
  assert.equal(result.source, 'policy')
  // rate_limit 现在从 60 秒起递增，不再是固定 1 小时
  const seconds = (result.until - Date.now()) / 1000
  assert.ok(Math.abs(seconds - 60) < 2, `rate_limit 首次应只等约 60 秒，实际 ${seconds.toFixed(0)} 秒`)
})

test('normalizeFailover: 合法小时保留，非法值直接丢弃', () => {
  assert.deepEqual(normalizeFailover({ hours: 5 }), { hours: 5 })
  assert.deepEqual(normalizeFailover({ hours: 0 }), {})
  assert.deepEqual(normalizeFailover({ hours: -1 }), {})
  assert.deepEqual(normalizeFailover({ hours: 10_000 }), {}, '上限 720 小时')
  assert.deepEqual(normalizeFailover({ hours: 'abc' }), {})
  assert.deepEqual(normalizeFailover(null), {})
  assert.deepEqual(normalizeFailover(undefined), {})
})

test('block: 所有成员都被挡住时返回空候选', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  table.block('fast', { provider: 'p1', model: 'a' }, 'quota')
  table.block('fast', { provider: 'p2', model: 'b' }, 'rate_limit')
  assert.deepEqual(table.candidatesFor('fast'), [])
})

// ── healthOf / transferState ──────────────────────────────────────────────────

test('healthOf: 报告当前使用 / 被挡住 / 待用', () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
    { provider: 'p3', model: 'c' },
  ])
  table.setActive('fast', { provider: 'p1', model: 'a' })
  table.block('fast', { provider: 'p2', model: 'b' }, 'quota')

  const health = table.healthOf('fast')
  const byProvider = Object.fromEntries(health.map(row => [row.provider, row]))

  assert.equal(byProvider.p1.active, true, 'p1 is the pinned one')
  assert.equal(byProvider.p1.blocked, false)
  assert.equal(byProvider.p2.blocked, true, 'p2 is blocked')
  assert.equal(byProvider.p2.blockedKind, 'quota')
  assert.equal(byProvider.p2.blockedUntil > Date.now(), true)
  assert.equal(byProvider.p3.active, false)
  assert.equal(byProvider.p3.blocked, false)
})

test('transferState: 配置保存后固定项与阻断状态都保留', () => {
  // 这是真实缺陷的回归：save() 会重建表，若不迁移，改个成员就把状态清空了
  const before = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
    { provider: 'p3', model: 'c' },
  ])
  before.setActive('fast', { provider: 'p2', model: 'b' })
  before.block('fast', { provider: 'p3', model: 'c' }, 'quota')

  const after = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
    { provider: 'p3', model: 'c' },
  ])
  before.transferState(after)

  assert.equal(after.activeOf('fast'), 'fast/p2/b', 'pinned member survives')
  assert.equal(after.isBlocked('fast', { provider: 'p3', model: 'c' }), true, 'block survives')
  assert.equal(after.candidatesFor('fast')[0].provider, 'p2')
})

test('transferState: 被删掉的成员不会留下幽灵状态', () => {
  const before = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  before.setActive('fast', { provider: 'p2', model: 'b' })
  before.block('fast', { provider: 'p2', model: 'b' }, 'quota')

  // p2 被删掉
  const after = stickyTable([{ provider: 'p1', model: 'a' }])
  before.transferState(after)

  assert.equal(after.activeOf('fast'), null, 'no active pointing at a removed member')
  assert.equal(after.blocked.size, 0, 'no block for a removed member')
  assert.equal(after.candidatesFor('fast')[0].provider, 'p1')
})

// ── runPoller：真的会在额度错误后切换 ────────────────────────────────────────

/**
 * 假 runtime：按 provider/model 决定失败还是成功。
 *
 * 不需要真渠道，只看 runPoller 在「某成员报额度错误」之后的决策。
 */
function fakeRuntime({ fail = {}, text = 'ok' } = {}) {
  return {
    async prepareInference({ provider, model }) {
      const key = `${provider}/${model}`
      return {
        options: {},
        prepared: {
          async *stream() {
            const failure = fail[key]
            if (failure !== undefined) {
              yield { type: 'finish', reason: { kind: 'error', failure } }
              return
            }
            yield { type: 'text-delta', text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }
    },
  }
}

/** 收集一个异步生成器的全部输出。 */
async function collect(generator) {
  const out = []
  for await (const chunk of generator) out.push(chunk)
  return out
}

test('runPoller: 额度错误 → 标记阻断并换下一个成员', async () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  const runtime = fakeRuntime({ fail: { 'p1/a': { code: 'QUOTA', message: '积分耗尽' } } })

  const chunks = await collect(runPoller({
    list: table,
    runtime,
    request: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
  }))

  // 拿到了答案
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'stop')
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), true)

  // p1 被挡住，p2 成为固定项
  assert.equal(table.isBlocked('fast', { provider: 'p1', model: 'a' }), true)
  assert.equal(table.activeOf('fast'), 'fast/p2/b')

  // 下一次请求直接走 p2，不再浪费一次尝试
  assert.equal(table.candidatesFor('fast')[0].provider, 'p2')
})

test('runPoller: 瞬时错误（500）不阻断，只换成员完成本次请求', async () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  const runtime = fakeRuntime({ fail: { 'p1/a': { code: 'SERVER', status: 500, message: 'boom' } } })

  const chunks = await collect(runPoller({
    list: table,
    runtime,
    request: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
  }))

  assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'stop')
  // 关键：500 是瞬时故障，不该让 p1 被搁置到明天
  assert.equal(table.isBlocked('fast', { provider: 'p1', model: 'a' }), false)
  // 成功的那个成为固定项，下次仍然能用 p1（顺序上它仍在，且未被挡）
  assert.equal(table.activeOf('fast'), 'fast/p2/b')
})

test('runPoller: 全部被挡 → ALL_BLOCKED，并列出每个成员的恢复时间', async () => {
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])
  table.block('fast', { provider: 'p1', model: 'a' }, 'quota')
  table.block('fast', { provider: 'p2', model: 'b' }, 'rate_limit')

  const chunks = await collect(runPoller({
    list: table,
    runtime: fakeRuntime(),
    request: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
  }))

  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'ALL_BLOCKED')
  // 报错必须说明谁被挡、什么时候恢复，否则用户只能干等
  assert.match(finish.reason.failure.message, /quota/)
  assert.match(finish.reason.failure.message, /rate_limit/)
  // 恢复时刻用本地时间，并给出「最近一个」的总结
  assert.match(finish.reason.failure.message, /恢复 \d{2}-\d{2} \d{2}:\d{2}/)
  assert.match(finish.reason.failure.message, /最近一个将在/)
})

test('runPoller: 阻断是按汇聚点独立的', async () => {
  // fast 的成员被挡，不该影响 cheap
  const table = new AggregateTable({
    aggregates: [
      {
        id: 'fast',
        apiKey: keyFor('fast'),
        members: [{ provider: 'p1', model: 'a' }],
      },
      {
        id: 'cheap',
        apiKey: keyFor('cheap'),
        members: [{ provider: 'p1', model: 'a' }],
      },
    ],
  })
  table.block('fast', { provider: 'p1', model: 'a' }, 'quota')

  assert.deepEqual(table.candidatesFor('fast'), [])
  assert.equal(table.candidatesFor('cheap').length, 1, 'cheap is unaffected')
})

// ── runPoller 把错误详情传进 block（恢复时刻解析的接线）──────────────────────

test('runPoller: 上游声明的恢复时刻会写进阻断状态', async () => {
  // 关键接线：runPoller 必须把 outcome.detail 传给 block，
  // 否则 parseRestoreHint 再有本事也拿不到原文。
  const table = stickyTable([
    { provider: 'p1', model: 'a' },
    { provider: 'p2', model: 'b' },
  ])

  const target = Date.now() + 3 * 3600 * 1000
  const stamp = new Date(target - new Date(target).getTimezoneOffset() * 60000)
    .toISOString().replace('T', ' ').slice(0, 19)

  const runtime = fakeRuntime({
    fail: {
      'p1/a': {
        code: 'QUOTA',
        message: `所有账号均不可用（预计于 ${stamp} 恢复。请稍后再试）`,
      },
    },
  })

  const chunks = await collect(runPoller({
    list: table,
    runtime,
    request: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
  }))
  assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'stop', 'p2 served it')

  const state = table.blocked.get('fast/p1/a')
  assert.ok(state !== undefined, 'p1 must be blocked')
  assert.equal(state.source, 'hint', 'the message carried an explicit restore time')
  assert.ok(
    Math.abs(state.until - target) < 2000,
    `restore should follow the upstream hint (${new Date(state.until).toISOString()})`,
  )
})

// ── 归一化 ────────────────────────────────────────────────────────────────────

test('normalizeMembers: 丢缺字段的、按 provider/model 去重', () => {
  const out = normalizeMembers([
    { provider: 'p', model: 'm' },
    { provider: 'p', model: 'm' },
    { provider: '', model: 'm' },
    { provider: 'p', model: '' },
    null,
    'x',
    { provider: 'q', model: 'n', enabled: false },
  ])
  assert.deepEqual(out.map(member => `${member.provider}/${member.model}`), ['p/m', 'q/n'])
  assert.equal(out[1].enabled, false)
})

// ── 迁移 ──────────────────────────────────────────────────────────────────────

test('aggregatesFromEntries: v1 平铺条目 → 汇聚点（语义不变）', () => {
  const out = aggregatesFromEntries([
    { id: 'fast', provider: 'trae', model: 'Doubao-Seed-Code' },
    { id: 'cheap', provider: 'lobsterai', model: 'deepseek-flash' },
  ], keyFor)
  assert.equal(out.length, 2)
  assert.deepEqual(out.map(entry => entry.id), ['fast', 'cheap'])
  assert.equal(out[0].members.length, 1)
  // 每个汇聚点都拿到了自己的 key
  assert.equal(out[0].apiKey, keyFor('fast'))
  assert.notEqual(out[0].apiKey, out[1].apiKey)
})

test('aggregatesFromEntries: 同 id 的多条旧条目合并成一个汇聚点', () => {
  const out = aggregatesFromEntries([
    { id: 'fast', provider: 'p1', model: 'm1' },
    { id: 'fast', provider: 'p2', model: 'm2' },
  ], keyFor)
  assert.equal(out.length, 1)
  assert.equal(out[0].members.length, 2)
})

test('aggregatesFromGroups: v2 分组 → 汇聚点，生成各自的 key', () => {
  const out = aggregatesFromGroups([
    { id: 'a', members: [{ provider: 'p', model: 'm' }] },
    { id: 'b', members: [{ provider: 'q', model: 'n' }] },
  ], keyFor)
  assert.equal(out.length, 2)
  assert.equal(out[0].apiKey, keyFor('a'))
  assert.equal(out[1].apiKey, keyFor('b'))
})

test('normalizeSettings: v1 entries 自动迁到最新版本并标记 migrated', () => {
  const result = normalizeSettings({
    version: 1,
    entries: [{ id: 'a', provider: 'p', model: 'm' }],
    strategy: 'ordered',
  }, keyFor)
  assert.equal(result.migrated, true)
  assert.equal(result.value.version, SETTINGS_VERSION)
  assert.equal(result.value.aggregates.length, 1)
  assert.equal(result.value.aggregates[0].id, 'a')
  assert.equal(result.value.aggregates[0].apiKey, keyFor('a'))
  // 显式选过的 ordered 保留：v4 只把旧的默认值 round-robin 改成 sticky
  assert.equal(result.value.aggregates[0].strategy, 'ordered')
})

test('normalizeSettings: v2 groups 自动迁到最新版本', () => {
  const result = normalizeSettings({
    version: 2,
    groups: [{ id: 'a', members: [{ provider: 'p', model: 'm' }] }],
  }, keyFor)
  assert.equal(result.migrated, true)
  assert.equal(result.value.version, SETTINGS_VERSION)
  assert.equal(result.value.aggregates.length, 1)
  assert.equal(result.value.aggregates[0].apiKey, keyFor('a'))
  // v2 没有策略字段，默认落成 sticky
  assert.equal(result.value.aggregates[0].strategy, STRATEGIES.sticky)
})

test('normalizeSettings: v3 的 round-robin 升级为 sticky（旧默认不该继续轮换）', () => {
  // 这是本次语义切换的关键迁移：round-robin 在 v4 之前只是「没选过」的意思，
  // 留着它会让老配置继续每请求换一家，迅速烧光各家每日额度。
  const result = normalizeSettings({
    version: 3,
    aggregates: [
      {
        id: 'a',
        apiKey: 'k1',
        strategy: 'round-robin',
        members: [{ provider: 'p', model: 'm' }],
      },
      {
        id: 'b',
        apiKey: 'k2',
        strategy: 'ordered',
        members: [{ provider: 'q', model: 'n' }],
      },
    ],
  }, keyFor)

  assert.equal(result.migrated, true, 'a v3 config must be rewritten on load')
  assert.equal(result.value.version, SETTINGS_VERSION)
  assert.equal(result.value.aggregates[0].strategy, STRATEGIES.sticky, 'round-robin → sticky')
  assert.equal(result.value.aggregates[1].strategy, STRATEGIES.ordered, 'explicit ordered is kept')
})

test('normalizeSettings: 已是最新版本时不再迁移', () => {
  const result = normalizeSettings({
    version: SETTINGS_VERSION,
    apiKey: 'sk-llmproxy-existing',
    aggregates: [{
      id: 'a',
      apiKey: 'k',
      strategy: 'round-robin',
      members: [{ provider: 'p', model: 'm' }],
    }],
  }, keyFor)
  assert.equal(result.migrated, false)
  // 最新版本里 round-robin 是显式选择，必须保留——用户可能真的想要轮询
  assert.equal(result.value.aggregates[0].strategy, 'round-robin')
  assert.equal(result.value.aggregates.length, 1)
  // 已有的服务级 key 不能被悄悄换掉
  assert.equal(result.value.apiKey, 'sk-llmproxy-existing')
})

test('normalizeSettings: 缺服务级 key 时自动生成一把', () => {
  const result = normalizeSettings({
    version: SETTINGS_VERSION,
    aggregates: [{ id: 'a', apiKey: 'agg-old', members: [{ provider: 'p', model: 'm' }] }],
  }, keyFor)
  assert.equal(typeof result.value.apiKey, 'string')
  assert.match(result.value.apiKey, /^sk-llmproxy-/)
  assert.equal(result.migrated, true, '生成 key 也是一次写入，要落盘')
  // 旧的 per-aggregate key 保留，老客户端不会 401
  assert.equal(result.value.aggregates[0].apiKey, 'agg-old')
})

test('normalizeSettings: 坏输入降级为默认值', () => {
  for (const input of [null, {}, { aggregates: 'nope', groups: 'nope', entries: 'nope' }]) {
    const result = normalizeSettings(input, keyFor)
    assert.deepEqual(result.value.aggregates, [])
    // 策略不再存在于配置顶层——它属于每个汇聚点
    assert.equal(result.value.strategy, undefined, 'there is no global strategy any more')
  }
})

test('generateAggregateKey: 前缀固定、长度足够、不重复', () => {
  const a = generateAggregateKey()
  const b = generateAggregateKey()
  assert.match(a, /^agg-[A-Za-z0-9_-]{20,}$/)
  assert.notEqual(a, b)
})

// ── 提交规则 ──────────────────────────────────────────────────────────────────

test('commitsAnswer: 可见正文与工具调用提交，思考不提交', () => {
  assert.equal(commitsAnswer({ type: 'text-delta', text: 'hi' }), true)
  assert.equal(commitsAnswer({ type: 'text-delta', text: '   ' }), false)
  assert.equal(commitsAnswer({ type: 'reasoning-delta', text: 'thinking' }), false)
  assert.equal(commitsAnswer({ type: 'tool-call-delta', id: 'c1' }), true)
  assert.equal(commitsAnswer({ type: 'block-end', block: { type: 'reasoning' } }), false)
  assert.equal(commitsAnswer({ type: 'block-end', block: { type: 'text', text: 'done' } }), true)
})

// ── 失败分类 ──────────────────────────────────────────────────────────────────

test('classifyError: 主要类别', () => {
  assert.equal(classifyError({ code: 'QUOTA' }), 'quota')
  assert.equal(classifyError({ status: 429 }), 'rate_limit')
  assert.equal(classifyError({ status: 401 }), 'auth')
  assert.equal(classifyError({ code: 'REGION_BLOCKED' }), 'region')
  assert.equal(classifyError({ code: 'SERVER', status: 503 }), 'server')
})

test('classifyError: Qoder 的 pricingUrl 归成 quota（实测缺陷）', () => {
  assert.equal(
    classifyError({ code: 'SERVER', message: 'qoder: {"pricingUrl":"https://qoder.com/pricing?client=qoder"} (112/model_error)' }),
    'quota',
  )
})

test('classifyError: 「模型对账号不存在」归成 unavailable', () => {
  assert.equal(classifyError({ message: 'model [hy3] is not allowed for user type [personal_free_user]' }), 'unavailable')
  assert.equal(classifyError({ message: 'model [hy3-x] service info not found' }), 'unavailable')
})

test('classifyError: 额度措辞必须先于「该模型」判断（顺序陷阱）', () => {
  assert.equal(classifyError({ message: '账号在该模型上的额度已用尽' }), 'quota')
})

// ── 协议转换 ──────────────────────────────────────────────────────────────────

test('toHarnessMessages: 字符串 content 必须转成块数组（实测缺陷）', () => {
  const out = toHarnessMessages([{ role: 'user', content: '你好' }])
  assert.deepEqual(out[0].content, [{ type: 'text', text: '你好' }])
})

test('toHarnessMessages: 保留 tool_call_id 与 assistant 的 tool_calls', () => {
  const out = toHarnessMessages([
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{"p":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'body' },
  ])
  assert.equal(out[0].content[0].type, 'tool-call')
  assert.equal(out[0].content[0].name, 'read')
  assert.equal(out[1].toolCallId, 'c1')
})

test('toHarnessMessages: 图片块转换', () => {
  const out = toHarnessMessages([{
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  }])
  assert.equal(out[0].content[0].type, 'image')
  assert.equal(out[0].content[0].mediaType, 'image/png')
})

test('toHarnessTools: OpenAI 嵌套形态拆成扁平（实测崩溃）', () => {
  const out = toHarnessTools([{
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查天气',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    },
  }])
  assert.equal(out[0].name, 'get_weather')
  assert.equal(out[0].description, '查天气')
  assert.equal(out[0].function, undefined, 'must be flat, not nested')
})

test('toHarnessTools: description 缺失补空串（否则适配器读 .length 崩溃）', () => {
  const out = toHarnessTools([{ type: 'function', function: { name: 'bare' } }])
  assert.equal(out[0].description, '')
  assert.equal(out[0].parameters.type, 'object')
})

test('parseChatRequest: 缺 model / messages 时拒绝', () => {
  assert.equal(parseChatRequest({}).ok, false)
  assert.equal(parseChatRequest({ model: 'x' }).ok, false)
  assert.equal(parseChatRequest({ model: 'x', messages: [] }).ok, false)
  assert.equal(parseChatRequest({ model: 'x', messages: [{ role: 'user', content: 'y' }] }).ok, true)
})

// ── SSE 写出 ──────────────────────────────────────────────────────────────────

test('ChatCompletionsWriter: 文本增量产出 OpenAI 帧', () => {
  const writer = new ChatCompletionsWriter({ model: 'fast' })
  const first = writer.push({ type: 'text-delta', text: 'Hello' })
  assert.match(first, /"role":"assistant"/)
  assert.match(first, /"content":"Hello"/)
  const completion = writer.completion()
  assert.equal(completion.model, 'fast')
  assert.equal(completion.choices[0].message.content, 'Hello')
  assert.equal(completion.choices[0].finish_reason, 'stop')
})

test('ChatCompletionsWriter: 思考走 reasoning_content', () => {
  const writer = new ChatCompletionsWriter({ model: 'fast' })
  writer.push({ type: 'reasoning-delta', text: 'pondering' })
  writer.push({ type: 'text-delta', text: 'answer' })
  const completion = writer.completion()
  assert.equal(completion.choices[0].message.content, 'answer')
  assert.equal(completion.choices[0].message.reasoning_content, 'pondering')
})

test('ChatCompletionsWriter: 失败时 end() 给错误帧而不是假成功', () => {
  const writer = new ChatCompletionsWriter({ model: 'fast' })
  writer.push({ type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER' } } })
  const tail = writer.end()
  assert.match(tail, /"error"/)
  assert.match(tail, /boom/)
  assert.match(tail, /\[DONE\]/)
  assert.equal(writer.completion(), null)
})

test('ChatCompletionsWriter: 工具调用聚合', () => {
  const writer = new ChatCompletionsWriter({ model: 'fast' })
  writer.push({ type: 'tool-call-delta', index: 0, id: 'c1', name: 'read', argumentsDelta: '{"p"' })
  writer.push({ type: 'tool-call-delta', index: 0, argumentsDelta: ':"a"}' })
  const completion = writer.completion()
  assert.equal(completion.choices[0].message.tool_calls.length, 1)
  assert.equal(completion.choices[0].message.tool_calls[0].function.arguments, '{"p":"a"}')
  assert.equal(completion.choices[0].finish_reason, 'tool_calls')
})

// ── 渠道状态整形 ──────────────────────────────────────────────────────────────

test('shapeChannelStatus: 把 pack 的嵌套形状摊平成页面要的', () => {
  const raw = {
    statuses: {
      trae: { models: { total: 28, disabled: 2 }, accounts: { total: 6, enabled: 6 }, closed: false },
      buddy: { models: { total: 25, disabled: 0 }, accounts: { total: 0, enabled: 0 }, closed: true },
    },
  }
  const byProvider = new Map([
    ['trae', [
      { id: 'trae-1', provider: 'trae', enabled: true, nickname: '张三' },
      { id: 'trae-2', provider: 'trae', enabled: false },
    ]],
  ])
  const shaped = shapeChannelStatus(raw, byProvider)

  assert.equal(shaped.length, 2)
  const trae = shaped.find(channel => channel.provider === 'trae')
  assert.equal(trae.models.total, 28)
  assert.equal(trae.accounts.total, 6)
  assert.equal(trae.accounts.entries.length, 2)

  const buddy = shaped.find(channel => channel.provider === 'buddy')
  assert.equal(buddy.closed, true)
  assert.equal(buddy.accounts.entries.length, 0)
})

test('shapeChannelStatus: 空输入不抛错', () => {
  assert.deepEqual(shapeChannelStatus(null, null), [])
  assert.deepEqual(shapeChannelStatus({}, new Map()), [])
})

// ── 统一入口的路径兼容（base_url 带不带 /v1 都要能用）────────────────────────

test('routeAggregate: /v1/... 是统一入口', () => {
  assert.deepEqual(routeAggregate('/v1/chat/completions', new URLSearchParams()), {
    aggregateId: null,
    rest: '/v1/chat/completions',
  })
  assert.deepEqual(routeAggregate('/v1/models', new URLSearchParams()), {
    aggregateId: null,
    rest: '/v1/models',
  })
})

test('routeAggregate: 不带 /v1 的写法也认（不同客户端的约定相反）', () => {
  // 有的客户端 base_url 填 http://host/v1 并自己拼 /chat/completions，
  // 有的填 http://host 并自己拼 /v1/chat/completions。两种都得能用。
  assert.deepEqual(routeAggregate('/chat/completions', new URLSearchParams()), {
    aggregateId: null,
    rest: '/v1/chat/completions',
  })
  assert.deepEqual(routeAggregate('/models', new URLSearchParams()), {
    aggregateId: null,
    rest: '/v1/models',
  })
})

test('routeAggregate: /agg/<id>/v1/... 把汇聚点写进路径', () => {
  assert.deepEqual(routeAggregate('/agg/fast/v1/chat/completions', new URLSearchParams()), {
    aggregateId: 'fast',
    rest: '/v1/chat/completions',
  })
  // 汇聚点 id 需要 URL 解码
  assert.deepEqual(routeAggregate('/agg/a%20b/v1/models', new URLSearchParams()), {
    aggregateId: 'a b',
    rest: '/v1/models',
  })
})

test('routeAggregate: ?aggregate= 可以在统一入口上指定汇聚点', () => {
  assert.deepEqual(routeAggregate('/v1/models', new URLSearchParams('aggregate=cheap')), {
    aggregateId: 'cheap',
    rest: '/v1/models',
  })
})

test('routeAggregate: 不相干的路径返回 null（交给别的分支）', () => {
  for (const path of ['/api/admin/list', '/healthz', '/static/app.js', '/admin/decisions', '/']) {
    assert.equal(routeAggregate(path, new URLSearchParams()), null, `${path} must not be routed here`)
  }
})

// ── 汇聚点的名称（name）与 id ────────────────────────────────────────────────

test('normalizeAggregates: 没有 name 时用 id 顶上', () => {
  // 旧配置只有 id。让 name 总有值，界面就不用到处判空，
  // 也不会出现「有的卡片有名字、有的只有一串 id」的参差感。
  const [entry] = normalizeAggregates([
    { id: 'fast', apiKey: 'k', members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.equal(entry.name, 'fast')
})

test('normalizeAggregates: 有 name 时保留，并去掉首尾空白', () => {
  const [entry] = normalizeAggregates([
    { id: 'fast', name: '  日常对话  ', apiKey: 'k', members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.equal(entry.name, '日常对话')
})

test('normalizeAggregates: 空白 name 视为没填', () => {
  const [entry] = normalizeAggregates([
    { id: 'fast', name: '   ', apiKey: 'k', members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.equal(entry.name, 'fast')
})

test('name 与 id 是两个独立字段，id 才是客户端填的 model', () => {
  const [entry] = normalizeAggregates([
    { id: 'fast', name: '快速', apiKey: 'k', members: [{ provider: 'p', model: 'm' }] },
  ])
  assert.equal(entry.id, 'fast', 'the client-facing model name must stay unchanged')
  assert.equal(entry.name, '快速')
})

// ── id 校验与改名 ────────────────────────────────────────────────────────────

test('isValidAggregateId: 接受常见写法', () => {
  for (const id of ['fast', 'cheap', 'a1', 'my-model', 'my_model', 'v1.2', '代码补全', '中文fast']) {
    assert.equal(isValidAggregateId(id), true, `${id} should be valid`)
  }
})

test('isValidAggregateId: 拒绝会破坏 URL 或解析的字符', () => {
  // id 要当 /agg/<id>/v1 的路径段，这些字符要么需要转义、要么直接破坏解析
  for (const id of ['', '   ', 'a b', 'a/b', 'a\\b', 'a?b', 'a#b', 'a%b', null, undefined, 123]) {
    assert.equal(isValidAggregateId(id), false, `${String(id)} should be rejected`)
  }
})

test('isValidAggregateId: 长度上限 64', () => {
  assert.equal(isValidAggregateId('a'.repeat(64)), true)
  assert.equal(isValidAggregateId('a'.repeat(65)), false)
})

test('isValidAggregateId: 首尾空白会被 trim 后再判断', () => {
  assert.equal(isValidAggregateId('  fast  '), true)
})

test('ALL_FAILED 的错误信息包含每个成员的上游原文', async () => {
  // 用户只看到「every member failed: trae/... (quota)」时无法判断该等多久。
  // 原文（"exceeded the rate limit"）才是判断依据，必须带出来。
  const table = stickyTable([
    { provider: 'trae', model: 'deepseek-v4.1-flash' },
    { provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017' },
  ])
  const runtime = fakeRuntime({
    fail: {
      'trae/deepseek-v4.1-flash': { message: "We're sorry, your requests have exceeded the rate limit. (code=4011)" },
      'raccoon/sn-deepseek-v4-1-flash-1017': { message: '积分余额不足，请充值后重试' },
    },
  })

  const chunks = await collect(runPoller({
    list: table,
    runtime,
    request: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
  }))

  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.failure.code, 'ALL_FAILED')
  const message = finish.reason.failure.message

  // 每个成员各占一行，带类别与原文
  assert.match(message, /every member of "fast" failed:/)
  assert.match(message, /-\s+trae\/deepseek-v4\.1-flash \(rate_limit\)/)
  assert.match(message, /-\s+raccoon\/sn-deepseek-v4-1-flash-1017 \(quota\)/)
  assert.match(message, /exceeded the rate limit/)
  assert.match(message, /积分余额不足/)
})

test('软限流（4011）按 rate_limit 处理，不按天数阻断', async () => {
  // 实测：trae 的 4011 是「软限流」，渠道包自己按 1 小时记录；
  // 若被当成 quota 会阻断到次日零点，账号看起来像废了一整天。
  const table = stickyTable([{ provider: 'trae', model: 'deepseek-v4.1-flash' }])
  const runtime = fakeRuntime({
    fail: {
      'trae/deepseek-v4.1-flash': { message: "We're sorry, your requests have exceeded the rate limit. (code=4011)" },
    },
  })

  await collect(runPoller({
    list: table,
    runtime,
    request: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
  }))

  const row = table.healthOf('fast').find(item => item.provider === 'trae')
  assert.notEqual(row, undefined)
  assert.equal(row.blocked, true, '应被阻断')
  assert.equal(row.blockedKind, 'rate_limit', '必须记成 rate_limit，而不是 quota')
  const hours = (row.blockedUntil - Date.now()) / 3_600_000
  assert.ok(hours <= 1.1, `限流应在约 1 小时内恢复，实际 ${hours.toFixed(1)} 小时`)
})

test('QUOTA 类 code 配上限流原文时，以原文为准', () => {
  // 实测：trae 的 4011 可能被包装成 QUOTA 类 code，但原文明确说 rate limit。
  // 按 code 判会把「限流一小时」误当成「额度用尽到明天」。
  const error = Object.assign(new Error('exceeded the rate limit (code=4011)'), { code: 'QUOTA_EXCEEDED' })
  assert.equal(classifyError(error), 'rate_limit')
})

test('transferState: 已有阻断不因配置变更而升级', () => {
  // 实测 bug：保存配置会调 transferState，而它曾对 policy 阻断调 restoreUntil()
  // 重算；rateLimitWindowMs 每调一次就把失败计数 +1，于是「重算」变成「升级」。
  // 实测删 8 个汇聚点产生 8 次 model list changed，把 60 秒限流升成了 1 小时。
  const table = stickyTable([{ provider: 'p1', model: 'a' }])
  const member = { provider: 'p1', model: 'a' }
  const before = table.block('fast', member, 'rate_limit', 'too many requests')
  const window1 = before.until - Date.now()

  // 第一次转移：时间必须原样
  const table2 = stickyTable([{ provider: 'p1', model: 'a' }])
  table.transferState(table2)
  const after1 = table2.blocked.get('fast/p1/a')
  assert.ok(after1 !== undefined, '阻断应被搬过去')
  assert.equal(after1.until, before.until, '恢复时刻必须原样保留，不能重算')

  // 再转移 5 次，仍然不变（模拟多次保存配置）
  let current = table2
  for (let i = 0; i < 5; i += 1) {
    const next = stickyTable([{ provider: 'p1', model: 'a' }])
    current.transferState(next)
    current = next
  }
  const after6 = current.blocked.get('fast/p1/a')
  assert.equal(after6.until, before.until, '反复转移也不该延长窗口')

  // 且窗口没有被升级成 1 小时
  assert.ok(window1 < 10 * 60_000, `首个窗口应是 60 秒级，实际 ${Math.round(window1 / 1000)} 秒`)
})

test('transferState: 保留连续命中计数，不重置为第一次', () => {
  // 计数若不搬过去，下次真被限流会从 60 秒重新算，丢掉「已连续被限几次」
  const table = stickyTable([{ provider: 'p1', model: 'a' }])
  const member = { provider: 'p1', model: 'a' }
  table.block('fast', member, 'rate_limit', 'burst')   // 第 1 次 → 60s
  // 立即再限一次会升级到 5 分钟
  const second = table.block('fast', member, 'rate_limit', 'burst')
  const window2 = second.until - Date.now()
  assert.ok(window2 > 60_000, `第二次应已升级，实际 ${Math.round(window2 / 1000)} 秒`)

  const table2 = stickyTable([{ provider: 'p1', model: 'a' }])
  table.transferState(table2)
  assert.equal(table2.blocked.get('fast/p1/a').until, second.until, '升级后的时刻要保留')
})

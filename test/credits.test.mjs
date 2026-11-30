/**
 * 积分字段解析的离线测试。
 *
 * 这一套锁的是「字段名猜错」这类 bug：它不会报错，只会让界面上整块信息静默消失。
 * 实测踩过一次——我按 `total / amount / remaining / credits / balance` 这几个**猜的**
 * 字段名去找积分，结果 CodeBuddy 明明有 1293 积分，界面上什么都不显示。
 *
 *   node test/credits.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const APP = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')

/**
 * 从 app.js 里取出 `creditSummaryOf` 的函数体，在沙箱里执行。
 *
 * 直接内联一份实现会和真代码漂移，所以这里用 `new Function` 求值源文件里的那一份。
 */
function extract(name) {
  const start = APP.indexOf(`function ${name}(`)
  assert.ok(start > 0, `${name} must exist in app.js`)
  // 找到函数结尾：从起点往后数大括号
  let depth = 0
  let index = APP.indexOf('{', start)
  const begin = index
  for (; index < APP.length; index += 1) {
    if (APP[index] === '{') depth += 1
    else if (APP[index] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  return APP.slice(start, index + 1)
}

/**
 * 把所有被测函数放进**同一个作用域**求值。
 *
 * 它们之间有调用关系（`creditSummaryOf` → `readBalance` → `packagesDetail`），
 * 分开 eval 会得到 `ReferenceError`。一次拼好再 `new Function` 最省事，
 * 也保证测的是源码里的真实现而不是复制品。
 */
const MODULE = new Function(`
  ${extract('readBalance')}
  ${extract('packagesDetail')}
  ${extract('findBalanceOf')}
  ${extract('findCreditOf')}
  ${extract('creditSummaryOf')}
  ${extract('kilo')}
  return { readBalance, packagesDetail, findBalanceOf, findCreditOf, creditSummaryOf, kilo }
`)()

const { creditSummaryOf, kilo, findCreditOf, readBalance, findBalanceOf } = MODULE

/** pack 的真实返回形状（取自实机）。 */
const REAL_CREDITS = [
  { accountId: 'buddy-a', nickname: '点吧', status: { active: true, todayCheckedIn: true, streakDays: 6, dailyCredit: 100, todayCredit: 100, totalCredits: 600 } },
  { accountId: 'buddy-b', nickname: '157', status: { active: true, todayCheckedIn: true, streakDays: 5, dailyCredit: 100, todayCredit: 100, totalCredits: 500 } },
]

const REAL_BALANCES = [
  { accountId: 'buddy-a', nickname: '点吧', balance: { total: 1293.17, packages: [{ name: '裂变包', remaining: 0, total: 100 }] } },
  { accountId: 'buddy-b', nickname: '157', balance: { total: 2039.99, packages: [] } },
]

test('creditSummaryOf: 从真实形状里读出可用余额（求和）', () => {
  const summary = creditSummaryOf(REAL_CREDITS, REAL_BALANCES)
  // 1293.17 + 2039.99 —— 与 OFM 界面上的「3.3K」一致
  assert.ok(Math.abs(summary.available - 3333.16) < 0.01, `got ${summary.available}`)
})

test('creditSummaryOf: 读出今日已领与连续签到', () => {
  const summary = creditSummaryOf(REAL_CREDITS, REAL_BALANCES)
  assert.equal(summary.today, 200, 'todayCredit is summed across accounts')
  assert.equal(summary.streakDays, 6, 'streakDays takes the max, not the sum')
})

test('creditSummaryOf: 没有余额数据时退回 totalCredits', () => {
  // 只读 status 的渠道（不支持 balances）不该什么都不显示
  const summary = creditSummaryOf(REAL_CREDITS, [])
  assert.equal(summary.available, 1100, '600 + 500')
  assert.equal(summary.today, 200)
})

test('creditSummaryOf: status 为 null 的账号被跳过而不抛错', () => {
  const summary = creditSummaryOf(
    [{ accountId: 'x', status: null }, { accountId: 'y', status: { totalCredits: 300, todayCredit: 50 } }],
    [],
  )
  assert.equal(summary.available, 300)
  assert.equal(summary.today, 50)
})

test('creditSummaryOf: 全空输入返回全 null（调用方据此不显示这一项）', () => {
  for (const input of [[undefined, undefined], [[], []], [null, null]]) {
    const summary = creditSummaryOf(input[0], input[1])
    assert.equal(summary.available, null)
    assert.equal(summary.today, null)
    assert.equal(summary.streakDays, null)
  }
})

test('creditSummaryOf: 非数字字段不被当成 0', () => {
  // 一个渠道若把字段写成字符串，不该被静默算成 0 而误导用户
  const summary = creditSummaryOf([{ status: { totalCredits: '600', todayCredit: '100' } }], [])
  assert.equal(summary.available, null)
  assert.equal(summary.today, null)
})

test('kilo: 与 OFM 一致的紧凑数字', () => {
  assert.equal(kilo(999), '999')
  assert.equal(kilo(1000), '1.0K')
  assert.equal(kilo(3333), '3.3K')
  assert.equal(kilo(12345), '12K')
  assert.equal(kilo(null), '—')
  assert.equal(kilo(Number.NaN), '—')
})

test('app.js 不再使用猜出来的字段名', () => {
  // 这两个函数是「按猜的字段名找积分」时代的残留，删掉后才不会有人再走老路
  assert.doesNotMatch(APP, /creditTotalOf/, 'the guessed-field helper must be gone')
  assert.doesNotMatch(APP, /numericCreditOf/, 'the guessed-field helper must be gone')
})

test('统计行的模型计数只用一个数据源', () => {
  // 「模型 12/25」与「已开启 25/25」互相矛盾的那个 bug：
  // 分子来自 provider.status、分母来自 model.list。现在两者都取 channel.modelList，
  // 并且统计行由 `paintModelMeta` 统一计算——模型区局部重绘时会连带刷新它。
  const start = APP.indexOf('// ── 3. 统计行 ──')
  assert.ok(start > 0, 'stats row must be locatable')
  const section = APP.slice(start, start + 2000)
  assert.match(section, /const total = channel\.modelList\.length/, 'total comes from modelList')
  assert.match(section, /channel\.modelList\.filter\(model => !model\.disabled\)/, 'usable comes from modelList')
  assert.doesNotMatch(section, /channel\.models\.total/, 'must not use provider.status counts')
  // 这一句是「两块数字不再打架」的关键：模型区重绘后必须通知统计行
  assert.match(section, /channel\.__refreshModelMeta = paintModelMeta/,
    'the stats row must expose a refresh hook for the model section')
})

// ── 账号行的两个徽章 ──────────────────────────────────────────────────────────

test('findCreditOf: 按 accountId 找到账号的积分状态', () => {
  const credits = [
    { accountId: 'a', status: { todayCheckedIn: true, todayCredit: 100, streakDays: 6 } },
    { accountId: 'b', status: null },
  ]
  const a = findCreditOf(credits, 'a')
  assert.equal(a.todayCheckedIn, true)
  assert.equal(a.todayCredit, 100)
  // status 为 null 的账号返回 null，调用方据此不显示徽章
  assert.equal(findCreditOf(credits, 'b'), null)
  assert.equal(findCreditOf(credits, 'missing'), null)
  assert.equal(findCreditOf(undefined, 'a'), null)
})

test('findBalanceOf: 按 accountId 找到可用余额', () => {
  const balances = [
    { accountId: 'a', balance: { total: 1293.17 } },
    { accountId: 'b', balance: null },
  ]
  assert.deepEqual(findBalanceOf(balances, 'a'), { kind: 'value', value: 1293.17, detail: '' })
  // balance 为 null → 不可用（不是数值 0）
  assert.equal(findBalanceOf(balances, 'b').kind, 'unavailable')
  assert.equal(findBalanceOf(balances, 'missing').kind, 'unavailable')
  assert.equal(findBalanceOf(undefined, 'a').kind, 'unavailable')
})

// ── 余额的三种状态（这是「其他渠道不显示积分」那个缺陷的核心）──────────────────

test('readBalance: total = 0 是真实余额，不能当成「没有数据」', () => {
  // trae 有 2 个账号余额确实是 0（用完了），之前被隐藏，看起来像功能坏了
  const reading = readBalance({ balance: { total: 0, packages: [] } })
  assert.equal(reading.kind, 'value')
  assert.equal(reading.value, 0)
})

test('readBalance: balance 为 null 才算不可用', () => {
  // minimax / codearts 的真实返回
  assert.equal(readBalance({ balance: null }).kind, 'unavailable')
  assert.equal(readBalance({}).kind, 'unavailable')
  assert.equal(readBalance(null).kind, 'unavailable')
})

test('readBalance: total 缺失时用 packages.remaining 求和兜底', () => {
  const reading = readBalance({
    balance: { packages: [{ remaining: 100 }, { remaining: 50 }] },
  })
  assert.equal(reading.kind, 'value')
  assert.equal(reading.value, 150)
})

test('readBalance: packages 明细进 detail，供悬停查看', () => {
  // trae 的账号有 7~20 个额度包，只给一个总数不够
  const reading = readBalance({
    balance: {
      total: 500,
      packages: [
        { name: '每月登录赠送', remaining: 0, total: 500, active: true },
        { name: '活动赠送', remaining: 120, total: 200, active: true },
      ],
    },
  })
  assert.equal(reading.value, 500)
  assert.match(reading.detail, /每月登录赠送 0\/500/)
  assert.match(reading.detail, /活动赠送 120\/200/)
})

test('readBalance: 实机数据快照（10 个渠道各自的形态）', () => {
  // 这些值取自实机，覆盖三种状态
  const cases = [
    ['buddy', { total: 1293.17 }, 'value', 1293.17],
    ['lobsterai', { total: 699.55 }, 'value', 699.55],
    ['loomy', { total: 5654 }, 'value', 5654],
    ['raccoon', { total: 5244 }, 'value', 5244],
    ['workbuddy', { total: 350 }, 'value', 350],
    ['qoder', { total: 0 }, 'value', 0],
    ['zcode', { total: 0 }, 'value', 0],
  ]
  for (const [provider, balance, kind, value] of cases) {
    const reading = readBalance({ balance })
    assert.equal(reading.kind, kind, `${provider} kind`)
    assert.equal(reading.value, value, `${provider} value`)
  }
  // 这两个渠道 balance 是 null
  for (const provider of ['minimax', 'codearts']) {
    assert.equal(readBalance({ balance: null }).kind, 'unavailable', `${provider} must be unavailable`)
  }
})

test('creditSummaryOf: 余额为 0 时仍有读数（不回退 totalCredits）', () => {
  // 全 0 余额是「用完了」，不是「没数据」——此时不该显示历史累计
  const summary = creditSummaryOf([{ status: { totalCredits: 600 } }], [{ balance: { total: 0 } }])
  assert.equal(summary.available, 0)
})

test('账号行的余额徽章覆盖三种状态', () => {
  const start = APP.indexOf('function renderAccountRow(')
  const end = APP.indexOf('function miniButton(', start)
  const section = APP.slice(start, end)
  // 有数值（含 0）→ 显示数字
  assert.match(section, /balance\.kind === 'value'/, 'must branch on readBalance result')
  assert.match(section, /剩余积分 \$\{kilo\(balance\.value\)\}/, 'value branch shows the number')
  // 不可用 → 显式文字
  assert.match(section, /余额不可用/, 'unavailable branch must say so')
  // 徽章总是渲染（只要渠道支持余额），不再「读不到就不显示」
  assert.match(section, /if \(channel\.supportsBalances\) \{/, 'the badge must always render for supported channels')
})

test('账号行的徽章数值与 OFM 一致（今日已领 100 / 剩余 1.3K、2.0K）', () => {
  // 这是从实机数据取的：两个账号各领了 100，余额分别是 1293.17 与 2039.97
  const credits = [
    { accountId: 'p1', status: { todayCheckedIn: true, todayCredit: 100, streakDays: 6 } },
    { accountId: 'p2', status: { todayCheckedIn: true, todayCredit: 100, streakDays: 5 } },
  ]
  const balances = [
    { accountId: 'p1', balance: { total: 1293.17 } },
    { accountId: 'p2', balance: { total: 2039.97 } },
  ]
  assert.equal(kilo(findCreditOf(credits, 'p1').todayCredit), '100')
  const b1 = findBalanceOf(balances, 'p1')
  const b2 = findBalanceOf(balances, 'p2')
  assert.equal(b1.kind, 'value')
  assert.equal(kilo(b1.value), '1.3K')
  assert.equal(kilo(b2.value), '2.0K')
})

test('账号行渲染出四个操作按钮（测试/续期/开关/移除）', () => {
  const start = APP.indexOf('function renderAccountRow(')
  assert.ok(start > 0, 'renderAccountRow must exist')
  const end = APP.indexOf('function miniButton(', start)
  const section = APP.slice(start, end)
  for (const label of ['测试', '续期', '移除']) {
    assert.ok(section.includes(`'${label}'`), `missing "${label}" button`)
  }
  // 开关按钮的文字是状态的**对立面**：已关闭时显示「启用」，否则「已关闭」
  assert.match(section, /account\.enabled === false \? '启用' : '已关闭'/,
    'the toggle label must be the opposite of the current state (OFM behaviour)')
  // 四个按钮按 OFM 的顺序追加
  assert.match(section, /acts\.append\(test, refresh, toggle, remove\)/, 'button order must match OFM')
})

test('账号行的状态与到期用中点连接（OFM 格式）', () => {
  const start = APP.indexOf('function renderAccountRow(')
  const end = APP.indexOf('function miniButton(', start)
  const section = APP.slice(start, end)
  assert.match(section, /`\$\{stateText\} · \$\{expiry\}`/, 'state and expiry joined with a middle dot')
})

test('两个徽章只在有意义时显示', () => {
  const start = APP.indexOf('function renderAccountRow(')
  const end = APP.indexOf('function miniButton(', start)
  const section = APP.slice(start, end)
  // 「今日已领」只在真的签到过时出现，否则会有「今日已领 0」的噪音
  assert.match(section, /credit\?\.todayCheckedIn === true/, 'the today badge needs todayCheckedIn')
  // 「剩余积分」只在渠道声明支持余额时出现
  assert.match(section, /channel\.supportsBalances/, 'the balance badge needs supportsBalances')
  // 读不到余额时显示「余额不可用」而不是静默
  assert.match(section, /余额不可用/, 'must state that the balance is unavailable')
})

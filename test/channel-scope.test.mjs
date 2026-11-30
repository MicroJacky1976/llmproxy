/**
 * 「单渠道操作只刷自己那张卡」的回归测试。
 *
 * 缺陷：点 CodeBuddy 的「一键领取」，其它 12 个渠道也跟着重建、闪一下。
 * 根因是每个渠道级操作完都调 `loadChannels()`（重建整张列表）。
 *
 * 这里锁两半：
 *   1. 前端所有渠道级操作用 `refreshChannel(provider)` 而不是 `loadChannels()`；
 *   2. 后端 `GET /api/admin/channels?provider=x` 只返回那一个渠道。
 *
 *   node test/channel-scope.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const APP = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
const ADMIN = fs.readFileSync(path.join(process.cwd(), 'lib', 'admin.js'), 'utf8')

/** 去掉注释后取一段代码（注释里提到 loadChannels 是说明理由，不算违规）。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

/** 取一个函数的源码段（按大括号配平）。 */
function extract(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start > 0, `${name} must exist`)
  let depth = 0
  let index = source.indexOf('{', start)
  for (; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  return source.slice(start, index + 1)
}

const CODE = stripComments(APP)

test('渠道级操作不再触发全量重建', () => {
  // 只允许两处全量刷新：首屏载入（refresh 里 Promise.all 那一次）与显式重试。
  // 其余渠道操作必须走 refreshChannel。
  const calls = CODE.match(/await loadChannels\(\)/g) ?? []
  assert.equal(calls.length, 0,
    `no channel action may call loadChannels(); found ${calls.length}. Use refreshChannel(provider).`)
})

test('每个渠道级操作都走单渠道刷新', () => {
  // 这些操作都只影响一个渠道：领取/刷新余额/续期/停用/移除/登录。
  //
  // 有两种写法都算数：
  //   - `refreshChannel(provider)`                 —— 只影响卡片
  //   - `refreshAfterAccountChange(provider)`      —— 还会影响「哪些模型可选」
  //     （登录成功 / 启停账号 / 移除账号），内部也是先刷新这一张卡
  const direct = (CODE.match(/await refreshChannel\(channel\.provider\)/g) ?? []).length
  const viaHelper = (CODE.match(/await refreshAfterAccountChange\(/g) ?? []).length
  assert.ok(direct + viaHelper >= 6,
    `expected several per-channel refreshes, found ${direct} direct + ${viaHelper} helper`)
})

test('refreshChannel 只替换那一个 DOM 节点', () => {
  const body = extract(CODE, 'refreshChannel')
  assert.match(body, /querySelector\(`\.channel\[data-provider=/, 'must locate the one card')
  assert.match(body, /\.replaceWith\(/, 'must replace only that node')
  // 关键反例：它不能清空整个容器
  assert.doesNotMatch(body, /host\.innerHTML\s*=\s*''/, 'must not wipe the whole list')
})

test('refreshChannel 带 provider 查询参数，不拉全部', () => {
  const body = extract(CODE, 'refreshChannel')
  assert.match(body, /\/api\/admin\/channels\?provider=/, 'must ask for one provider only')
  assert.match(body, /encodeURIComponent/, 'the provider must be URL-encoded')
})

test('refreshChannel 绝不盲取数组第一条（「3 个 CodeBuddy」那个 bug）', () => {
  const body = extract(CODE, 'refreshChannel')
  // 第一版是 `channel[0]`：旧后端忽略 ?provider= 时返回全部 13 条，
  // 于是刷新任意渠道都拿到 buddy（字母序第一），目标卡被替换成 CodeBuddy，
  // 点几次就出现几张。必须按 provider 查找。
  assert.doesNotMatch(body, /Array\.isArray\(channel\)\s*\?\s*channel\[0\]/,
    'must not blindly take the first row')
  assert.match(body, /rows\.find\(entry => entry\?\.provider === provider\)/,
    'must locate the row by provider')
  // 找不到时要明确失败，不能拿别的渠道顶替
  assert.match(body, /rows\.length/, 'the failure message should report what came back')
})

test('refreshChannel 兼容「后端忽略 ?provider=」的旧版本', () => {
  // 前端要能在两种后端下都正确：新后端返回 1 条，旧后端返回 13 条
  const body = extract(CODE, 'refreshChannel')
  assert.match(body, /Array\.isArray\(channel\) \? channel : \[channel\]/,
    'must normalise both a bare object and an array')
  // 按 provider 找意味着两条路径都安全
  assert.match(body, /entry\?\.provider === provider/, 'matching is by provider, not position')
})

test('refreshChannel 在找不到卡片时安全返回', () => {
  const body = extract(CODE, 'refreshChannel')
  assert.match(body, /if \(existing === null\) return false/, 'must not throw when the card is gone')
})

test('后端支持 ?provider= 只返回一个渠道', () => {
  assert.match(ADMIN, /query\?\.provider/, 'the route must read the provider query')
  assert.match(ADMIN, /const providers = only === null \? allProviders\(\) : \[only\]/,
    'it must narrow the provider list when one is named')
  // 未知渠道要明确拒绝，而不是悄悄返回空数组
  assert.match(ADMIN, /unknown provider/, 'an unknown provider must be a 400')
})

test('后端在只查一个渠道时也只打一份 RPC', () => {
  // 这个路由是 `routes.set('GET …', async query => {...})` 形式，不是具名函数，
  // 所以按字符串切片取它到下一个 routes.set 之间的部分。
  const start = ADMIN.indexOf("routes.set('GET /api/admin/channels'")
  assert.ok(start > 0, 'the channels route must exist')
  const next = ADMIN.indexOf('routes.set(', start + 10)
  const body = ADMIN.slice(start, next > 0 ? next : start + 4000)
  assert.match(body, /rpc\.call\(RPC\.providerStatus, \{ providers \}\)/,
    'provider.status must receive the narrowed list')
})

// ── 行为验证：用 DOM 桩跑一次单卡替换 ─────────────────────────────────────────

test('DOM 桩验证：替换一张卡不影响兄弟节点', () => {
  /** 极简节点。 */
  class El {
    constructor(attrs = {}) {
      this.attrs = attrs
      this.children = []
      this.replaced = null
      this.parent = null
    }
    append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n) } }
    replaceWith(next) {
      if (this.parent === null) return
      const at = this.parent.children.indexOf(this)
      next.parent = this.parent
      this.parent.children[at] = next
      this.replaced = next
    }
    matches(provider) { return this.attrs['data-provider'] === provider }
  }

  class Host extends El {
    querySelector(selector) {
      const match = /data-provider="([^"]+)"/.exec(selector)
      const provider = match === null ? '' : match[1]
      return this.children.find(child => child.matches(provider)) ?? null
    }
  }

  const host = new Host()
  const cards = ['buddy', 'trae', 'lobsterai'].map(provider => new El({ 'data-provider': provider }))
  host.append(...cards)

  const target = host.querySelector('.channel[data-provider="buddy"]')
  assert.equal(target, cards[0])

  const next = new El({ 'data-provider': 'buddy' })
  target.replaceWith(next)

  assert.equal(host.children.length, 3, 'the list keeps its size')
  assert.equal(host.children[0], next, 'the target card is swapped')
  assert.equal(host.children[1], cards[1], 'sibling 1 is untouched (same object)')
  assert.equal(host.children[2], cards[2], 'sibling 2 is untouched (same object)')
})

test('行为验证：旧后端返回 13 条时，也能挑出目标渠道', () => {
  // 这一段是「3 个 CodeBuddy」的直接复现与修复验证：
  // 旧后端忽略 ?provider=，返回全部渠道且按字母序 buddy 排第一。
  // 盲取 [0] → buddy；按 provider 查找 → cline。两种后端都要对。
  const ALL = [
    { provider: 'buddy', name: 'CodeBuddy 国内版' },
    { provider: 'cline', name: 'Cline' },
    { provider: 'codearts', name: 'CodeArts' },
    { provider: 'gemini', name: 'Gemini' },
  ]

  /** 复刻 refreshChannel 里的选取逻辑。 */
  const pick = (response, provider) => {
    const rows = Array.isArray(response) ? response : [response]
    return rows.find(entry => entry?.provider === provider)
  }

  // 旧后端：忽略参数，返回全部
  assert.equal(pick(ALL, 'cline').name, 'Cline', 'old backend: must find cline, not buddy')
  assert.notEqual(pick(ALL, 'cline').name, 'CodeBuddy 国内版', 'must not fall back to the first row')

  // 新后端：只返回一条
  assert.equal(pick([{ provider: 'cline', name: 'Cline' }], 'cline').name, 'Cline')

  // 单对象（另一种可能的形状）
  assert.equal(pick({ provider: 'cline', name: 'Cline' }, 'cline').name, 'Cline')

  // 响应里没有目标渠道 → undefined（调用方据此跳过替换）
  assert.equal(pick(ALL, 'minimax'), undefined, 'must return undefined rather than a wrong row')

  // 反例：演示盲取 [0] 会取错
  assert.equal(ALL[0].name, 'CodeBuddy 国内版',
    'this is why taking [0] was wrong: buddy sorts first')
})

/**
 * 前端与后端数据契约的对齐测试。
 *
 * 这一类 bug 的共同点：**后端结构变了，前端还读旧字段**，于是页面在一个
 * 与业务毫无关系的地方崩掉（`Cannot read properties of undefined (reading 'length')`），
 * 而用户看到的只是一句英文报错。
 *
 * 已经发生过两次：`entries` → `groups` → `aggregates`。
 * 这个测试锁住「前端读的字段必须存在于后端返回里」。
 *
 *   node test/contract.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { normalizeSettings, SETTINGS_VERSION } from '../lib/settings.js'
import { classifyError } from '../lib/poller.js'

const APP = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
const ADMIN = fs.readFileSync(path.join(process.cwd(), 'lib', 'admin.js'), 'utf8')

/** 一个确定性的 key 生成器。 */
const keyFor = id => `agg-contract-${id}-000000000000`

/** 造一份当前版本的配置（用于推 snapshot 的形状）。 */
function currentSettings() {
  return normalizeSettings({
    version: SETTINGS_VERSION,
    aggregates: [
      { id: 'fast', apiKey: keyFor('fast'), members: [{ provider: 'trae', model: 'Doubao-Seed-Code' }] },
    ],
  }, keyFor).value
}

// ── snapshot 的形状 ───────────────────────────────────────────────────────────

test('settings.snapshot() 暴露 aggregates，不再有 entries / groups', () => {
  const value = currentSettings()
  // 模拟 SettingsStore.snapshot() 的关键字段（不需要真建一个 store）
  assert.ok(Array.isArray(value.aggregates), 'aggregates must be the list field')
  assert.equal(value.entries, undefined, 'entries is a v1 field and must be gone')
  assert.equal(value.groups, undefined, 'groups is a v2 field and must be gone')
})

test('每个汇聚点都带 apiKey 与 members（前端要显示 BaseUrl/Key/模型名）', () => {
  const [entry] = currentSettings().aggregates
  assert.equal(typeof entry.apiKey, 'string')
  assert.ok(entry.apiKey.length > 0)
  assert.ok(Array.isArray(entry.members))
  // 成员可轮询所需的三个字段
  assert.equal(typeof entry.members[0].provider, 'string')
  assert.equal(typeof entry.members[0].model, 'string')
  assert.equal(typeof entry.members[0].enabled, 'boolean')
})

// ── 前端不得读已消失的字段 ────────────────────────────────────────────────────

test('前端不读 overview.list.entries / .groups（会 undefined.length 崩溃）', () => {
  // 这两个赋值/读取已经不存在；只有注释里说明历史时允许提及
  const code = APP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
  assert.doesNotMatch(code, /overview\.list\.entries/, 'overview.list.entries no longer exists')
  assert.doesNotMatch(code, /overview\.list\.groups/, 'overview.list.groups no longer exists')
  assert.doesNotMatch(code, /data\.entries\.length/, 'data.entries is a v1 field')
})

test('前端读 overview.list 的字段时带兜底', () => {
  // 一个字段改名就让整页报错，代价远大于多写几个 ??
  assert.match(APP, /overview\.list\?\.aggregates\?\.length/,
    'the aggregate count must be read defensively')
  assert.match(APP, /overview\.loggedIn\?\.length/, 'loggedIn must be read defensively')
})

test('前端请求的接口路径都是后端真实注册的', () => {
  // 抽出前端调用过的 /api/admin/... 路径（去掉可能的查询串）
  const called = new Set(
    [...APP.matchAll(/'(\/api\/admin\/[a-z\-/]+)'/g)].map(match => match[1]),
  )
  assert.ok(called.size > 0, 'the frontend must call the admin API')

  // 后端用 routes.set('GET|POST <path>') 注册。这里把注册的路径全部抽出来做成集合，
  // 比逐个拼正则可靠——路径里有 `-`、`/` 等字符，拼正则容易出错。
  const registered = new Set(
    [...ADMIN.matchAll(/routes\.set\('(?:GET|POST) (\/api\/admin\/[^']+)'/g)]
      .map(match => match[1]),
  )
  assert.ok(registered.size > 0, 'no admin routes were found in the backend')

  for (const route of called) {
    // 前端可能带查询串（`/api/admin/channels?provider=`），后端注册的是裸路径
    const base = route.split('?')[0]
    assert.ok(
      registered.has(base),
      `the frontend calls ${base} but the backend registers only: ${[...registered].join(', ')}`,
    )
  }
})

test('后端注册的分组旧路径已全部移除', () => {
  const registered = new Set(
    [...ADMIN.matchAll(/routes\.set\('(?:GET|POST) (\/api\/admin\/[^']+)'/g)]
      .map(match => match[1]),
  )
  // v2 的 /api/admin/list/group* 应当已不存在
  for (const stale of [
    '/api/admin/list/group',
    '/api/admin/list/group/update',
    '/api/admin/list/group/remove',
  ]) {
    assert.equal(registered.has(stale), false, `the old group route ${stale} must be gone`)
  }
  // 新路径存在
  assert.ok(registered.has('/api/admin/list/aggregate'), 'the aggregate create route must exist')
  assert.ok(registered.has('/api/admin/list/aggregate/rotate-key'), 'the key rotation route must exist')
})

test('统一接入信息：后端给顶层 baseUrl/apiKey，前端读它们', () => {
  // 所有汇聚点共用一套 BaseUrl + API Key，前端只渲染一处
  assert.match(ADMIN, /baseUrl: '\/v1'/, 'the backend must expose the shared baseUrl')
  assert.match(ADMIN, /apiKey: settings\.value\.apiKey/, 'the backend must expose the shared key')
  assert.match(APP, /function renderConnectCard\(/, 'the UI must render one shared connect card')
  assert.match(APP, /data\.baseUrl \?\? '\/v1'/, 'the UI reads the shared baseUrl defensively')
  // 逐卡片的接入信息已经移除——同一地址铺满十几张卡只是噪音
  assert.doesNotMatch(APP, /group-connect/, 'per-aggregate connect blocks must be gone')
})

// ── 空配置也不能崩 ────────────────────────────────────────────────────────────

test('空配置下 snapshot 仍是合法形状', () => {
  const value = normalizeSettings({}, keyFor).value
  assert.deepEqual(value.aggregates, [])
  // 前端对空数组的读取（.length）安全
  assert.equal(value.aggregates.length, 0)
  // 空配置也要有一把可用的服务级 key，否则客户端配不出来
  assert.match(value.apiKey, /^sk-llmproxy-/)
})

// ── 鉴权边界 ──────────────────────────────────────────────────────────────────

test('管理接口不鉴权（用户的选择），前端不再持有 admin key', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const code = SERVER.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

  // 管理路由分支上不能有 401 判断
  const adminBranch = code.slice(code.indexOf("url.pathname.startsWith('/api/admin/')") - 400,
    code.indexOf("url.pathname.startsWith('/api/admin/')") + 200)
  assert.doesNotMatch(adminBranch, /401/, 'the admin API must not reject requests')

  // 前端不发送 Authorization
  assert.doesNotMatch(APP, /getKey\(\)/, 'the UI must not read a stored admin key')
  assert.doesNotMatch(APP, /localStorage\.getItem\('llmproxy\.apiKey'\)/, 'the admin key must be gone')
  // 页面不能有那个按钮
  const HTML = fs.readFileSync(path.join(process.cwd(), 'ui', 'index.html'), 'utf8')
  assert.doesNotMatch(HTML, /id="save-key"/, 'the "set API key" button is obsolete')
})

test('推理仍然校验 key：服务级 key 或该汇聚点自己的旧 key', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  // 统一 key 之后判定变成「服务级 key 通过，否则看这把旧 key 对不对」
  assert.match(SERVER, /const isServiceKey = serviceKey !== '' && keyMatches\(presented, serviceKey\)/,
    'the service key must be recognised')
  assert.match(SERVER, /!isServiceKey && !keyMatches\(presented, entry\.apiKey \?\? ''\)/,
    'otherwise the aggregate key must still match (old clients keep working)')
})

// ── /v1/models 的分级鉴权 ────────────────────────────────────────────────────

test('/v1/models 免鉴权：清单分支必须在 key 校验之前', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const body = SERVER.slice(SERVER.indexOf('async function handleAggregateRequest'))
  const modelsIndex = body.indexOf("rest === '/v1/models'")
  const authIndex = body.indexOf("message: 'invalid API key'")
  assert.ok(modelsIndex > 0, 'the models branch must exist')
  assert.ok(authIndex > 0, 'the auth check must exist')
  assert.ok(
    modelsIndex < authIndex,
    'the models branch must come BEFORE the key check — otherwise the list still requires a key',
  )
})

test('/v1/models：服务级 key（或不带 key）看到全部，旧 key 只看到自己那个', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const body = SERVER.slice(SERVER.indexOf('async function handleAggregateRequest'))
  assert.match(body, /const mine = isServiceKey \? null : table\.byApiKey\(presented\)/,
    'the service key must not narrow the list to one aggregate')
  assert.match(body, /mine === null \? table\.enabled\(\) : \[mine\]/,
    'no/unknown/service key → all enabled; legacy aggregate key → just that one')
})

// ── 统一接入点：用 body 的 model 选汇聚点 ────────────────────────────────────

test('兼容路径用请求体的 model 选汇聚点', () => {
  // 统一 BaseUrl 之后，`/v1/chat/completions` 必须认 body.model，
  // 否则配了多个汇聚点时永远只会走第一个
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const body = SERVER.slice(SERVER.indexOf('async function handleAggregateRequest'))
  assert.match(body, /const requested = typeof body\?\.model === 'string'/, 'must read body.model')
  assert.match(body, /entry = table\.byId\(requested\)/, 'must resolve the aggregate from it')
  assert.match(body, /UNKNOWN_MODEL/, 'an unknown model must be a clear 400, not a silent fallback')
})

test('body 只读一次：路由层读到后必须传给 handleCompletions', () => {
  // 请求流不能重读。路由层为了选路已经读过 body，handleCompletions
  // 若再读一次会拿到空对象——表现为「所有请求都说缺少 messages」
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  assert.match(SERVER, /body: preReadBody/, 'handleCompletions must accept a pre-read body')
  assert.match(SERVER, /const body = preReadBody !== undefined && preReadBody !== null/,
    'and prefer it over re-reading the stream')
})

test('推理仍然必须带 key（清单放开不等于推理放开）', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const body = SERVER.slice(SERVER.indexOf('async function handleAggregateRequest'))
  const authIndex = body.indexOf('invalid API key for aggregate')
  const completionIndex = body.indexOf("rest === '/v1/chat/completions'")
  assert.ok(
    authIndex < completionIndex,
    'the completions branch must come AFTER the key check',
  )
})

test('admin key 的实现文件已删除，且无人引用', () => {
  assert.equal(fs.existsSync(path.join(process.cwd(), 'lib', 'api-key.js')), false,
    'lib/api-key.js managed the removed global key')
  for (const dir of ['lib', 'bin', 'ui', 'scripts']) {
    const base = path.join(process.cwd(), dir)
    if (!fs.existsSync(base)) continue
    for (const name of fs.readdirSync(base)) {
      if (!/\.(js|mjs)$/.test(name)) continue
      const text = fs.readFileSync(path.join(base, name), 'utf8')
      assert.doesNotMatch(text, /from '.*api-key\.js'/, `${dir}/${name} still imports the removed module`)
    }
  }
})

// ── 界面自动刷新（用户报过两次「状态不更新」）────────────────────────────────

test('成员健康状态定时轮询，而不是只渲染一次快照', () => {
  // 用户报的缺陷：页面打开后「已挡住 N 分 / 当前使用」一直不变，
  // 因为当初只在 renderAggregates 时读了一次 health。
  assert.match(APP, /function syncHealth\(/, 'a health sync function is required')
  assert.match(APP, /HEALTH_POLL_MS/, 'the poll interval must be a named constant')
  assert.match(APP, /setInterval\(/, 'the page must poll')
  assert.match(APP, /visibilityState === 'visible'/, 'skip polling while the tab is hidden')
  assert.match(APP, /visibilitychange/, 'sync immediately when the tab becomes visible again')
})

test('syncHealth 就地 patch 徽章，不重建列表', () => {
  const start = APP.indexOf('async function syncHealth(')
  assert.ok(start > 0, 'syncHealth must exist')
  const end = APP.indexOf('function describeStickyHint', start)
  const body = APP.slice(start, end)

  // 关键：不能调用 renderAggregates / innerHTML 清空，否则会打断用户的输入与滚动
  assert.doesNotMatch(body, /renderAggregates\(/, 'must not rebuild the whole list')
  assert.doesNotMatch(body, /innerHTML\s*=\s*''/, 'must not wipe the container')
  assert.match(body, /applyHealthBadge\(/, 'must patch the existing badge')
  assert.match(body, /dataset\.memberKey/, 'must match rows by member key')
})

test('健康徽章的文案只有一处实现（渲染与刷新共用）', () => {
  // 两处各写一遍的话，刷新后会出现两种措辞（"已挡住 60 分" / "已挡住 59 分"）
  assert.match(APP, /function applyHealthBadge\(/, 'the badge text must be centralised')
  const uses = (APP.match(/applyHealthBadge\(/g) ?? []).length
  assert.ok(uses >= 3, `expected definition + render + sync, found ${uses} references`)
})

test('成员行带上定位属性，否则定时刷新找不到对应行', () => {
  assert.match(APP, /row\.dataset\.memberKey = /, 'rows need data-member-key')
  assert.match(APP, /row\.dataset\.aggregateId = /, 'rows need data-aggregate-id')
})

// ── 模型开关后，加入模型的下拉框要跟着变 ────────────────────────────────────

test('渠道模型开关后刷新所有模型下拉框', () => {
  // 用户报的缺陷：右侧关掉一些模型后，左侧「选择要加入的模型…（76 个可用）」
  // 还是旧数字——它列的是可用模型，关掉的就不该再出现。
  assert.match(APP, /async function refreshModelOptions\(/, 'a shared refresh must exist')
  assert.match(APP, /void refreshModelOptions\(\)/, 'the model toggle must trigger it')
  // 批量开关也要走同一条路径
  const paintAll = APP.slice(APP.indexOf('const paintAll = '), APP.indexOf('const paintAll = ') + 400)
  assert.match(paintAll, /void refreshModelOptions\(\)/, 'bulk toggle must refresh too')
})

test('refreshModelOptions 保住用户已选中的值', () => {
  const start = APP.indexOf('async function refreshModelOptions(')
  const end = APP.indexOf('/**', start)
  const body = APP.slice(start, end > start ? end : start + 1200)
  assert.match(body, /const previous = select\.value/, 'must remember the selection')
  assert.match(body, /select\.value = previous/, 'must restore it when still available')
  assert.match(body, /\.member-select/, 'must cover per-aggregate selects')
})

test('刷新下拉框会覆盖「新建」与每个展开区的下拉框', () => {
  const start = APP.indexOf('async function refreshModelOptions(')
  const body = APP.slice(start, start + 900)
  assert.match(body, /getElementById\('new-model'\)/, 'the create form select')
})

// ── 账号增删后，加入模型的下拉框要跟着变 ────────────────────────────────────

test('refreshAfterAccountChange 同时刷新渠道卡片与模型下拉框', () => {
  // `/api/admin/models` 只列有账号的渠道的模型。删掉最后一个账号，那些模型
  // 就从可选集合里消失；登录新渠道，它们才出现。只刷右侧卡片是不够的。
  const start = APP.indexOf('async function refreshAfterAccountChange(')
  assert.ok(start > 0, 'the helper must exist')
  const body = APP.slice(start, start + 500)
  assert.match(body, /await refreshChannel\(provider\)/, 'must refresh the channel card')
  assert.match(body, /await refreshModelOptions\(\)/, 'must refresh the model dropdowns')
})

test('登录成功、启用/停用账号、移除账号都走这个刷新', () => {
  // 这三件事会改变「哪些模型可选」
  const calls = (APP.match(/refreshAfterAccountChange\(/g) ?? []).length
  assert.ok(calls >= 4, `expected definition + 3 call sites, found ${calls}`)

  // 登录成功分支必须用它（不是裸的 refreshChannel）
  const login = APP.slice(APP.indexOf('async function pollOnce('))
  assert.match(login.slice(0, 1400), /await refreshAfterAccountChange\(provider\)/,
    'a successful login must refresh the model dropdown')
})

test('不改变可用集合的账号操作仍用轻量刷新', () => {
  // 续期、测试、刷新余额都不改「有哪些模型」，不该顺带重建全渠道目录
  const refreshIdx = APP.indexOf("'/api/admin/accounts/refresh'")
  assert.ok(refreshIdx > 0, 'the refresh-account call must exist')
  const after = APP.slice(refreshIdx, refreshIdx + 400)
  assert.match(after, /await refreshChannel\(channel\.provider\)/,
    'account refresh should only repaint its own card')
  assert.doesNotMatch(after, /refreshAfterAccountChange\(/,
    'account refresh must not rebuild the model catalog')
})

// ── 每日签到（自动 + 一键全部）────────────────────────────────────────────────

test('签到接口都已注册，前端调用对得上', () => {
  const SERVER = ADMIN
  for (const route of [
    'GET /api/admin/checkin',
    'POST /api/admin/checkin',
    'POST /api/admin/checkin/run',
    'POST /api/admin/credits/claim',
  ]) {
    assert.match(SERVER, new RegExp(`routes\\.set\\('${route}'`), `${route} must be registered`)
  }
  // 前端确实调了它们
  assert.match(APP, /'\/api\/admin\/checkin'/, 'the UI must read the checkin state')
  assert.match(APP, /'\/api\/admin\/checkin\/run'/, 'the UI must trigger a run')
})

test('「一键签到全部」在没有 provider 时走全量', () => {
  // 同一个接口两种语义：带 provider 领一个，不带就领全部。
  // 写错的话渠道卡的「一键领取」会把所有渠道都领一遍。
  const body = ADMIN.slice(ADMIN.indexOf("routes.set('POST /api/admin/credits/claim'"))
  const branch = body.slice(0, 900)
  assert.match(branch, /typeof body\?\.provider === 'string'/, 'must branch on provider presence')
  assert.match(branch, /runCheckinNow\(\)/, 'no provider → run everything')
})

test('签到默认开启，且可以关掉', () => {
  const defaults = normalizeSettings({}, () => 'k')
  assert.equal(defaults.value.checkin?.enabled, true, 'auto check-in should default on')
  const off = normalizeSettings({ checkin: { enabled: false } }, () => 'k')
  assert.equal(off.value.checkin.enabled, false, 'an explicit off must be honoured')
})

test('签到状态单独存 checkin.json，不混进 settings.json', async () => {
  const CONFIG = fs.readFileSync(path.join(process.cwd(), 'lib', 'config.js'), 'utf8')
  assert.match(CONFIG, /checkin: path\.join\(dataDir, 'checkin\.json'\)/,
    'check-in state needs its own file')
})

test('能力表声明了 claim，且与「能查积分」分开', () => {
  const RPC = fs.readFileSync(path.join(process.cwd(), 'lib', 'channel-rpc.js'), 'utf8')
  assert.match(RPC, /export function supportsClaim\(provider\)/, 'supportsClaim must exist')
  assert.match(RPC, /export function claimableProviders\(\)/, 'claimableProviders must exist')
  // 有渠道能查积分但不能签到，这两件事必须能区分
  assert.match(RPC, /workbuddy: \{ status: true, balances: true \}/,
    'workbuddy can read credits but has no claim')
})

test('自动签到会跳过未登录的渠道（否则白等超时）', () => {
  const body = ADMIN.slice(ADMIN.indexOf('const runCheckinNow = async'))
  const snippet = body.slice(0, 700)
  assert.match(snippet, /snapshot\.loggedIn/, 'must read the logged-in set')
  assert.match(snippet, /claimableProviders\(\)\.filter/, 'must filter to logged-in claimable providers')
})

// ── 前后端版本握手（「页面是新的、进程是旧的」）────────────────────────────────

test('服务端与页面的 API 版本号必须一致', () => {
  const serverVersion = /export const ADMIN_API_VERSION = (\d+)/.exec(ADMIN)
  const pageVersion = /const EXPECTED_API_VERSION = (\d+)/.exec(APP)
  assert.ok(serverVersion !== null, 'the server must declare its API version')
  assert.ok(pageVersion !== null, 'the page must declare the version it expects')
  assert.equal(
    serverVersion[1],
    pageVersion[1],
    'bumping one without the other makes the page warn about a stale server forever (or never)',
  )
})

test('overview 带上 apiVersion，页面才有办法发现服务端是旧的', () => {
  const body = ADMIN.slice(ADMIN.indexOf("routes.set('GET /api/admin/overview'"))
  assert.match(body.slice(0, 1200), /apiVersion: ADMIN_API_VERSION/, 'the overview must expose it')
})

test('页面在版本缺失或过旧时提示重启', () => {
  const body = APP.slice(APP.indexOf('function renderEnvBar'))
  const head = body.slice(0, 2200)
  assert.match(head, /overview\.apiVersion/, 'must read the version')
  assert.match(head, /服务端代码是旧版本/, 'must say so in plain words')
})

test('「no admin route」被翻译成「重启服务」', () => {
  // 原始错误看不出是没重启，用户只会以为功能坏了
  assert.match(APP, /function explainApiError\(/, 'a translator must exist')
  const body = APP.slice(APP.indexOf('function explainApiError'))
  assert.match(body.slice(0, 700), /no admin route for/, 'must detect that specific error')
  assert.match(body.slice(0, 700), /重启服务/, 'and tell the user what to do')
})

// ── 名称 / id 的界面呈现 ─────────────────────────────────────────────────────

test('卡片主行显示名称，副行显示 id', () => {
  // 名称大、id 小且可点击复制——用户扫列表看名称，要复制时点 id
  assert.match(APP, /className = 'group-ident'/, 'a two-line identity block is required')
  assert.match(APP, /className = 'group-name'/, 'the display name must have its own node')
  assert.match(APP, /name\.textContent = group\.name \?\? group\.id/, 'falls back to id when absent')
  assert.match(APP, /className = 'group-id'/, 'the model id must be shown separately')
  assert.match(APP, /copy|clipboard/i, 'the id must be copyable')
})

test('新建表单有名称字段，且可留空', () => {
  const HTML = fs.readFileSync(path.join(process.cwd(), 'ui', 'index.html'), 'utf8')
  assert.match(HTML, /id="new-name"/, 'the create form needs a name input')
  assert.match(HTML, /留空则与 ID 相同/, 'it must say leaving it blank is fine')
  // 原来的长提示（讲 /agg/<id>/ 路径段）已经不需要了
  assert.doesNotMatch(HTML, /也是 <code>\/agg\//, 'the old path-segment hint must be gone')
})

test('创建时把 name 传给后端', () => {
  const body = APP.slice(APP.indexOf('async function addEntry'))
  const snippet = body.slice(0, 1200)
  assert.match(snippet, /getElementById\('new-name'\)/, 'must read the name input')
  assert.match(snippet, /\.\.\.\(name === '' \? \{\} : \{ name \}\)/, 'must send it only when filled')
})


// ── id 不可编辑（刻意的取舍）──────────────────────────────────────────────────

test('管理接口不接受 newId：改 id 只能删了重建', () => {
  // 让「换 id」变成一个显式、有代价的动作。它是客户端填的 model 名，
  // 改它等于换身份，已配置的客户端会全部失效——不该顺手一点就发生。
  assert.doesNotMatch(ADMIN, /body\.newId/, 'the update route must not accept newId')
  assert.doesNotMatch(ADMIN, /renameAggregate/, 'no rename path should remain')
  assert.doesNotMatch(APP, /newId: nextId/, 'the UI must not send newId')
  assert.doesNotMatch(APP, /function renderIdentityRow\(/, 'the edit row must be gone')
})

test('id 只在**创建时**校验', () => {
  // 建完才发现不合法只能删了重建，所以创建入口必须拦住
  const create = ADMIN.slice(ADMIN.indexOf("routes.set('POST /api/admin/list/aggregate'"))
  assert.match(create.slice(0, 900), /isValidAggregateId\(id\)/, 'creation must validate the id')
})

test('名称仍可通过 update 修改（只是 id 不行）', () => {
  const update = ADMIN.slice(ADMIN.indexOf("routes.set('POST /api/admin/list/aggregate/update'"))
  assert.match(update.slice(0, 800), /patch\.name = body\.name\.trim\(\)/, 'name stays editable')
  assert.match(update.slice(0, 800), /updateAggregate\(id, patch\)/, 'delegates to updateAggregate')
})

// ── 「重置 Key」在 API Key 那一行的行尾 ──────────────────────────────────────

test('重置 Key 跟着 API Key 一行，而不是独立成行', () => {
  // 它只作用于 key，放在行尾语义最清楚；独立成一行时要先想「这按钮改什么」
  const HTML = fs.readFileSync(path.join(process.cwd(), 'ui', 'index.html'), 'utf8')
  assert.doesNotMatch(HTML, /id="rotate-service-key"/,
    'the button must not be a static element in the HTML shell')

  const body = APP.slice(APP.indexOf('function renderConnectCard'))
  const snippet = body.slice(0, 1600)
  assert.match(snippet, /rotate\.id = 'rotate-service-key'/, 'the button is built in JS')
  assert.match(snippet, /connectField\('API Key'[^)]*rotate\)/,
    'and passed as the extra trailing button of the API Key row')
})

test('connectField 的 extra 参数占第 4 列，无操作时也留占位', () => {
  assert.match(APP, /function connectField\(label, value, title, secret = false, extra = null\)/,
    'connectField needs an extra-button parameter')

  const start = APP.indexOf('function connectField')
  const body = APP.slice(start, start + 2800)

  // 有 extra 就渲染它；没有就塞一个空占位——否则第 4 列塌掉，值框变宽
  assert.match(body, /row\.append\(extra\)/, 'the extra button must occupy the 4th column')
  assert.match(body, /className = 'connect-row-slot'/, 'a placeholder is required when there is no extra')
})

test('两行的值框右边缘对齐（Grid 固定列宽）', () => {
  // API Key 那行比 BaseUrl 多一个「重置 Key」。flex 下值框会被挤窄，
  // 两行的右边缘就对不齐——所以用 Grid 把后两列定成固定宽度。
  const CSS = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.css'), 'utf8')
  const start = CSS.indexOf('.connect-row {')
  const rule = CSS.slice(start, start + 400)

  assert.match(rule, /display:\s*grid/, 'the row must be a grid, not flex')
  // 标签 / 值（吃掉剩余） / 复制 / 行尾操作
  assert.match(rule, /grid-template-columns:\s*64px\s+minmax\(0,\s*1fr\)\s+66px\s+84px/,
    'four fixed tracks keep both value boxes the same width')
  assert.doesNotMatch(rule, /display:\s*flex/, 'flex would let the extra button squeeze the value')
})

test('值框宽度由 Grid 决定，不再用 flex 参与分配', () => {
  const CSS = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.css'), 'utf8')
  const start = CSS.indexOf('.connect-value {')
  const rule = CSS.slice(start, start + 300)
  assert.doesNotMatch(rule, /flex:/, 'flex shorthand is meaningless inside a grid track')
})

test('重置 Key 复用独立函数，不依赖一次性绑定', () => {
  // 接入卡每次 loadList 都会重建，靠 boot() 里的 addEventListener 只能绑到第一次的按钮
  assert.match(APP, /async function rotateServiceKey\(/, 'the action must be a named function')
  assert.doesNotMatch(APP, /function bindConnect\(/, 'the old one-shot binder must be gone')
  const snippet = APP.slice(APP.indexOf('rotate.addEventListener'))
  assert.match(snippet.slice(0, 200), /rotateServiceKey\(\)/, 'the button calls it directly')
})

// ── 后台服务脚本：编码与关键约束 ─────────────────────────────────────────────

const SERVICE_DIR = path.join(process.cwd(), 'scripts', 'service')

test('服务脚本齐全', () => {
  for (const name of ['tray.ps1', 'manage.ps1', 'llmproxy-service.cmd', 'README.md']) {
    assert.ok(fs.existsSync(path.join(SERVICE_DIR, name)), `${name} must exist`)
  }
})

test('.ps1 必须带 UTF-8 BOM', () => {
  // Windows PowerShell 5.1 读取无 BOM 的 .ps1 时按 ANSI 解释，
  // 中文注释会变乱码并引发语法错误（实测踩过）。
  for (const name of ['tray.ps1', 'manage.ps1']) {
    const bytes = fs.readFileSync(path.join(SERVICE_DIR, name))
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    assert.ok(hasBom, `${name} must start with a UTF-8 BOM`)
  }
})

test('.cmd 必须是 CRLF + 纯 ASCII', () => {
  // cmd.exe 用裸 LF 解析批处理时 goto/标签/findstr 都会出错；
  // 非 ASCII 注释会被按 OEM 代码页拆错字节。
  const bytes = fs.readFileSync(path.join(SERVICE_DIR, 'llmproxy-service.cmd'))
  const text = bytes.toString('latin1')
  assert.ok(text.includes('\r\n'), 'the runner must use CRLF')

  // 注意：不能写 /[\r\n]\n/ —— 那会匹配 \r\n 本身，永远为真
  const bareLf = (text.match(/(^|[^\r])\n/g) ?? []).length
  assert.equal(bareLf, 0, 'there must be no bare LF')

  const nonAscii = bytes.filter(byte => byte > 127).length
  assert.equal(nonAscii, 0, 'the runner must stay ASCII-only')
})

test('运行器把输出重定向到日志并禁止端口顺延', () => {
  const runner = fs.readFileSync(path.join(SERVICE_DIR, 'llmproxy-service.cmd'), 'utf8')
  assert.match(runner, />>"%LOG_FILE%"/, 'output must be appended to the log file')
  assert.match(runner, /2>&1/, 'stderr must be captured too')
  // 端口固定：换端口会让客户端配的地址失效，还会得到两个实例
  assert.doesNotMatch(runner, /goto pick_port/, 'no port fallback in the service runner')
  assert.match(runner, /already listening, skip start/, 'must refuse to start twice')
  assert.match(runner, /chcp 65001/, 'UTF-8 code page keeps the log readable')
})

test('自启落在启动文件夹的快捷方式上，不用计划任务或 VBS', () => {
  // 计划任务依赖 CIM/RPC（受限环境会拒绝访问）；
  // VBScript 已被微软标记废弃，WSH 常被策略禁用。
  const manage = fs.readFileSync(path.join(SERVICE_DIR, 'manage.ps1'), 'utf8')
  const tray = fs.readFileSync(path.join(SERVICE_DIR, 'tray.ps1'), 'utf8')

  for (const [name, text] of [['manage.ps1', manage], ['tray.ps1', tray]]) {
    assert.match(text, /GetFolderPath\('Startup'\)/, `${name} must target the Startup folder`)
    assert.match(text, /CreateShortcut/, `${name} must create a .lnk`)
    // 只允许出现在注释里（记录「为什么不用」）
    const withoutComments = text.replace(/^\s*#.*$/gm, '')
    assert.doesNotMatch(withoutComments, /Register-ScheduledTask/, `${name} must not register a task`)
    assert.doesNotMatch(withoutComments, /wscript\.exe/i, `${name} must not use WSH`)
  }
})

test('托盘把端口传给子进程，避免图标与服务端口不一致', () => {
  const tray = fs.readFileSync(path.join(SERVICE_DIR, 'tray.ps1'), 'utf8')
  // 不传的话托盘监视 A、服务跑在 B，表现为「图标一直红，但网页能打开」
  assert.match(tray, /\$env:LLMPROXY_PORT = "\$Port"/, 'the port must be exported to the child')
  assert.match(tray, /ShowBalloonTip/, 'state changes should notify the user')
})

test('提供带 -ExecutionPolicy Bypass 的 .cmd 入口', () => {
  // 直接 powershell -File manage.ps1 会被执行策略拦住（实测：
  // 「未对文件进行数字签名」），即使 Get-ExecutionPolicy 显示 RemoteSigned
  // ——AppLocker / WDAC 可能更严格。Bypass 只影响那一次调用。
  const entry = fs.readFileSync(path.join(SERVICE_DIR, 'llmproxy.cmd'), 'utf8')
  assert.match(entry, /-ExecutionPolicy Bypass/, 'the entry point must bypass the policy')
  assert.match(entry, /-File "%HERE%manage\.ps1"/, 'it must invoke manage.ps1')
  assert.match(entry, /if "%~1"=="" \(/, 'no argument should fall back to status')
  // 不能去改系统设置
  assert.doesNotMatch(entry, /Set-ExecutionPolicy/, 'must not change the system policy')
})

test('自启快捷方式也带 Bypass，否则登录时会被拦', () => {
  const manage = fs.readFileSync(path.join(SERVICE_DIR, 'manage.ps1'), 'utf8')
  const tray = fs.readFileSync(path.join(SERVICE_DIR, 'tray.ps1'), 'utf8')
  for (const [name, text] of [['manage.ps1', manage], ['tray.ps1', tray]]) {
    const start = text.indexOf('$shortcut.Arguments')
    assert.ok(start > 0, `${name} must set shortcut arguments`)
    const snippet = text.slice(start, start + 260)
    assert.match(snippet, /-ExecutionPolicy Bypass/, `${name} shortcut must carry the bypass flag`)
    assert.match(snippet, /-NoProfile/, `${name} shortcut must skip the profile`)
  }
})

test('双击即可安装的入口存在', () => {
  const install = fs.readFileSync(path.join(SERVICE_DIR, 'install-autostart.cmd'), 'utf8')
  assert.match(install, /-ExecutionPolicy Bypass/, 'must bypass the policy')
  assert.match(install, /manage\.ps1" install/, 'must run the install action')
  assert.match(install, /pause/, 'double-click users need to see the result')
})

test('数据目录默认与直接运行 node 一致，不硬编码仓库路径', () => {
  // 曾经硬编码成 D:\...\.data，而用户一直直接跑 node（默认 ~/.llmproxy），
  // 结果页面显示的是另一套配置——症状酷似「我的配置全丢了」。
  const runner = fs.readFileSync(path.join(SERVICE_DIR, 'llmproxy-service.cmd'), 'utf8')
  assert.match(runner, /set "LLMPROXY_DATA=%USERPROFILE%\\\.llmproxy"/,
    'the runner must default to %USERPROFILE%\.llmproxy')
  assert.doesNotMatch(runner, /set "LLMPROXY_DATA=[A-Za-z]:\\/,
    'the runner must not hardcode a drive-letter path as the default')

  for (const name of ['tray.ps1', 'manage.ps1']) {
    const text = fs.readFileSync(path.join(SERVICE_DIR, name), 'utf8')
    assert.match(text, /Join-Path \$env:USERPROFILE '\.llmproxy'/, `${name} must default to ~/.llmproxy`)
    assert.doesNotMatch(text, /\$DataDir = 'D:\\/, `${name} must not hardcode the repo path`)
  }
})

test('status 能发现「服务用的不是我配的目录」', () => {
  const manage = fs.readFileSync(path.join(SERVICE_DIR, 'manage.ps1'), 'utf8')
  assert.match(manage, /function Get-RunningDataDir/, 'status must read the data dir from the log')
  assert.match(manage, /MISMATCH/, 'status must warn loudly on mismatch')
  // 主日志可能被上一个实例锁着，备用日志也要看
  assert.match(manage, /serve-alt\.log/, 'the fallback log must be considered too')
})

test('日志写进数据目录，不另建仓库级 logs\\', () => {
  // 和命令行运行一致：凭据、settings、日志都在数据目录一处。
  // 分家会让你读错日志（页面显示 A 档，日志却来自 B 档）。
  const runner = fs.readFileSync(path.join(SERVICE_DIR, 'llmproxy-service.cmd'), 'utf8')
  assert.match(runner, /set "LOG_DIR=%LLMPROXY_DATA%"/, 'the log dir must be the data dir')
  assert.match(runner, /set "LOG_FILE=%LOG_DIR%\\serve\.log"/, 'the log file must be serve.log')

  for (const name of ['tray.ps1', 'manage.ps1']) {
    const text = fs.readFileSync(path.join(SERVICE_DIR, name), 'utf8')
    assert.match(text, /\$LogDir = \$DataDir/, `${name} must put the log in the data dir`)
    assert.match(text, /'serve\.log'/, `${name} must use serve.log`)
    // 不允许再有指向仓库 logs 目录的活代码
    const withoutComments = text.replace(/^\s*#.*$/gm, '')
    assert.doesNotMatch(withoutComments, /Join-Path \$RepoRoot 'logs'/, `${name} must not use a repo logs dir`)
  }
})

test('日志被占用时回落到备用文件，而不是静默退出', () => {
  // cmd 的 >> 会锁文件；上一个实例还在跑时，新实例的每次重定向都会失败，
  // 连「端口已占用」都写不出去 → 静默退出、无任何痕迹。
  const runner = fs.readFileSync(path.join(SERVICE_DIR, 'llmproxy-service.cmd'), 'utf8')
  assert.match(runner, /goto log_ok/, 'it must probe writability first')
  assert.match(runner, /serve-alt\.log/, 'it must fall back to an alternate name in the same dir')
  assert.match(runner, /%TEMP%\\serve\.log/, 'and finally to TEMP')
})

test('汇聚点的 id 不会被名称挤掉（宽度按最宽子元素取）', () => {
  // 实测 bug：列宽被「名称」那一行决定（13px 的 fast ≈ 28px），
  // 而 id 是 10.5px 等宽 + 6px 内边距，需要更多 → 被裁成 "fa…"。
  // cheap 恰好够宽所以看起来正常，这种「部分正常」最容易漏掉。
  const CSS = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.css'), 'utf8')
  const start = CSS.indexOf('.group-ident {')
  assert.ok(start > 0, '.group-ident must exist')
  const rule = CSS.slice(start, start + 700)

  assert.match(rule, /width:\s*max-content/, 'the column must size to its widest child')
  assert.match(rule, /max-width:\s*260px/, 'a ceiling keeps very long names from stretching the row')
  // 负外边距会让 hover 底色越出列宽，和 max-content 一起算不准
  assert.doesNotMatch(rule, /margin-left:\s*-3px/, 'no negative margin on the id')

  const idStart = CSS.indexOf('.group-id {')
  const idRule = CSS.slice(idStart, idStart + 400)
  assert.doesNotMatch(idRule, /margin-left:\s*-3px/, 'the id must not use a negative margin')
})

// ── Responses API 的路由 ─────────────────────────────────────────────────────

test('/v1/responses 已接上路由与处理函数', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  // 两个分支都要认：统一入口（用 body.model 选路）与显式路径（/agg/<id>/v1）
  const hits = SERVER.match(/rest === '\/v1\/responses'/g) ?? []
  assert.ok(hits.length >= 2, '两条路由分支都必须接受 /v1/responses')
  assert.match(SERVER, /function handleResponses\(/, 'must have a dedicated handler')
  assert.match(SERVER, /rest === '\/v1\/responses' \? handleResponses : handleCompletions/,
    'must dispatch to handleResponses for that path')
})

test('/responses（不带 /v1）也归一化到统一入口', () => {
  // 客户端对 base_url 的约定不一：有的填 host/v1，有的填 host 并自带 /v1。
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  assert.match(SERVER, /pathname === '\/responses'/, 'the no-/v1 alias must be accepted')
})

test('Responses 的请求体只读一次：路由层读到后传给 handleResponses', () => {
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const start = SERVER.indexOf('async function handleResponses(')
  assert.ok(start > 0)
  const body = SERVER.slice(start, start + 900)
  assert.match(body, /preReadBody !== undefined && preReadBody !== null/,
    'handleResponses must accept a pre-read body')
})

// ── 上下文超限：请求的问题，不是成员的问题 ──────────────────────────────────

test('classifyError：prompt 过长归为 context_length', () => {
  // 实测原话（buddy）：
  //   内容过长，请精简或新建任务 prompt is too long: 1048843 tokens > 1048576 maximum
  assert.equal(
    classifyError(new Error('buddy: 内容过长，请精简或新建任务 prompt is too long: 1048843 tokens > 1048576 maximum')),
    'context_length',
  )
  assert.equal(classifyError(new Error('prompt is too long: 200000 tokens > 131072 maximum')), 'context_length')
  assert.equal(classifyError(new Error('This model\'s maximum context length is 128000 tokens')), 'context_length')
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'CONTEXT_LENGTH' })), 'context_length')
})

test('context_length 不应被误判成别的类别', () => {
  // 这条错误里同时含「额度」相关词也没有；但要确保不会被 quota/rate_limit 抢走
  const kind = classifyError(new Error('prompt is too long: 1048843 tokens > 1048576 maximum'))
  assert.notEqual(kind, 'quota')
  assert.notEqual(kind, 'rate_limit')
  assert.notEqual(kind, 'unknown')
})

test('context_length 不在可阻断集合里：不该把成员搁置', () => {
  // 它不是成员的问题，阻断它会让一个好好的成员被停到明天
  const POLLER = fs.readFileSync(path.join(process.cwd(), 'lib', 'poller.js'), 'utf8')
  const blockLine = /const BLOCKABLE_KINDS = new Set\(\[([^\]]+)\]\)/.exec(POLLER)
  assert.notEqual(blockLine, null)
  assert.ok(!blockLine[1].includes('context_length'), 'context_length 不能出现在 BLOCKABLE_KINDS 里')
})

test('context_length 是致命类：不再去试其它成员', () => {
  // 换个成员只会得到同样的拒绝，还白烧其它渠道的额度（实测打掉过 trae 一个窗口）
  const POLLER = fs.readFileSync(path.join(process.cwd(), 'lib', 'poller.js'), 'utf8')
  const fatal = /const FATAL_KINDS = new Set\(\[([^\]]+)\]\)/.exec(POLLER)
  assert.notEqual(fatal, null, '必须有 FATAL_KINDS 集合')
  assert.ok(fatal[1].includes('context_length'), 'FATAL_KINDS 必须包含 context_length')
  assert.match(POLLER, /FATAL_KINDS\.has\(kind\)/, '轮询循环里必须检查 FATAL_KINDS')
  assert.match(POLLER, /code: 'CONTEXT_TOO_LONG'/, '上报时必须给出可识别的 code')
})

test('HTTP 层把 CONTEXT_TOO_LONG 翻成 400 而不是 502', () => {
  // 502 的意思是「上游坏了」，会让用户去查代理；400 才指向「你的请求太大」
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  assert.match(SERVER, /function failureResponse\(/, '必须有统一的失败翻译函数')

  // 整个函数体（到下一个顶层 function 之前），别用固定长度切片——
  // 之前用 900 字符，加了 ALL_BLOCKED 分支后就把这段挤出窗口了。
  const start = SERVER.indexOf('function failureResponse(')
  const rest = SERVER.slice(start)
  const end = rest.indexOf('\nfunction ', 1)
  const body = end > 0 ? rest.slice(0, end) : rest

  assert.match(body, /CONTEXT_TOO_LONG/, 'must special-case the context error')
  assert.match(body, /status: 400/, 'must answer 400')
  assert.match(body, /invalid_request_error/, 'and label it as a request error')
})

test('HTTP 层把 ALL_BLOCKED 翻成 429 + Retry-After', () => {
  // 502 会让 Agent 觉得这个模型废了；429 + Retry-After 是标准做法，
  // Agent 会读它自己安排重试，而不是由代理占着连接干等。
  const SERVER = fs.readFileSync(path.join(process.cwd(), 'lib', 'server.js'), 'utf8')
  const start = SERVER.indexOf('function failureResponse(')
  const rest = SERVER.slice(start)
  const end = rest.indexOf('\nfunction ', 1)
  const body = end > 0 ? rest.slice(0, end) : rest

  assert.match(body, /code === 'ALL_BLOCKED'/, '必须单独处理 ALL_BLOCKED')
  assert.match(body, /status: 429/, '必须回 429')
  assert.match(body, /retry-after/, '必须给 Retry-After 响应头')
  assert.match(body, /retry_after_ms/, '错误体里也带上毫秒数，便于程序读取')
  assert.match(body, /rate_limit_error/, 'type 用 rate_limit_error')
})

test('ALL_BLOCKED 带上最近的恢复时刻，供 Retry-After 使用', () => {
  const POLLER = fs.readFileSync(path.join(process.cwd(), 'lib', 'poller.js'), 'utf8')
  assert.match(POLLER, /retryAfterMs = Math\.max\(0, soonestMs - Date\.now\(\)\)/,
    '必须从最近的恢复时刻算出等待毫秒数')
  assert.match(POLLER, /\.\.\.retryAfterMs === undefined \? \{\} : \{ retryAfterMs \}/,
    '并把它挂到 failure 上交给上层的 HTTP 层')
})

test('classifyError：中文的「余额不足 / 充值」也归为 quota', () => {
  // 实测原话（raccoon）：积分余额不足，请充值后重试
  // 之前漏了这条，被归成 unknown —— 于是成员不被隔离，每次请求都先撞一遍。
  const cases = [
    'raccoon: 积分余额不足，请充值后重试',
    '积分不足',
    '余额不足',
    '余额不够，请充值',
    '额度已用尽',
    'insufficient balance',
    'insufficient credits',
    'out of credits',
    'quota exceeded',
  ]
  for (const message of cases) {
    assert.equal(classifyError(new Error(message)), 'quota', `${message} 应归为 quota`)
  }
})

test('classifyError：402 也归为 quota', () => {
  assert.equal(classifyError(Object.assign(new Error('payment required'), { status: 402 })), 'quota')
})

test('classifyError：quota 与 context_length 不会互相抢占', () => {
  // 「tokens」这个词不该被当成额度；「余额不足」也不该被当成上下文超限
  assert.equal(classifyError(new Error('prompt is too long: 200000 tokens > 131072 maximum')), 'context_length')
  assert.equal(classifyError(new Error('余额不足')), 'quota')
})

// ── 渠道包补丁：TRAE 账号级轮换 ──────────────────────────────────────────────

test('pack 补丁：TRAE 换号次数上限已提高', () => {
  // 上游默认 3，5 个账号时后两个永远没机会。配合 tried 集合，实际次数受账号数限制。
  const PACK = fs.readFileSync(path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js'), 'utf8')
  const match = /var TRAE_MAX_ROTATE = (\d+);/.exec(PACK)
  assert.notEqual(match, null, 'TRAE_MAX_ROTATE 必须存在')
  assert.ok(Number(match[1]) >= 16, `实际上限 ${match[1]}，应 ≥16 才够遍历账号池`)
})

test('pack 补丁：账号池在全部限流时给出兜底账号', () => {
  // 上游行为：全被限流 → return null → 适配器抛「所有账号均不可用」。
  // 补丁后：返回「恢复最早」的那个再试一次，因为 1 小时窗口只是本地估算。
  const PACK = fs.readFileSync(path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js'), 'utf8')
  assert.match(PACK, /getLeastRateLimitedAccount\(provider, modelId, excludeAccountIds\)/,
    '必须注入兜底方法')
  assert.match(PACK, /if \(candidates\.length === 0\) return this\.getLeastRateLimitedAccount/,
    '账号池的「无可用账号」分支必须走兜底')
})

test('pack 补丁：两处换号点也回退', () => {
  const PACK = fs.readFileSync(path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js'), 'utf8')
  const calls = PACK.match(/this\.options\.accountPool\.getLeastRateLimitedAccount\(/g) ?? []
  assert.ok(calls.length >= 2, `换号点回退应有 2 处，实际 ${calls.length}`)
})

test('pack 补丁脚本存在且幂等（可重跑）', () => {
  const file = path.join(process.cwd(), 'scripts', 'patch-vendor-trae-accounts.mjs')
  assert.ok(fs.existsSync(file), '补丁脚本必须入库')
  const source = fs.readFileSync(file, 'utf8')
  assert.match(source, /已打过，跳过/, '必须能识别「已打过」')
  assert.match(source, /找不到锚点/, '锚点缺失时必须报错，不能静默跳过')
})

test('错误信息要提到「已停用」的成员', () => {
  // 实测踩过：buddy / loomy 明明可用，却被停用了；而「全部被挡」的错误只列出
  // 启用的那两三个，用户完全看不出还有能用的成员被自己关掉了。
  const POLLER = fs.readFileSync(path.join(process.cwd(), 'lib', 'poller.js'), 'utf8')
  assert.match(POLLER, /function describeDisabled\(/, '必须有描述停用成员的函数')
  assert.match(POLLER, /describeDisabled\(entry\)/, '两个「全部失败」分支都要带上它')
  const hits = POLLER.match(/describeDisabled\(entry\)/g) ?? []
  assert.ok(hits.length >= 2, `ALL_BLOCKED 与 ALL_FAILED 都要带，实际 ${hits.length} 处`)
  assert.match(POLLER, /已停用/, '文案要明确说出「已停用」')
  assert.match(POLLER, /在配置页启用/, '还要告诉用户怎么恢复')
})

test('pack 补丁：限流窗口递增而不是固定 1 小时', () => {
  // 每次撞 4011 都把窗口设成「现在 + 1 小时」，Agent 重试一次就往后退一次。
  // 现在按连续命中次数递增：60s → 5min → 15min → 1h。
  const PACK = fs.readFileSync(path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js'), 'utf8')
  assert.match(PACK, /var TRAE_RATE_LIMIT_STEPS_MS = \[6e4, 3e5, 9e5, 36e5\];/, '必须有递增档位')
  assert.match(PACK, /async noteTraeRateLimit\(accountId, modelId, kind\)/, '必须有递增窗口方法')
  const calls = PACK.match(/noteTraeRateLimit\(/g) ?? []
  assert.ok(calls.length >= 3, `应有 1 定义 + 2 调用，实际 ${calls.length}`)
  // 两处换号点都不该再直接写死 1 小时
  const fixed = PACK.match(/Date\.now\(\) \+ TRAE_RATE_LIMIT_FALLBACK_MS/g) ?? []
  assert.equal(fixed.length, 0, '换号点不应再写死 "现在 + 1 小时"')
})

test('限流窗口在成员级也会递增（我们自己的 poller）', () => {
  // 账号级窗口决定「包内还试不试」；界面上的「恢复时刻」来自成员级阻断，
  // 两处都要递增，否则用户看到的仍是「等一小时」。
  const POLLER = fs.readFileSync(path.join(process.cwd(), 'lib', 'poller.js'), 'utf8')
  assert.match(POLLER, /const RATE_LIMIT_STEPS_MS = \[60_000, 5 \* 60_000, 15 \* 60_000, 60 \* 60_000\]/)
  assert.match(POLLER, /rateLimitWindowMs\(memberKey\)/, '必须有递增计算')
  assert.match(POLLER, /this\.rateLimitStrikes\?\.delete\(key\)/, '成功交付后要清零计数')
})

test('pack 补丁：软限流不设账号数上限', () => {
  // 曾经加过「软限流最多试 2 个账号」的上限，理由是「限流可能账号级共享」。
  // 实测证明假设是错的：5 个 TRAE 账号里同一时刻只有 1 个被限流，另外 4 个空闲。
  // 那个上限的直接后果是「明明有可用账号却报全部失败」。
  const PACK = fs.readFileSync(path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js'), 'utf8')
  assert.doesNotMatch(PACK, /softHits/, '不应再有 softHits 计数')
  assert.doesNotMatch(PACK, /softRotateHits/, '不应再有 softRotateHits 计数')
  assert.doesNotMatch(PACK, /if \(softHits >= 2\) break/, '不应再有「试 2 个就停」的逻辑')
  assert.doesNotMatch(PACK, /if \(softRotateHits >= 2\)/, '流式也不应再有该上限')

  // 但「全部被挡时用恢复最早的那个再试一次」要保留
  assert.match(PACK, /getLeastRateLimitedAccount/, '仍应保留兜底')
})

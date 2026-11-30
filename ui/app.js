/**
 * llmproxy 配置页前端。
 *
 * 零依赖、无构建步骤：直接操作 DOM，所有数据来自 `/api/admin/*`。
 *
 * ## 三条来自实机的硬约束
 *
 * **1. 不能用 `prompt()` / `confirm()` / `alert()`。**
 * 嵌入式浏览器（Electron、被 iframe 住的页面）会直接禁用它们，页面只显示一句
 * `prompt() is not supported.`——看起来没坏，但什么都点不动。第一版就是这么挂的。
 *
 * **2. 登录流程照 OFM 的真实实现。**
 * 只有一条路径：`account.create` 拿 `loginUrl` → 打开浏览器 → 每 3 秒 `login.poll`。
 * 我第一版凭空做了手机号 + 短信表单，而 OFM 的客户端代码里 `sendSms` 出现 0 次。
 * 短信发生在渠道自己的授权页里，这里不该替它收集。
 *
 * **3. 管理接口不鉴权。**
 * 服务只绑回环地址，管理页仅供本机配置，所以这里不持有、也不发送任何凭据。
 * （曾经有一个「设置 API Key」按钮往 localStorage 存 admin key；管理鉴权移除后
 * 它失去了作用，一并删掉。汇聚点的 API Key 是另一回事——那是给客户端调代理用的，
 * 显示在各自的卡片上，页面本身不需要记住它。）
 */

/** 登录轮询间隔，与 OFM 一致。 */
const LOGIN_POLL_MS = 3000
/** 登录轮询上限，与 pack 保留链接的窗口一致。 */
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 页面期望的管理接口版本。
 *
 * 必须与 `lib/admin.js` 的 `ADMIN_API_VERSION` 保持一致。服务端返回的版本
 * 比它小（或没有这个字段）说明进程跑的还是旧代码——页面会直接提示重启，
 * 而不是等用户点到某个新按钮才 404。
 */
const EXPECTED_API_VERSION = 3

// ── 页面内弹窗（替代 prompt/confirm）──────────────────────────────────────────

/**
 * 打开一个页面内弹窗。
 * @returns {Promise<{confirmed: boolean, value: string}>}
 */
function openModal({ title, text = '', value = null, okText = '确定', cancelText = '取消', danger = false }) {
  return new Promise(resolve => {
    const backdrop = document.getElementById('modal')
    const titleEl = document.getElementById('modal-title')
    const textEl = document.getElementById('modal-text')
    const input = document.getElementById('modal-input')
    const ok = document.getElementById('modal-ok')
    const cancel = document.getElementById('modal-cancel')

    titleEl.textContent = title
    textEl.textContent = text
    textEl.classList.toggle('hidden', text === '')
    if (value === null) {
      input.classList.add('hidden')
      input.value = ''
    } else {
      input.classList.remove('hidden')
      input.value = value
    }
    ok.textContent = okText
    ok.classList.toggle('danger', danger)
    cancel.textContent = cancelText

    const finish = confirmed => {
      backdrop.classList.add('hidden')
      const typed = confirmed && value !== null ? input.value : ''
      document.removeEventListener('keydown', onKey)
      resolve({ confirmed, value: typed })
    }
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); finish(false) }
      if (event.key === 'Enter' && !input.classList.contains('hidden')) { event.preventDefault(); finish(true) }
    }
    ok.onclick = () => finish(true)
    cancel.onclick = () => finish(false)
    backdrop.onclick = event => { if (event.target === backdrop) finish(false) }
    document.addEventListener('keydown', onKey)

    backdrop.classList.remove('hidden')
    if (!input.classList.contains('hidden')) { input.focus(); input.select() } else { ok.focus() }
  })
}

/** 一个「要不要」的确认框。 */
async function confirmAction(title, text, okText = '确定') {
  const { confirmed } = await openModal({ title, text, okText, danger: true })
  return confirmed
}

/** 顶部的瞬时提示。 */
function flash(message, kind = 'info') {
  const bar = document.getElementById('status')
  bar.textContent = message
  bar.className = `status ${kind}`
  if (kind !== 'error') {
    setTimeout(() => {
      if (bar.textContent === message) {
        bar.textContent = '已连接'
        bar.className = 'status ok'
      }
    }, 4000)
  }
}

/**
 * 统一的后端调用。
 *
 * 管理接口**不需要鉴权**（服务只绑回环地址，仅供本机配置）。因此这里不再读取或
 * 发送任何 key——之前那套「401 就弹窗要 key」的逻辑已随管理鉴权一起移除。
 *
 * 注意：汇聚点的 API Key 与这里无关。那个 key 是给**客户端调代理**用的，
 * 由用户复制到自己的工具里，页面本身不需要持有它。
 */
async function api(path, { post = false, body } = {}) {
  const headers = {}
  if (post) headers['content-type'] = 'application/json'

  let response
  try {
    response = await fetch(path, {
      method: post ? 'POST' : 'GET',
      headers,
      ...post ? { body: JSON.stringify(body ?? {}) } : {},
    })
  } catch (error) {
    throw new Error(`无法连接代理：${error.message}`)
  }

  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(`服务端返回了非 JSON 响应（HTTP ${response.status}）`)
  }
  if (payload.ok === false) {
    const code = payload.error?.code === undefined ? '' : ` [${payload.error.code}]`
    throw new Error(`${payload.error?.message ?? '请求失败'}${code}`)
  }
  return payload.data === undefined ? payload : payload.data
}

// ── 布局 ──────────────────────────────────────────────────────────────────────
//
// 两栏并列，没有标签页。两栏各自独立滚动（CSS 的 `.layout` 里定高 + `overflow`），
// 所以不需要任何切换逻辑：`refresh()` 一次把两边都载入即可。

/**
 * 让两栏的高度扣除顶栏与环境条，使其各自滚动而不是整页滚动。
 *
 * 为什么要用 JS 算：顶栏高度取决于内容（状态文字可能换行），环境条可能显示也可能
 * 隐藏。用 `calc(100vh - 104px)` 写死会在环境条出现时把底部裁掉一截。
 */
function syncLayoutHeight() {
  const header = document.querySelector('header')
  const envBar = document.getElementById('env-bar')
  const layout = document.querySelector('.layout')
  if (header === null || layout === null) return
  const top = header.getBoundingClientRect().height
    + (envBar !== null && !envBar.classList.contains('hidden')
      ? envBar.getBoundingClientRect().height + 12   // 12 = 它的上外边距
      : 0)
  layout.style.height = `calc(100vh - ${Math.round(top)}px)`
}

/** 转义 HTML。 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, char => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ))
}

// ── 环境信息条 ────────────────────────────────────────────────────────────────

function renderEnvBar(overview) {
  const bar = document.getElementById('env-bar')
  const problems = []
  /*
   * 版本握手：浏览器加载的是磁盘上最新的 `app.js`，而服务端进程里跑的是
   * **启动时**加载的 `lib/*.js`。于是「刷新页面」会让前端先更新，
   * 新前端调一个新接口就 404，用户完全看不出是没重启。
   *
   * 这里比对版本号把这种状态明确讲出来，而不是等到某个按钮点下去才报错。
   */
  const apiVersion = overview.apiVersion
  if (apiVersion === undefined || apiVersion === null) {
    problems.push('<b>服务端代码是旧版本</b>（没有版本号）：请重启服务，'
      + '否则签到等新功能会报「no admin route」')
  } else if (apiVersion < EXPECTED_API_VERSION) {
    problems.push(`<b>服务端代码是旧版本</b>（API v${apiVersion}，页面需要 v${EXPECTED_API_VERSION}）：请重启服务`)
  }
  if (overview.accounts === 0) {
    problems.push('这个实例没有账号：在右侧「白嫖渠道」里登录，或运行 <code>node bin/llmproxy.mjs import-credentials --write</code>'
      + '（注意 <code>LLMPROXY_DATA</code> 要与启动时一致）')
  }
  // 字段名跟随后端：快照里是 `aggregates`（v3），早期是 `groups`/`entries`。
  // 这里用可选链兜底——一个字段改名就让整页报 ReferenceError 的代价太大。
  const aggregateCount = overview.list?.aggregates?.length ?? 0
  if (aggregateCount === 0 && overview.accounts > 0) {
    problems.push('还没有汇聚点：在左边「新建汇聚点」里建一个')
  }
  if (problems.length === 0) {
    bar.classList.add('hidden')
    syncLayoutHeight()
    return
  }
  bar.classList.remove('hidden')
  bar.className = 'env-bar warn'
  bar.innerHTML = ''
  const path = document.createElement('div')
  path.className = 'env-path'
  path.innerHTML = `数据目录 <code>${escapeHtml(overview.dataDir)}</code>`
    + ` · 账号 <b>${overview.accounts}</b> · 模型 <b>${overview.models}</b>`
  bar.append(path)
  for (const problem of problems) {
    const line = document.createElement('div')
    line.className = 'env-problem'
    line.innerHTML = `⚠ ${problem}`
    bar.append(line)
  }
}

// ── 渠道页 ────────────────────────────────────────────────────────────────────

/** 正在进行的登录会话：provider → { accountId, startedAt, timer, url } */
const loginSessions = new Map()

/**
 * 每个渠道当前展开了哪个折叠区：provider → 'accounts' | 'models' | null。
 *
 * ⚠ 这份状态必须活在 DOM 之外。第一版没有保存它，于是任何一次 `loadChannels()`
 * （重建整个列表）都会把展开状态清掉——实测表现就是「点一下模型的关闭按钮，
 * 整个模型列表就折叠回去了，还得重新点开找刚才那个模型」。
 * 一个 24 个模型的渠道，这个代价足以让人放弃使用这个功能。
 */
const foldState = new Map()

/**
 * 载入并渲染全部渠道。
 *
 * @param {object} [options]
 * @param {boolean} [options.silent] - 不显示「载入中」占位（用于后台刷新）
 */
async function loadChannels({ silent = false } = {}) {
  const host = document.getElementById('channels')
  if (!silent) host.innerHTML = '<p class="empty">载入中…（13 个渠道，首次约需几秒）</p>'
  try {
    const channels = await api('/api/admin/channels')
    // 记住滚动位置：重建列表会让页面跳回顶部，而用户往往正在看第 8 个渠道
    const scrollY = window.scrollY
    host.innerHTML = ''
    if (channels.length === 0) {
      host.innerHTML = '<p class="empty">没有渠道</p>'
      return
    }
    for (const channel of channels) host.append(renderChannelCard(channel))
    window.scrollTo({ top: scrollY })
  } catch (error) {
    host.innerHTML = `<p class="empty error">${escapeHtml(error.message)}</p>`
  }
}

/**
 * 只刷新**一个**渠道的卡片。
 *
 * 这是「点一个渠道的一键领取、所有渠道都跟着闪一下」那个缺陷的修复点。
 *
 * 之前的做法是任何一个渠道操作完都调 `loadChannels()`，于是：
 *   - 13 个渠道全部重新请求（后端要打 13×4 个 RPC，首屏 3 秒级）
 *   - 其它渠道的加载态、展开状态、滚动位置都被重建
 *   - 用户正在看的那张卡突然闪一下，注意力被拽走
 *
 * 现在只取那一个渠道的数据、只替换那一个 DOM 节点。展开状态存在 `foldState`
 * 里，所以重建后自然恢复。
 *
 * @param {string} provider
 * @returns {Promise<boolean>} 找不到该渠道的卡片时返回 false
 */
async function refreshChannel(provider) {
  const host = document.getElementById('channels')
  const existing = host.querySelector(`.channel[data-provider="${CSS.escape(provider)}"]`)
  if (existing === null) return false
  try {
    const channel = await api(`/api/admin/channels?provider=${encodeURIComponent(provider)}`)

    /*
     * 从返回里挑出**目标渠道**，而不是盲取第一条。
     *
     * ⚠ 这里踩过一个吓人的 bug：服务端若是**不认 `?provider=` 的旧版本**，
     * 它会把全部 13 个渠道都返回；而第一版写的是 `channel[0]`，
     * 于是刷新任意渠道都取到了 buddy（按字母序排第一），目标卡片被替换成
     * 「CodeBuddy 国内版」。点几次就出现几张 CodeBuddy——看起来像串号，
     * 实际是「盲取第一条」。
     *
     * 现在两种后端都能正确工作：
     *   - 新后端（支持 ?provider=）→ 返回 1 条，就是它
     *   - 旧后端（忽略参数）→ 返回 13 条，按 provider 找出来
     * 找不到就明确失败，绝不拿别的渠道顶替。
     */
    const rows = Array.isArray(channel) ? channel : [channel]
    const row = rows.find(entry => entry?.provider === provider)
    if (row === undefined) {
      console.warn(
        `[refreshChannel] 响应里没有 provider="${provider}"（收到 ${rows.length} 条：`
        + `${rows.map(entry => entry?.provider).join(',')}），已跳过替换`,
      )
      flash(`刷新 ${provider} 时没有拿到它的数据，已忽略`, 'error')
      return false
    }

    const next = renderChannelCard(row)
    // 展开状态由 renderChannelCard 内部的 foldState 恢复
    existing.replaceWith(next)
    return true
  } catch (error) {
    flash(error.message, 'error')
    return false
  }
}

/**
 * 账号发生变化后的刷新：刷新该渠道的卡片 **加上** 左侧的模型下拉框。
 *
 * 为什么必须带上下拉框：`/api/admin/models` 只列出**有账号**的渠道的模型。
 * 删掉最后一个账号，那个渠道的模型就从可选集合里消失了；登录一个新渠道，
 * 它的模型才会出现。只刷右侧卡片的话，左侧「选择要加入的模型…（N 个可用）」
 * 会一直停在旧数字——用户点「加入」时才发现想选的模型根本不在列表里。
 *
 * 只用于**会改变可用模型集合**的操作（登录成功 / 启用停用账号 / 移除账号）。
 * 续期、刷新余额、测试账号都不改变可用集合，走 `refreshChannel` 就够，
 * 免得每次点「刷新余额」都去重建一遍全渠道目录。
 *
 * @param {string} provider
 */
async function refreshAfterAccountChange(provider) {
  await refreshChannel(provider)
  await refreshModelOptions()
}

/**
 * 渲染一个渠道卡片。
 *
 * 结构照 OFM 的 `.ofm_chan`，自下而上四层：
 *
 *   1. `.ofm_chanhead`  —— logo + 名字/厂商 + 状态点（「已接入」/「未接入」/「已关闭」）
 *   2. `.ofm_note`      —— 这个渠道能做什么（一句话）
 *   3. `.ofm_chanmeta`  —— 横排统计：账号 1/1 · 模型 22/22 · 剩余积分 700
 *   4. `.ofm_chanacts`  —— 操作行：添加账号 / 续期 / 刷新余额 / 一键领取 / ▸账号 / ▸模型
 *   5. 折叠区           —— 账号与模型各自独立展开
 *
 * 第一版做成了「头部带按钮 + 全部展开」，与 OFM 的紧凑横排差得远。
 * 关键差异是**折叠**：OFM 默认只看四行摘要，14 个渠道能一屏扫完；
 * 全部展开会让一个渠道就占满屏幕。
 *
 * @param {object} channel
 */
function renderChannelCard(channel) {
  const card = document.createElement('article')
  card.className = 'channel'
  card.dataset.provider = channel.provider
  if (typeof channel.accent === 'string' && channel.accent !== '') {
    card.style.setProperty('--chan-accent', channel.accent)
  }
  const connected = channel.accounts.total > 0 && channel.accounts.enabled > 0
  card.dataset.state = channel.closed ? 'off' : connected ? 'on' : 'idle'

  // ── 1. 头部 ──
  const head = document.createElement('div')
  head.className = 'channel-head'

  const logo = document.createElement('div')
  logo.className = 'channel-logo'
  logo.textContent = channel.initials ?? '?'
  logo.setAttribute('aria-hidden', 'true')

  const ident = document.createElement('span')
  ident.className = 'channel-ident'
  const name = document.createElement('b')
  name.textContent = channel.name ?? channel.provider
  const org = document.createElement('span')
  org.textContent = channel.org ?? ''
  ident.append(name, org)

  // 状态点：与 OFM 的 `.ofm_dot` 一致
  const state = document.createElement('span')
  state.className = 'channel-state'
  const dot = document.createElement('span')
  dot.className = `channel-dot${connected ? ' ok' : ''}${channel.closed ? ' err' : ''}`
  const stateText = document.createElement('span')
  stateText.textContent = channel.closed ? '已关闭' : connected ? '已接入' : '未接入'
  state.append(dot, stateText)

  head.append(logo, ident, state)

  // ── 2. 描述行 ──
  const note = document.createElement('p')
  note.className = 'channel-note'
  note.textContent = channel.note ?? ''

  // ── 3. 统计行 ──
  const meta = document.createElement('div')
  meta.className = 'channel-meta'
  const metaField = (label, value, extraClass) => {
    const span = document.createElement('span')
    if (extraClass !== undefined) span.className = extraClass
    span.append(`${label} `)
    const bold = document.createElement('b')
    bold.textContent = value
    span.append(bold)
    // 让调用方能定位到数值节点做局部更新（统计行的模型计数需要）
    span.labelNode = span.firstChild
    span.valueNode = bold
    return span
  }
  // 统计行：口径必须与模型区**完全一致**，否则两个数字会互相打脸。
  //
  // ⚠ 这里踩过两次：
  //   1. 最初分子来自 `provider.status`（`listAllModels()` 数总数减黑名单），
  //      分母来自 `model.list`（另一个 RPC）。实测同一渠道两边的 `total` 能差 9 个
  //      （16 vs 25），同一页面出现两个互相矛盾的数字。现在只信 `channel.modelList`。
  //   2. 改成同源之后仍然不一致——因为模型区是**局部重绘**的（保留滚动位置），
  //      而统计行是卡片另一处的 DOM 节点，`paintList` 碰不到它。于是点「全部关闭」
  //      后模型区显示 `0/25`、统计行还停在 `25/25`。
  //      现在把 modelsField 的刷新注册到 `channel.__refreshModelMeta`，
  //      模型区每次重绘都会连带更新它。
  const modelsField = metaField('模型', '', undefined)
  /** 重算并写入统计行的模型计数（供模型区在局部重绘后调用）。 */
  const paintModelMeta = () => {
    const total = channel.modelList.length
    const usable = channel.modelList.filter(model => !model.disabled).length
    if (modelsField.valueNode !== undefined) modelsField.valueNode.textContent = `${usable}/${total}`
    modelsField.classList.toggle('warn-text', usable === 0 && total > 0)
    modelsField.title = total === 0
      ? '该渠道当前没有广播任何模型'
      : `${usable} 个可以被代理调用，共 ${total} 个。`
        + (usable < total ? `有 ${total - usable} 个已被关闭。` : '')
  }
  // 模型区拿到这个引用，就能在局部重绘后同步这一行。
  //
  // 为什么用一个挂在 channel 对象上的回调，而不是把统计行的节点传进去：
  // 统计行与模型区由同一个函数先后创建，直接传值会让 `renderModelsSection`
  // 多一个只服务于「刷新」的参数；而这层关联是「同一张卡片的两块视图」，
  // 挂在卡片的数据对象上语义更清楚。命名用 `__` 前缀标明它是视图层的临时字段。
  channel.__refreshModelMeta = paintModelMeta
  meta.append(
    metaField('账号', `${channel.accounts.enabled}/${channel.accounts.total}`,
      channel.accounts.total === 0 ? 'warn-text' : undefined),
    modelsField,
  )
  paintModelMeta()

  // 积分：只有声明支持、且真的读到了数字才显示。
  // 字段形状与踩过的坑见 creditSummaryOf 的注释。
  if (channel.supportsCredits) {
    const summary = creditSummaryOf(channel.credits, channel.balances)
    if (summary.available !== null) {
      const creditField = metaField('剩余积分', kilo(summary.available), 'credit-total')
      creditField.title = summary.today === null
        ? '可用余额'
        : `可用余额；今日已领 ${summary.today}`
          + (summary.streakDays === null ? '' : `，连续签到 ${summary.streakDays} 天`)
      meta.append(creditField)
    } else if (summary.today !== null) {
      // 没有余额数据但有签到数据：至少把「今日已领」显示出来
      const creditField = metaField('今日积分', kilo(summary.today), 'credit-total')
      creditField.title = summary.streakDays === null
        ? '今日已领取的积分'
        : `今日已领；连续签到 ${summary.streakDays} 天`
      meta.append(creditField)
    }
  }

  // ── 4. 操作行 ──
  const acts = document.createElement('div')
  acts.className = 'channel-acts'

  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'small'
  addBtn.textContent = loginSessions.has(channel.provider) ? '登录中…' : '添加账号'
  addBtn.disabled = loginSessions.has(channel.provider)
  addBtn.setAttribute('aria-busy', String(loginSessions.has(channel.provider)))
  addBtn.addEventListener('click', () => void startLogin(channel))
  acts.append(addBtn)

  // 续期：只在已有账号时出现
  if (channel.accounts.entries.length > 0) {
    const refresh = document.createElement('button')
    refresh.type = 'button'
    refresh.className = 'ghost small'
    refresh.textContent = '续期'
    refresh.addEventListener('click', async () => {
      refresh.disabled = true
      refresh.textContent = '续期中…'
      try {
        const result = await api('/api/admin/accounts/refresh', {
          post: true,
          body: { provider: channel.provider },
        })
        flash(describeRefresh(channel.provider, result))
        // 只刷这张卡：全量刷新会让其它 12 个渠道跟着闪一下
        await refreshChannel(channel.provider)
      } catch (error) {
        flash(error.message, 'error')
      } finally {
        refresh.disabled = false
        refresh.textContent = '续期'
      }
    })
    acts.append(refresh)
  }

  // 刷新余额 + 一键领取：只在支持积分的渠道出现
  if (channel.supportsCredits) {
    const refreshBalance = document.createElement('button')
    refreshBalance.type = 'button'
    refreshBalance.className = 'ghost small'
    refreshBalance.textContent = '刷新余额'
    refreshBalance.addEventListener('click', async () => {
      refreshBalance.disabled = true
      refreshBalance.textContent = '刷新中…'
      try {
        // 只刷这张卡：余额查询要打上游计费接口，全量刷新会让 13 个渠道一起等
        await refreshChannel(channel.provider)
        flash(`${channel.name} 余额已刷新`)
      } catch (error) {
        flash(error.message, 'error')
      } finally {
        refreshBalance.disabled = false
        refreshBalance.textContent = '刷新余额'
      }
    })
    acts.append(refreshBalance)

    const claim = document.createElement('button')
    claim.type = 'button'
    claim.className = 'ghost small'
    claim.textContent = '一键领取'
    claim.addEventListener('click', async () => {
      claim.disabled = true
      claim.textContent = '领取中…'
      try {
        const result = await api('/api/admin/credits/claim', { post: true, body: { provider: channel.provider } })
        flash(describeClaim(channel.provider, result))
        // 只刷这张卡。之前用 loadChannels() 会让其它渠道一起重建、闪一下，
        // 用户正在读的内容被拽走——这就是「点 CodeBuddy 的领取，别的渠道也刷新」。
        await refreshChannel(channel.provider)
      } catch (error) {
        flash(error.message, 'error')
        claim.disabled = false
        claim.textContent = '一键领取'
      }
    })
    acts.append(claim)
  }

  // 两个独立折叠开关（OFM 的 `.ofm_foldtoggle`）
  const accountsFold = foldToggle(`账号${channel.accounts.entries.length > 0 ? ` (${channel.accounts.entries.length})` : ''}`)
  const modelsFold = foldToggle(`模型${channel.modelList.length > 0 ? ` (${channel.modelList.length})` : ''}`)
  acts.append(accountsFold.button, modelsFold.button)

  // ── 5. 折叠区 ──
  const accountsPanel = document.createElement('div')
  accountsPanel.className = 'channel-fold hidden'
  accountsPanel.append(...renderAccountsSection(channel))

  const modelsPanel = document.createElement('div')
  modelsPanel.className = 'channel-fold hidden'
  modelsPanel.append(...renderModelsSection(channel))

  /**
   * 应用一个展开状态。
   *
   * 把「面板切换 + 按钮状态」收在一处，是因为它有三处调用点（点账号、点模型、
   * 重建后恢复），散开写就一定会漏掉某一个。
   *
   * @param {'accounts'|'models'|null} which
   */
  const applyFold = which => {
    const openAccounts = which === 'accounts'
    const openModels = which === 'models'
    accountsPanel.classList.toggle('hidden', !openAccounts)
    modelsPanel.classList.toggle('hidden', !openModels)
    accountsFold.setOpen(openAccounts)
    modelsFold.setOpen(openModels)
    if (which === null) foldState.delete(channel.provider)
    else foldState.set(channel.provider, which)
  }

  // 同一时间只展开一个（与 OFM 的 `open` 单值状态一致）
  accountsFold.button.addEventListener('click', () => {
    applyFold(accountsPanel.classList.contains('hidden') ? 'accounts' : null)
  })
  modelsFold.button.addEventListener('click', () => {
    applyFold(modelsPanel.classList.contains('hidden') ? 'models' : null)
  })

  // 重建后恢复：这是「点一下按钮列表就折叠回去」那个缺陷的修复点
  const remembered = foldState.get(channel.provider)
  if (remembered !== undefined) applyFold(remembered)

  // ── 登录等待条 ──
  const loginBar = document.createElement('div')
  loginBar.className = 'channel-login hidden'

  card.append(head, note, meta, acts, loginBar, accountsPanel, modelsPanel)
  return card
}

/**
 * 造一个折叠开关。
 *
 * OFM 用一个旋转的三角形 SVG 表示开合；这里用同样的符号并同步 `aria-expanded`。
 *
 * @param {string} label
 */
function foldToggle(label) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'fold-toggle'
  button.setAttribute('aria-expanded', 'false')

  const arrow = document.createElement('span')
  arrow.className = 'fold-arrow'
  arrow.textContent = '▶'
  const text = document.createElement('span')
  text.textContent = label
  button.append(arrow, text)

  return {
    button,
    setOpen(open) {
      button.setAttribute('aria-expanded', String(open))
      arrow.textContent = open ? '▼' : '▶'
      button.dataset.open = String(open)
    },
  }
}

/** 账号折叠区的内容。 */
function renderAccountsSection(channel) {
  const parts = []
  if (channel.accounts.entries.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'channel-note'
    empty.textContent = channel.login === 'browser+sms'
      ? '还没有账号。点「添加账号」——授权页可能需要短信验证码。'
      : '还没有账号。点「添加账号」，在打开的授权页完成登录即可。'
    parts.push(empty)
    return parts
  }
  const list = document.createElement('div')
  list.className = 'account-list'
  for (const account of channel.accounts.entries) {
    list.append(renderAccountRow(channel, account, {
      credits: channel.credits,
      balances: channel.balances,
    }))
  }
  parts.push(list)
  return parts
}

/**
 * 模型折叠区的内容。
 *
 * 布局照 OFM 的 `open === 'models'` 分支，一比一转述：
 *
 *   ┌────────────────────────────────────────────┐
 *   │ 已开启 24/24   [全部开启] [全部关闭]        │  ← 工具行：计数 + 两个批量按钮
 *   │ ┌────────────────────────────────────────┐ │
 *   │ │ Hy4 Preview                     [关闭] │ │  ← 行：名字 + 行尾文字按钮
 *   │ │ Hy3                             [关闭] │ │
 *   │ └────────────────────────────────────────┘ │  ← 超过高度就滚动
 *   └────────────────────────────────────────────┘
 *
 * 上一版我把批量按钮放在**卡片操作行**里，和「▸账号 ▸模型」并排，两者都用
 * 「显示/隐藏」这类词，结果极易被当成折叠开关误点；而误点的后果是静默改变
 * 选路（模型从 `listModels` 里被过滤掉）。OFM 把批量按钮放进模型区内部、
 * 紧挨着「已开启 N/M」的计数，语义自然就清楚了——这是位置而不是措辞在起作用。
 *
 * 行尾用文字按钮（`关闭`/`开启`）而不是复选框，也是同样的道理：一个明确的动词
 * 比一个勾选框更能表达「这会真的改变行为」。
 */
function renderModelsSection(channel) {
  const parts = []

  if (channel.modelList.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'channel-note'
    empty.textContent = '这个渠道当前没有可用的模型（可能未登录，或上游暂时下架了全部模型）。'
    parts.push(empty)
    return parts
  }

  const enabledCount = channel.modelList.filter(model => !model.disabled).length
  const total = channel.modelList.length

  // ── 工具行：计数 + 两个批量按钮 ──
  const toolbar = document.createElement('div')
  toolbar.className = 'model-toolbar'

  const count = document.createElement('span')
  count.className = 'model-count'
  const paintCount = () => {
    const enabled = channel.modelList.filter(model => !model.disabled).length
    count.textContent = `已开启 ${enabled}/${channel.modelList.length}`
    count.classList.toggle('warn-text', enabled === 0)
    // 顶部的统计行是卡片另一处的 DOM 节点，局部重绘碰不到它；
    // 这里主动通知它同步，否则会出现「上面 25/25、下面已开启 0/25」的矛盾。
    channel.__refreshModelMeta?.()
  }
  paintCount()
  toolbar.append(count)

  // 模型列表容器要在批量操作之前建好：批量操作只重绘这个容器，
  // 不重建整张卡片（否则折叠状态与滚动位置都会丢）。
  const list = document.createElement('div')
  list.className = 'model-list'
  /** 重绘模型行与计数，保留滚动位置。 */
  const paintList = () => {
    const listScroll = list.scrollTop
    list.innerHTML = ''
    for (const model of channel.modelList) list.append(renderModelRow(channel, model, paintAll))
    list.scrollTop = listScroll
    paintCount()
  }
  /**
   * 模型开关变化后的统一刷新：就地改 `channel.modelList` 的 disabled 标记，
   * 不重新请求整张渠道表。列表重新渲染，但**容器与滚动位置不变**。
   *
   * 同时要刷新左侧「汇聚点」里的模型下拉框——那里列的是「当前可用的底层模型」，
   * 关掉一个渠道的模型之后它就不该再出现在可加入列表里。不刷的话用户会看到
   * 「76 个可用」，而实际能用的早就变了。
   */
  const paintAll = () => {
    paintList()
    void refreshModelOptions()
  }

  for (const [label, disabled] of [
    ['全部开启', false],
    ['全部关闭', true],
  ]) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'ghost small'
    btn.textContent = label
    // title 说明作用范围——OFM 也有这个提示
    btn.title = disabled
      ? '关闭后，这个渠道的全部模型都会加入黑名单，不再参与选路'
      : '开启后，这个渠道的全部模型都可以参与选路'
    btn.addEventListener('click', async () => {
      btn.disabled = true
      btn.setAttribute('aria-busy', 'true')
      try {
        await api('/api/admin/channels/models/disabled', {
          post: true,
          body: { provider: channel.provider, disabled },
        })
        for (const model of channel.modelList) model.disabled = disabled
        paintAll()
        flash(`${channel.name}：已${disabled ? '关闭' : '开启'}全部 ${total} 个模型`)
      } catch (error) {
        flash(error.message, 'error')
      } finally {
        btn.disabled = false
        btn.removeAttribute('aria-busy')
      }
    })
    toolbar.append(btn)
  }
  parts.push(toolbar, list)

  paintList()

  return parts
}

/**
 * 把积分字段读成一个可读的合计。
 *
 * pack 的两个 RPC 给的形状完全不同，而且字段名都不直观：
 *
 *   credits.status   → { accounts: [{ status: { totalCredits, todayCredit, streakDays, ... } }] }
 *   credits.balances → { accounts: [{ balance: { total, packages: [...] } }] }
 *
 * ⚠ 我第一版按 `total / amount / remaining / credits / balance` 这几个**猜的**字段名
 * 去找，结果一个都匹配不上，界面上干脆什么都不显示——而 CodeBuddy 明明有 1293 积分
 * 和 600 累计积分。这类「字段名猜错」的 bug 不会报错，只会让一整块信息静默消失。
 *
 * 现在按真实形状读，并在两个来源之间取更可信的那个：`balances.total` 是可用余额，
 * 比 `totalCredits`（历史累计）更能回答「我现在还能用多少」。
 *
 * @param {Array<object>} credits - `credits.status` 的 accounts
 * @param {Array<object>} balances - `credits.balances` 的 accounts（可选）
 * @returns {{available: number|null, today: number|null, streakDays: number|null}}
 */
function creditSummaryOf(credits, balances) {
  const out = { available: null, today: null, streakDays: null }
  /** 是否有过余额读数——决定要不要退回 totalCredits。 */
  let sawBalance = false

  // 可用余额优先：走 readBalance 统一判定，这样 `total: 0` 也算「有读数」
  // （0 是真实的余额，不是「没有数据」）。
  for (const row of Array.isArray(balances) ? balances : []) {
    const reading = readBalance(row)
    if (reading.kind !== 'value') continue
    out.available = (out.available ?? 0) + reading.value
    sawBalance = true
  }

  for (const row of Array.isArray(credits) ? credits : []) {
    const status = row?.status
    if (status === null || typeof status !== 'object') continue
    // 今日已领
    if (typeof status.todayCredit === 'number' && Number.isFinite(status.todayCredit)) {
      out.today = (out.today ?? 0) + status.todayCredit
    }
    // 连续签到天数取最大值（不是求和——那是同一账号的连续天数）
    if (typeof status.streakDays === 'number' && Number.isFinite(status.streakDays)) {
      out.streakDays = Math.max(out.streakDays ?? 0, status.streakDays)
    }
    // ⚠ 这里必须用 `sawBalance` 而不是 `out.available === null`：
    // 后者在第一次累加之后就为 false，于是只在**第一个**账号上退回 totalCredits，
    // 后续账号全被跳过——实测表现为「两个账号各有 600/500，却只显示 600」。
    if (!sawBalance && typeof status.totalCredits === 'number' && Number.isFinite(status.totalCredits)) {
      out.available = (out.available ?? 0) + status.totalCredits
    }
  }
  return out
}

/** 把一个数字压成 `1.3K` 这种紧凑写法（与 OFM 的 kilo() 一致）。 */
function kilo(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 1000) {
    const scaled = value / 1000
    return `${scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1)}K`
  }
  return String(Math.round(value))
}

/** 把一次续期结果转成一句话。 */
function describeRefresh(provider, result) {
  if (result === null || typeof result !== 'object') return `${provider}: ${String(result)}`
  if (result.refreshed !== undefined) return `${provider}: 已续期 ${result.refreshed} 个账号`
  if (result.message !== undefined) return `${provider}: ${result.message}`
  return `${provider}: 续期请求已发出`
}

/**
 * 一个账号行，照 OFM 的 `.ofm_acct` 一比一还原。
 *
 * OFM 的行是「名字 · 状态+到期 · 今日已领 N · 剩余积分 N · 四个按钮」，
 * 我之前的版本只有「名字 · 到期 · 三个按钮」，少了两个徽章，按钮也更少。
 *
 * 四个按钮的顺序与语义都取自 OFM（`chan.act.*` 的文案）：
 *   测试 → 续期 → 已关闭/启用 → 移除
 * 注意第三个按钮的文字是**当前状态的对立面**：账号已关闭时显示「启用」，
 * 正常时显示「已关闭」。OFM 就是这么写的（`row.enabled === false ? 启用 : 已关闭`），
 * 读起来像命令而不是状态标签——我保留这个行为以免和它的交互约定不一致。
 *
 * @param {object} channel
 * @param {object} account
 * @param {{credits: Array, balances: Array}} [creditData] - 该渠道的积分与余额
 */
function renderAccountRow(channel, account, creditData = {}) {
  const row = document.createElement('div')
  row.className = 'account-row'
  if (account.enabled === false) row.classList.add('off')
  // 待登录的占位账号用虚线边框标出来（pack 建的 accountId 还没拿到凭据）
  if (account.pending === true) row.classList.add('pending')

  // ── 名字 ──
  const label = document.createElement('span')
  label.className = 'account-name'
  label.textContent = account.nickname ?? account.id
  label.title = account.id
  row.append(label)

  // ── 状态 + 到期 ──
  const meta = document.createElement('span')
  meta.className = 'account-meta'
  if (account.lastError !== undefined && account.lastError !== '') {
    meta.textContent = String(account.lastError)
  } else {
    // OFM 的格式是「启用 · 到期 28 天后」，状态与到期用中点隔开
    const stateText = account.enabled === false ? '已关闭' : '启用'
    const expiry = account.expiresAt === undefined ? '' : formatExpiry(account.expiresAt)
    meta.textContent = expiry === '' ? stateText : `${stateText} · ${expiry}`
  }
  row.append(meta)

  // ── 今日已领徽章 ──
  //
  // 只有「今日确实已签」时才显示，否则会出现「今日已领 0」这种噪音。
  const credit = findCreditOf(creditData.credits, account.id)
  if (credit?.todayCheckedIn === true && typeof credit.todayCredit === 'number' && Number.isFinite(credit.todayCredit)) {
    const badge = document.createElement('span')
    badge.className = 'credit-badge today'
    badge.textContent = `今日已领 ${kilo(credit.todayCredit)}`
    badge.title = credit.streakDays === undefined
      ? '今天已领取的积分'
      : `今天已领取；连续签到 ${credit.streakDays} 天`
    row.append(badge)
  }

  // ── 剩余积分徽章 ──
  //
  // 只要渠道声明支持余额就**总是**给一个徽章，三种状态分别显示：
  //   - 有数值（含 0）→ `剩余积分 1.3K` / `剩余积分 0`
  //   - 该账号在 balances 里有行但读不出数 → `余额不可用`
  //   - 整个 balances 是空的 → `余额未载入`（区分于「账号没有余额」）
  if (channel.supportsBalances) {
    const balance = findBalanceOf(creditData.balances, account.id)
    const badge = document.createElement('span')
    if (balance.kind === 'value') {
      badge.className = 'credit-badge'
      badge.textContent = `剩余积分 ${kilo(balance.value)}`
      badge.title = balance.detail === ''
        ? `可用余额 ${balance.value}`
        : `${balance.value}\n${balance.detail}`
    } else {
      badge.className = 'credit-badge off'
      // 后端整批没返回余额（例如它不调用 credits.balances，或该轮全部失败）
      // 与「这个账号确实没有余额记录」是两件事，措辞必须分开——
      // 否则用户会以为账号有问题，实际是服务端没查。
      const noneAtAll = !Array.isArray(creditData.balances) || creditData.balances.length === 0
      badge.textContent = noneAtAll ? '余额未载入' : '余额不可用'
      badge.title = noneAtAll
        ? '服务端这一轮没有返回余额数据（可能是旧版本，或查询失败）。试试点「刷新余额」。'
        : '这个账号没有余额记录（可能是未完成登录的占位账号）'
    }
    row.append(badge)
  }

  // ── 四个操作按钮 ──
  const acts = document.createElement('div')
  acts.className = 'account-acts'

  const test = miniButton('测试')
  test.addEventListener('click', async () => {
    test.disabled = true
    try {
      const result = await api('/api/admin/accounts/test', {
        post: true,
        body: { provider: channel.provider, accountId: account.id },
      })
      flash(`${account.nickname ?? account.id}: ${describeTest(result)}`, result.ok === false ? 'error' : 'info')
    } catch (error) {
      flash(error.message, 'error')
    } finally {
      test.disabled = false
    }
  })

  const refresh = miniButton('续期')
  refresh.addEventListener('click', async () => {
    refresh.disabled = true
    try {
      await api('/api/admin/accounts/refresh', {
        post: true,
        body: { provider: channel.provider, accountId: account.id },
      })
      flash(`${account.nickname ?? account.id} 已续期`)
      await refreshChannel(channel.provider)
    } catch (error) {
      flash(error.message, 'error')
      refresh.disabled = false
    }
  })

  const toggle = miniButton(account.enabled === false ? '启用' : '已关闭')
  toggle.addEventListener('click', async () => {
    toggle.disabled = true
    try {
      await api('/api/admin/accounts/enabled', {
        post: true,
        body: { provider: channel.provider, accountId: account.id, enabled: account.enabled === false },
      })
      // 停用最后一个账号会让这个渠道的模型从可选集合里消失
      await refreshAfterAccountChange(channel.provider)
    } catch (error) {
      flash(error.message, 'error')
      toggle.disabled = false
    }
  })

  const remove = miniButton('移除', 'danger')
  remove.addEventListener('click', async () => {
    const ok = await confirmAction(
      '移除账号',
      `确定从「${channel.name ?? channel.provider}」移除账号「${account.nickname ?? account.id}」？`,
      '移除',
    )
    if (!ok) return
    try {
      await api('/api/admin/accounts/remove', {
        post: true,
        body: { provider: channel.provider, accountId: account.id },
      })
      // 删掉最后一个账号后，这个渠道的模型就不该再出现在「加入模型」列表里
      await refreshAfterAccountChange(channel.provider)
    } catch (error) { flash(error.message, 'error') }
  })

  acts.append(test, refresh, toggle, remove)
  row.append(acts)
  return row
}

/** 造一个账号行上的小按钮（OFM 的 `.ofm_minibtn`）。 */
function miniButton(text, variant) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = variant === 'danger' ? 'mini-btn danger' : 'mini-btn'
  button.textContent = text
  return button
}

/** 从 `credits.status` 的 accounts 里找某个账号的 status。 */
function findCreditOf(credits, accountId) {
  if (!Array.isArray(credits)) return null
  const row = credits.find(entry => entry?.accountId === accountId)
  const status = row?.status
  return status !== null && typeof status === 'object' ? status : null
}

/** 从 `credits.balances` 的 accounts 里找某个账号的余额，返回 `readBalance` 的结果。 */
function findBalanceOf(balances, accountId) {
  if (!Array.isArray(balances)) return { kind: 'unavailable' }
  const row = balances.find(entry => entry?.accountId === accountId)
  return readBalance(row)
}

/**
 * 从一个账号的 balance 里读出可显示的余额。
 *
 * pack 的 `credits.balances` 给出三种**互不相同**的状态，必须分别处理——
 * 之前我把后两种都当成「没有数据」，于是绝大多数渠道都不显示积分：
 *
 *   1. `balance: null`          → 这个渠道/账号不提供余额（显示「不可用」）
 *   2. `balance.total: 0`       → **余额真的是 0**（显示 `0`，不能隐藏！
 *                                  trae 的 7 个账号全是这种，隐藏会让人以为功能坏了）
 *   3. `balance.total: 350`     → 正常数值（workbuddy 350、lobsterai 699.55）
 *
 * 还有一种 4：`total` 缺失但 `packages` 里有 `remaining`——用 packages 求和兜底。
 *
 * @param {object|null|undefined} row - `credits.balances` 里的一项
 * @returns {{kind: 'unavailable'|'value', value?: number, detail?: string}}
 */
function readBalance(row) {
  const balance = row?.balance
  if (balance === null || balance === undefined || typeof balance !== 'object') {
    return { kind: 'unavailable' }
  }
  if (typeof balance.total === 'number' && Number.isFinite(balance.total)) {
    return { kind: 'value', value: balance.total, detail: packagesDetail(balance.packages) }
  }
  // total 缺失时用 packages 的 remaining 求和
  const packages = Array.isArray(balance.packages) ? balance.packages : []
  let sum = 0
  let found = false
  for (const pkg of packages) {
    const remaining = pkg?.remaining
    if (typeof remaining === 'number' && Number.isFinite(remaining)) {
      sum += remaining
      found = true
    }
  }
  if (found) return { kind: 'value', value: sum, detail: packagesDetail(packages) }
  return { kind: 'unavailable' }
}

/**
 * 把 packages 摘要成一句可读的明细。
 *
 * 有些渠道的余额是「额度包」而不是单一数字（trae 有 9~20 个包），
 * 悬停时列出仍然有效的包比只给一个总数有用。
 *
 * @param {Array<object>} packages
 * @returns {string} 空串表示没有可展示的明细
 */
function packagesDetail(packages) {
  if (!Array.isArray(packages) || packages.length === 0) return ''
  const active = packages.filter(pkg => pkg?.active !== false)
  const list = (active.length > 0 ? active : packages)
    .slice(0, 6)
    .map(pkg => `${pkg?.name ?? '额度包'} ${pkg?.remaining ?? '?'}/${pkg?.total ?? '?'}`)
  return list.join('；')
}

/** 把过期时间戳转成「几小时后」或日期。 */
function formatExpiry(value) {
  const ms = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return '未知'
  const delta = ms - Date.now()
  if (delta <= 0) return '已过期'
  const hours = Math.round(delta / 3_600_000)
  if (hours < 24) return `${hours} 小时后`
  return `${Math.round(hours / 24)} 天后`
}

/**
 * 一个模型行：名字 + 行尾开关按钮。
 *
 * 照 OFM 的 `.ofm_modelrow`：行尾一个明确的动词按钮（`关闭` / `开启`）而不是复选框。
 * 取消勾选会把模型写进渠道黑名单、让它从选路目录里消失，这是个有后果的操作；
 * 一个动词按钮比勾选框更能表达这一点，也不会被误认成「筛选」。
 *
 * **切换后只重绘这一行和自己所属的列表**，不重建整张卡片——`onChanged` 由调用方
 * 传入（模型的模型区持有），它负责重新渲染列表与计数。
 *
 * @param {object} channel
 * @param {object} model
 * @param {() => void} [onChanged] - 切换成功后的局部重绘回调
 */
function renderModelRow(channel, model, onChanged) {
  const row = document.createElement('div')
  row.className = 'model-row'
  if (model.disabled) row.classList.add('off')

  const name = document.createElement('span')
  name.className = 'model-name'
  name.textContent = model.name
  name.title = model.id

  row.append(name)

  // 倍率 / 免费标记：从模型名里能读出来就标一下，读不出也没关系。
  const price = priceOf(model)
  if (price !== null) {
    const pill = document.createElement('span')
    pill.className = 'model-tag'
    pill.textContent = price
    row.append(pill)
  }

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'mini-btn'
  toggle.textContent = model.disabled ? '开启' : '关闭'
  toggle.title = model.disabled
    ? '让这个模型可以参与选路'
    : '把这个模型加入渠道黑名单，不再参与选路'
  toggle.addEventListener('click', async () => {
    toggle.disabled = true
    const wantEnabled = model.disabled === true
    try {
      await api('/api/admin/channels/models/disabled', {
        post: true,
        body: { provider: channel.provider, modelId: model.id, disabled: !wantEnabled },
      })
      model.disabled = !wantEnabled
      // 只重绘本区：折叠状态、滚动位置、其它渠道的展开状态全部保留
      if (typeof onChanged === 'function') onChanged()
      else {
        row.classList.toggle('off', !wantEnabled)
        toggle.textContent = wantEnabled ? '关闭' : '开启'
        toggle.disabled = false
      }
    } catch (error) {
      flash(error.message, 'error')
      toggle.disabled = false
    }
  })
  row.append(toggle)
  return row
}

/**
 * 从模型名里读出售价倍率或免费标记。
 *
 * pack 把这类信息写进模型名（`GLM-5-3 · x0.75`、`SenseNova-6.8-Flash · 免费`），
 * 这里只是把它拆出来单独显示，不改动原名。
 *
 * @param {{name: string, id: string}} model
 * @returns {string|null}
 */
function priceOf(model) {
  const text = `${model.name ?? ''} ${model.id ?? ''}`
  if (/免费|free/i.test(text)) return '免费'
  const match = /x\s*[\d.]+(?:\s*→\s*x?\s*[\d.]+)?/i.exec(text)
  return match === null ? null : match[0].replace(/\s+/g, '')
}

/** 把一次检测结果转成一句话。 */
function describeTest(result) {
  if (result === null || typeof result !== 'object') return String(result)
  const parts = []
  if (result.ok === false) parts.push('不可用')
  else if (result.ok === true) parts.push('可用')
  if (result.message !== undefined) parts.push(String(result.message))
  if (result.remaining !== undefined) parts.push(`剩余 ${result.remaining}`)
  return parts.length === 0 ? JSON.stringify(result) : parts.join(' · ')
}

/** 把一次领取结果转成一句话。 */
function describeClaim(provider, result) {
  if (result === null || typeof result !== 'object') return `${provider}: ${String(result)}`
  const claimed = result.claimed ?? result.success ?? result.count
  if (claimed !== undefined) return `${provider}: 领取 ${claimed} 个`
  if (result.message !== undefined) return `${provider}: ${result.message}`
  return `${provider}: ${JSON.stringify(result)}`
}

// ── 登录（照 OFM：account.create + login.poll）────────────────────────────────

/**
 * 发起登录并开始轮询。
 *
 * @param {object} channel
 */
async function startLogin(channel) {
  const provider = channel.provider
  try {
    const session = await api('/api/admin/login/start', { post: true, body: { provider } })
    // 有授权链接就打开它。被浏览器拦截时页面上的提示条会给出可点链接。
    if (typeof session.loginUrl === 'string' && session.loginUrl !== '') {
      try { window.open(session.loginUrl, '_blank', 'noopener') } catch { /* 提示条会兜底 */ }
    }
    showLoginBar(provider, session)
    const startedAt = Date.now()
    const timer = setInterval(() => void pollOnce(provider, session.accountId, startedAt), LOGIN_POLL_MS)
    loginSessions.set(provider, { ...session, startedAt, timer })
    // 让「添加账号」按钮变成「登录中…」。只刷这一个渠道——登录是单渠道的事，
    // 全量刷新会让其余 12 张卡一起重建。
    await refreshChannel(provider)
  } catch (error) {
    flash(`${provider} 登录启动失败：${error.message}`, 'error')
  }
}

/** 在卡片里显示登录提示条（含可点的授权链接）。 */
function showLoginBar(provider, session) {
  const card = document.querySelector(`.channel[data-provider="${CSS.escape(provider)}"]`)
  if (card === null) return
  const bar = card.querySelector('.channel-login')
  if (bar === null) return
  bar.classList.remove('hidden')
  bar.innerHTML = ''
  const text = document.createElement('span')
  text.textContent = '等待授权…'
  bar.append(text)
  if (typeof session.loginUrl === 'string' && session.loginUrl !== '') {
    const link = document.createElement('a')
    link.href = session.loginUrl
    link.target = '_blank'
    link.rel = 'noopener'
    link.textContent = '打开授权页'
    bar.append(link)
  }
  const hint = document.createElement('span')
  hint.className = 'muted'
  hint.textContent = '完成后会自动完成，无需操作'
  bar.append(hint)
}

/** 轮询一次。 */
async function pollOnce(provider, accountId, startedAt) {
  const session = loginSessions.get(provider)
  if (session === undefined) return

  if (Date.now() - startedAt > LOGIN_TIMEOUT_MS) {
    clearInterval(session.timer)
    loginSessions.delete(provider)
    flash(`${provider} 登录链接已过期（10 分钟），请重新发起`, 'error')
    await refreshChannel(provider)
    return
  }

  try {
    const value = await api('/api/admin/login/poll', { post: true, body: { provider, accountId } })
    if (value.done !== true) return

    clearInterval(session.timer)
    loginSessions.delete(provider)
    if (value.success === false) {
      flash(`${provider} 登录失败：${value.error ?? '未知原因'}`, 'error')
      // 失败不改可用模型集合，只刷卡片
      await refreshChannel(provider)
    } else {
      flash(`${provider} 登录成功${value.login === undefined ? '' : `：${value.login}`}`)
      // 登录成功后这个渠道才有模型可选，左侧「加入模型」列表必须跟着变
      await refreshAfterAccountChange(provider)
    }
  } catch {
    // 一次轮询失败不代表登录失败——链接可能还在走。继续轮询。
  }
}

// ── 汇聚列表（分组）───────────────────────────────────────────────────────────
//
// 一个分组 = 一个对外的模型名（客户端填的 `model`），组内是会被轮询的多个底层模型。
// 界面按这个结构组织：每组一张卡，收起时显示摘要，展开后逐条管理成员。

/**
 * 正在展开的汇聚点：id → true。
 *
 * 与渠道卡的 `foldState` 同样的理由：任何一次 `refreshList()` 都会重建列表，
 * 界面状态必须活在 DOM 之外，否则点一下「停用」列表就全折叠回去。
 */
const openGroups = new Set()

/**
 * 重置服务级 API Key。
 *
 * 重置的是**所有汇聚点共用**的那把 key：所有客户端同时失效，都需要改。
 * 这比按汇聚点重置影响面大得多，所以确认文案必须说清楚。
 */
async function rotateServiceKey() {
  const ok = await confirmAction(
    '重置 API Key',
    '这把 key 是**所有汇聚点共用**的。重置后，所有已配置的客户端都会立刻收到 401，需要重新填 key。确定继续？',
    '重置',
  )
  if (!ok) return
  try {
    await api('/api/admin/list/rotate-service-key', { post: true })
    await refreshList()
    flash('API Key 已重置，客户端需要更新')
  } catch (error) {
    flash(error.message, 'error')
  }
}

/** 载入并渲染汇聚点列表。 */
async function loadList() {
  const data = await api('/api/admin/list')
  // 响应里已经带了 health，渲染时就直接用上了，不必再补一次 syncHealth
  renderConnectCard(data)
  renderAggregates(data.aggregates)
}

/**
 * 渲染顶部的**统一接入信息**。
 *
 * 所有汇聚点共用同一把 key、同一个地址——用户配客户端时只需要复制这三行：
 * BaseUrl、API Key、以及某个卡片的 ID（充当 `model`）。
 *
 * 之前是每张卡各显示一套，结果同一个地址、十几把 key 铺满屏幕，
 * 真正要填的那一个反而难找。
 *
 * @param {object} data - GET /api/admin/list 的返回
 */
function renderConnectCard(data) {
  const host = document.getElementById('connect-fields')
  if (host === null) return
  host.innerHTML = ''

  const base = `${window.location.origin}${data.baseUrl ?? '/v1'}`
  const key = data.apiKey ?? ''

  /*
   * 「重置 Key」跟着 API Key 那一行走。
   *
   * 它只作用于 key，放在这一行的行尾语义最清楚——独立成一行时，
   * 读者得先想「这个按钮是改什么的」。
   */
  const rotate = document.createElement('button')
  rotate.type = 'button'
  rotate.id = 'rotate-service-key'
  rotate.className = 'ghost small danger'
  rotate.textContent = '重置 Key'
  rotate.title = '生成新 key；所有汇聚点同时失效，所有客户端都要改'
  rotate.addEventListener('click', () => void rotateServiceKey())

  host.append(
    connectField('BaseUrl', base, '所有汇聚点共用这个地址，末尾的 /v1 要保留'),
    connectField('API Key', key, '所有汇聚点共用这把 key；重置后所有客户端都要改', true, rotate),
  )

  // 把「模型名」这一项也讲清楚：它才是区分汇聚点的东西
  const note = document.createElement('div')
  note.className = 'connect-hint'
  const ids = (data.aggregates ?? []).map(entry => entry.id)
  note.innerHTML = ids.length === 0
    ? '还没有汇聚点。下面「新建汇聚点」建一个，它的 ID 就是客户端要填的 <code>model</code>。'
    : `客户端里的 <code>model</code> 填这些之一：${ids
      .map(id => `<code>${escapeHtml(id)}</code>`)
      .join('、')}`
  host.append(note)
}

/**
 * 把最新的健康状态**就地**刷进已渲染的成员行。
 *
 * 为什么不直接 `loadList()` 重建：重建会换掉整个 DOM，用户的滚动位置、
 * 正在输入的内容、下拉框里已选中的模型全都会被打断。健康状态只是几个徽章
 * 的文案与颜色，patch 它们就够了。
 *
 * 「当前使用 / 已挡住」只会在代理真的接了一次请求后才变化，所以定时轮询即可。
 * 同时它也会更新那行「粘滞在 X 上」的说明文字。
 */
async function syncHealth() {
  let data
  try {
    data = await api('/api/admin/list')
  } catch {
    // 轮询失败不该在页面上弹错——它每 15 秒跑一次，网络抖动很正常
    return
  }

  for (const entry of data.aggregates ?? []) {
    const byKey = new Map(
      (entry.health ?? []).map(row => [`${row.provider}/${row.model}`, row]),
    )

    for (const row of document.querySelectorAll(
      `.member-row[data-aggregate-id="${CSS.escape(entry.id)}"]`,
    )) {
      const badge = row.querySelector('.health')
      if (badge !== null) applyHealthBadge(badge, byKey.get(row.dataset.memberKey))
    }

    // 同步「粘滞在 X 上」那句话
    const card = document.querySelector(`.group[data-aggregate-id="${CSS.escape(entry.id)}"]`)
    const hint = card?.querySelector('.group-hint')
    if (hint !== null && hint !== undefined) {
      hint.textContent = describeStickyHint(entry)
    }
  }
}

/**
 * 生成「当前粘滞在谁身上」的说明文字。
 *
 * @param {object} entry
 * @returns {string}
 */
function describeStickyHint(entry) {
  if (entry.strategy === 'sticky') {
    const active = (entry.health ?? []).find(row => row.active === true)
    return active
      ? `粘滞在 ${active.provider}/${active.model} 上，用完它的额度或被挡住才换；`
        + '被挡的成员到时间自动恢复，不需要人工干预。'
      : '粘滞策略：从第 1 个能用的开始，被额度或限流挡住才换下一个；到时间自动恢复。'
  }
  if (entry.strategy === 'ordered') {
    return '顺序策略：总是从第 1 个开始，失败才往下换。'
  }
  return '轮询策略：每个请求换一个成员。注意这会很快花光各家每日积分，'
    + '通常只适合测试，不适合日常使用。'
}

/** 渲染全部汇聚点。 */
function renderAggregates(aggregates) {
  const host = document.getElementById('entries')
  document.getElementById('entry-count').textContent = String(aggregates.length)
  host.innerHTML = ''
  if (aggregates.length === 0) {
    host.innerHTML = '<p class="empty">还没有汇聚点。上面填一个 ID 并选个模型，就能用了。</p>'
    return
  }
  for (const entry of aggregates) host.append(renderAggregateCard(entry))
}

/**
 * 渲染一个汇聚点卡片。
 *
 * 一个汇聚点 = 一个对外接入点，所以卡片必须首先回答「怎么连」：
 * BaseUrl、API Key、模型名（= 汇聚点 id）。这三样缺一样用户就配不出来。
 * 因此它们**常显**在摘要区，而不是藏进展开区。
 *
 * 展开区放成员列表（轮询池）。
 */
function renderAggregateCard(group) {
  const card = document.createElement('div')
  card.className = 'group'
  card.dataset.aggregateId = group.id
  if (group.enabled === false) card.classList.add('disabled')

  const activeMembers = group.members.filter(member => member.enabled !== false)
  const isOpen = openGroups.has(group.id)

  // ── 摘要行：折叠 + 名称/id + 成员数 + 操作 ──
  const head = document.createElement('div')
  head.className = 'group-head'

  const fold = document.createElement('button')
  fold.type = 'button'
  fold.className = 'fold-toggle'
  fold.setAttribute('aria-expanded', String(isOpen))
  const arrow = document.createElement('span')
  arrow.className = 'fold-arrow'
  arrow.textContent = isOpen ? '▼' : '▶'
  fold.append(arrow)

  /*
   * 主行显示**名称**，副行显示 **id**。
   *
   * 名称是人起的标签（「日常对话」「代码补全」），id 才是客户端要填的 model 名。
   * 两者混在一起时，用户很难一眼看出该复制哪个——所以名称大、id 小，
   * 且 id 用等宽字体 + 可点击复制。
   */
  const ident = document.createElement('div')
  ident.className = 'group-ident'

  const name = document.createElement('span')
  name.className = 'group-name'
  name.textContent = group.name ?? group.id
  name.title = '显示名称'
  if (group.enabled === false) name.classList.add('off')

  const id = document.createElement('code')
  id.className = 'group-id'
  id.textContent = group.id
  id.title = '客户端里填的 model 名（点击复制）'
  id.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(group.id)
      flash(`已复制 model id「${group.id}」`)
    } catch {
      flash('无法写入剪贴板，请手动选中复制', 'error')
    }
  })

  ident.append(name, id)

  const count = document.createElement('span')
  count.className = 'group-count'
  count.textContent = `${activeMembers.length}/${group.members.length} 个模型`
  count.title = '启用 / 总数的底层模型；轮询就在这些启用的模型之间进行'
  if (activeMembers.length === 0) count.classList.add('warn-text')

  const actions = document.createElement('div')
  actions.className = 'group-actions'

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'ghost small'
  toggle.textContent = group.enabled === false ? '启用' : '停用'
  toggle.addEventListener('click', async () => {
    try {
      await api('/api/admin/list/aggregate/update', {
        post: true,
        body: { id: group.id, enabled: group.enabled === false },
      })
      await refreshList()
    } catch (error) { flash(error.message, 'error') }
  })

  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'ghost small danger'
  remove.textContent = '删除'
  remove.addEventListener('click', async () => {
    const ok = await confirmAction(
      '删除汇聚点',
      `确定删除「${group.id}」？它的接入地址与 API Key 会立即失效（组内 ${group.members.length} 个模型都会一并移除）。`,
      '删除',
    )
    if (!ok) return
    try {
      await api('/api/admin/list/aggregate/remove', { post: true, body: { id: group.id } })
      openGroups.delete(group.id)
      await refreshList()
    } catch (error) { flash(error.message, 'error') }
  })

  actions.append(toggle, remove)
  head.append(fold, ident, count, actions)

  // ── 成员区 ──
  //
  // 接入信息（BaseUrl / API Key）不再逐卡显示：所有汇聚点共用同一套，
  // 统一显示在列表上方的 `#connect-card` 里。卡片上只需要让人看清
  // 「这个模型名叫什么」——那正是它们之间唯一的区别。
  const body = document.createElement('div')
  body.className = 'group-body'
  body.classList.toggle('hidden', !isOpen)
  body.append(...renderGroupBody(group))

  fold.addEventListener('click', () => {
    const open = body.classList.toggle('hidden') === false
    arrow.textContent = open ? '▼' : '▶'
    fold.setAttribute('aria-expanded', String(open))
    if (open) openGroups.add(group.id)
    else openGroups.delete(group.id)
  })

  card.append(head, body)
  return card
}

/**
 * 造一行「标签 + 值 + 复制按钮（+ 可选的行尾按钮）」。
 *
 * @param {string} label
 * @param {string} value
 * @param {string} title - 悬停说明
 * @param {boolean} [secret] - 值默认部分遮住
 * @param {HTMLElement} [extra] - 追加在「复制」之后的行尾按钮
 */
function connectField(label, value, title, secret = false, extra = null) {
  const row = document.createElement('div')
  row.className = 'connect-row'

  const tag = document.createElement('span')
  tag.className = 'connect-label'
  tag.textContent = label

  const text = document.createElement('code')
  text.className = 'connect-value'
  text.title = title
  // key 默认遮住中段：配置页可能被投屏或截图分享，完整 key 暴露在画面里没有必要
  const masked = secret && value.length > 16
    ? `${value.slice(0, 8)}…${value.slice(-6)}`
    : value
  text.textContent = masked
  let revealed = !secret
  if (secret) {
    text.classList.add('secret')
    text.addEventListener('click', () => {
      revealed = !revealed
      text.textContent = revealed ? value : masked
      text.classList.toggle('secret', !revealed)
    })
    text.title = `${title}（点击显示/隐藏）`
  }

  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'ghost small'
  copy.textContent = '复制'
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(value)
      flash(`已复制 ${label}`)
    } catch {
      // 剪贴板 API 在非 HTTPS/非 localhost 下不可用：退回到「全选让用户手动复制」
      revealed = true
      text.textContent = value
      text.classList.remove('secret')
      flash('无法直接写入剪贴板，已展开内容供手动复制', 'error')
    }
  })

  row.append(tag, text, copy)
  /*
   * 第 4 列：可选的「行尾操作」槽位（目前只有 API Key 那行放「重置 Key」）。
   *
   * 没有操作时也要塞一个空占位——否则 Grid 的第 4 列会塌掉，
   * 值框变宽，两行的框右边缘又错开了。空占位是个标签而不是
   * `display:none`，它必须实际占据那一列。
   */
  if (extra instanceof HTMLElement) {
    row.append(extra)
  } else {
    const slot = document.createElement('span')
    slot.className = 'connect-row-slot'
    slot.setAttribute('aria-hidden', 'true')
    row.append(slot)
  }
  return row
}

/** 渲染分组的展开区：成员列表 + 添加成员。 */
function renderGroupBody(group) {
  const parts = []

  if (group.members.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'channel-note'
    empty.textContent = '这个汇聚点还没有模型。从下面的下拉框选一个加进来。'
    parts.push(empty)
  } else {
    const list = document.createElement('div')
    list.className = 'member-list'
    group.members.forEach((member, index) => {
      list.append(renderMemberRow(group, member, index))
    })
    parts.push(list)

    const hint = document.createElement('p')
    // group-hint 是定时刷新的定位点：文案由 describeStickyHint 统一生成，
    // 否则「首次渲染」和「刷新后」会出现两种措辞
    hint.className = 'channel-note group-hint'
    hint.textContent = describeStickyHint(group)
    parts.push(hint)
  }

  // ── 轮询策略（属于这个汇聚点）──
  parts.push(renderPolicyRow(group))
  // 添加成员：复用页面上的「底层模型」下拉框？不行——那是给新建分组用的，
  // 这里要一个独立的下拉框，否则同时开两个组的展开区会互相覆盖。
  const adder = document.createElement('div')
  adder.className = 'group-adder'

  const select = document.createElement('select')
  select.className = 'member-select'
  select.dataset.groupId = group.id
  fillModelOptions(select, '选择要加入的模型…')
  adder.append(select)

  const add = document.createElement('button')
  add.type = 'button'
  add.className = 'small'
  add.textContent = '加入'
  add.addEventListener('click', async () => {
    const target = select.value
    if (target === '') { flash('请先选择一个模型', 'error'); return }
    const slash = target.indexOf('/')
    const provider = target.slice(0, slash)
    const model = target.slice(slash + 1)
    add.disabled = true
    try {
      await api('/api/admin/list/member', {
        post: true,
        body: { aggregateId: group.id, provider, model },
      })
      openGroups.add(group.id)
      await refreshList()
      flash(`已把 ${provider}/${model} 加入「${group.id}」`)
    } catch (error) {
      flash(error.message, 'error')
    } finally {
      add.disabled = false
    }
  })
  adder.append(add)
  parts.push(adder)

  return parts
}

/**
 * 渲染一个汇聚点的轮询策略控件。
 *
 * 策略属于**这个**汇聚点，所以控件在它的展开区里，改完只影响它。
 *
 * 默认是「粘滞」：固定在当前能用的成员上，只有它被额度/限流挡住时才换——
 * 这是针对「每个白嫖账号每天只有固定积分」这个现实的正确语义。
 * 每请求轮换（round-robin）会迅速花光各家额度，反而谁也用不好。
 *
 * @param {object} group
 */
function renderPolicyRow(group) {
  const row = document.createElement('div')
  row.className = 'policy-row'

  const label = document.createElement('span')
  label.className = 'policy-label'
  label.textContent = '切换策略'
  label.title = '只影响这个汇聚点，与其它汇聚点无关'

  const strategy = document.createElement('select')
  strategy.className = 'policy-select'
  for (const [value, text] of [
    ['sticky', '粘滞（固定当前能用的，被挡住才换）'],
    ['ordered', '顺序（总从第 1 个开始，失败才换）'],
    ['round-robin', '轮询（每请求换一个，会花光各家额度）'],
  ]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = text
    strategy.append(option)
  }
  strategy.value = group.strategy ?? 'sticky'

  // 恢复窗口：被挡的成员多久后自动重新可用
  const hours = document.createElement('input')
  hours.type = 'number'
  hours.min = '1'
  hours.max = '720'
  hours.placeholder = '天'
  hours.className = 'policy-attempts'
  hours.title = '留空 = 到下一个零点恢复（积分按天重置）；填数字 = N 小时后恢复'
  const configured = group.failover?.hours
  hours.value = Number.isFinite(configured) ? String(configured) : ''

  const hoursLabel = document.createElement('span')
  hoursLabel.className = 'policy-unit'
  hoursLabel.textContent = '小时后恢复'

  const attempts = document.createElement('input')
  attempts.type = 'number'
  attempts.min = '1'
  attempts.max = '10'
  attempts.className = 'policy-attempts'
  attempts.title = '一次请求最多试几个成员'
  attempts.value = String(group.maxAttempts ?? 3)

  const attemptsUnit = document.createElement('span')
  attemptsUnit.className = 'policy-unit'
  attemptsUnit.textContent = '次'

  const save = document.createElement('button')
  save.type = 'button'
  save.className = 'ghost small'
  save.textContent = '保存'
  save.addEventListener('click', async () => {
    save.disabled = true
    try {
      const body = {
        id: group.id,
        strategy: strategy.value,
        maxAttempts: Number(attempts.value),
      }
      // 恢复窗口：填了就按小时，留空则清成「按天」
      body.hours = hours.value === '' ? 0 : Number(hours.value)
      await api('/api/admin/list/policy', { post: true, body })
      openGroups.add(group.id)
      await refreshList()
      flash(`「${group.id}」的切换策略已保存`)
    } catch (error) {
      flash(error.message, 'error')
    } finally {
      save.disabled = false
    }
  })

  row.append(label, strategy, attempts, attemptsUnit, hours, hoursLabel, save)
  return row
}

/**
 * 把一个成员的健康状态写进徽章。
 *
 * 抽成函数是为了让「首次渲染」和「定时刷新」走同一套文案与颜色——
 * 两处各写一遍的话，刷新后出现「已挡住 60 分」和「已挡住 59 分」两种措辞
 * 只是时间问题。
 *
 * @param {HTMLElement} badge
 * @param {object|undefined} health
 */
function applyHealthBadge(badge, health) {
  if (health?.active === true) {
    badge.className = 'health active'
    badge.textContent = '当前使用'
    badge.title = '粘滞在它上面：直到被额度/限流挡住才会换'
    return
  }
  if (health?.blocked === true) {
    const until = health.blockedUntil
    const left = Math.max(0, Math.ceil((until - Date.now()) / 60000))
    badge.className = 'health blocked'
    badge.textContent = `已挡住 ${left} 分`
    badge.title = `原因 ${health.blockedKind ?? 'unknown'}；将在 ${new Date(until).toLocaleString('zh-CN')} 自动恢复`
    return
  }
  badge.className = 'health ready'
  badge.textContent = '待用'
  badge.title = '已启用，当前没有被使用，也没被挡住'
}

/**
 * 渲染一个成员行：序号 + 名字 + 健康状态 + 启停/上移/移除。
 *
 * 健康状态直接展示代理的运行时选择：谁当前固定在用、谁被挡住了、多久恢复。
 * 这对「粘滞 + 故障切换」是必需的——没有它，用户无法判断为什么突然换成了
 * 另一家，也无法预知被挡的那家什么时候能恢复。
 */
function renderMemberRow(group, member, index) {
  const row = document.createElement('div')
  row.className = 'member-row'
  // 定时刷新时靠这两个属性把 DOM 行和健康数据对上，不必重建卡片
  row.dataset.memberKey = `${member.provider}/${member.model}`
  row.dataset.aggregateId = group.id
  if (member.enabled === false) row.classList.add('off')

  const order = document.createElement('span')
  order.className = 'member-order'
  order.textContent = String(index + 1)
  order.title = `优先级第 ${index + 1} 位`

  const name = document.createElement('span')
  name.className = 'member-name'
  name.textContent = `${member.provider} / ${member.model}`
  name.title = member.name === undefined
    ? `${member.provider}/${member.model}`
    : `${member.name}（${member.provider}/${member.model}）`

  // ── 健康状态 ──
  const health = (group.health ?? []).find(
    item => item.provider === member.provider && item.model === member.model,
  )
  const badge = document.createElement('span')
  badge.className = 'health'
  applyHealthBadge(badge, health)

  const acts = document.createElement('div')
  acts.className = 'member-acts'

  // 上移：只对非首位出现，避免空按钮占位
  if (index > 0) {
    const up = document.createElement('button')
    up.type = 'button'
    up.className = 'ghost small'
    up.textContent = '↑'
    up.title = '上移一位（更优先被轮询）'
    up.addEventListener('click', async () => {
      try {
        await api('/api/admin/list/member/move', {
          post: true,
          body: { aggregateId: group.id, from: index, to: index - 1 },
        })
        openGroups.add(group.id)
        await refreshList()
      } catch (error) { flash(error.message, 'error') }
    })
    acts.append(up)
  }

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'ghost small'
  toggle.textContent = member.enabled === false ? '启用' : '停用'
  toggle.addEventListener('click', async () => {
    try {
      await api('/api/admin/list/member/update', {
        post: true,
        body: {
          groupId: group.id,
          provider: member.provider,
          model: member.model,
          enabled: member.enabled === false,
        },
      })
      openGroups.add(group.id)
      await refreshList()
    } catch (error) { flash(error.message, 'error') }
  })

  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'ghost small danger'
  remove.textContent = '移除'
  remove.addEventListener('click', async () => {
    try {
      await api('/api/admin/list/member/remove', {
        post: true,
        body: { aggregateId: group.id, provider: member.provider, model: member.model },
      })
      openGroups.add(group.id)
      await refreshList()
    } catch (error) { flash(error.message, 'error') }
  })

  acts.append(toggle, remove)
  row.append(order, name, badge, acts)
  return row
}

/**
 * 把可选模型填进一个 select。
 *
 * 抽成函数是因为有两处要用：新建分组的下拉框、每个分组展开区里的「加入成员」下拉框。
 * 后者是**每个分组各自一个**——共用同一个会让同时展开的两个组互相覆盖选择。
 *
 * @param {HTMLSelectElement} select
 * @param {string} placeholder
 */
async function fillModelOptions(select, placeholder) {
  try {
    const models = await api('/api/admin/models')
    select.innerHTML = ''
    if (models.length === 0) {
      select.innerHTML = '<option value="">（没有可用模型，先去右侧登录账号）</option>'
      return
    }
    const head = document.createElement('option')
    head.value = ''
    head.textContent = `${placeholder}（${models.length} 个可用）`
    select.append(head)
    for (const model of models) {
      const option = document.createElement('option')
      option.value = `${model.provider}/${model.model}`
      option.textContent = `${model.provider} / ${model.name}${model.vision ? ' · 视觉' : ''}`
      select.append(option)
    }
  } catch (error) {
    select.innerHTML = `<option value="">载入失败：${escapeHtml(error.message)}</option>`
  }
}

/** 载入「新建分组」用的下拉框。 */
async function loadModelOptions() {
  await fillModelOptions(document.getElementById('new-model'), '选择第一个模型')
}

/**
 * 重新填充页面上**所有**模型下拉框，尽量保住用户已选中的值。
 *
 * 为什么需要它：右侧「白嫖渠道」里开关一个模型之后，`/api/admin/models` 的结果
 * 就变了（被关掉的模型不再可选），但左侧那些下拉框还是旧的——用户会看到
 * 「76 个可用」而实际只有一个渠道开着。刷新右侧时顺手把它们也刷一遍。
 *
 * 保留选中值：用户可能正在挑模型，开关另一个渠道的模型不该把他挑好的清掉。
 */
async function refreshModelOptions() {
  const selects = [
    document.getElementById('new-model'),
    ...document.querySelectorAll('.member-select'),
  ].filter(select => select !== null && select !== undefined)

  await Promise.all(selects.map(async select => {
    const placeholder = select.id === 'new-model'
      ? '选择第一个模型'
      : '选择要加入的模型…'
    const previous = select.value
    await fillModelOptions(select, placeholder)
    // 选项里还有它就还原，没有就退回占位项
    if (previous !== '' && [...select.options].some(option => option.value === previous)) {
      select.value = previous
    }
  }))
}

/**
 * 新建一个分组。
 *
 * 界面上的语义是「起一个客户端要填的名字，并给它挑第一个模型」——
 * 更多模型在分组的展开区里加。这和 CLI 的 `add <id> <provider/model>` 一致。
 */
async function addEntry() {
  const id = document.getElementById('new-id').value.trim()
  const name = document.getElementById('new-name').value.trim()
  const target = document.getElementById('new-model').value
  const hint = document.getElementById('add-hint')
  if (id === '') { hint.textContent = '请填一个 ID'; return }
  if (target === '') { hint.textContent = '请选一个底层模型'; return }
  const slash = target.indexOf('/')
  const provider = target.slice(0, slash)
  const model = target.slice(slash + 1)
  try {
    await api('/api/admin/list/aggregate', {
      post: true,
      // name 留空就让后端用 id 顶上（normalizeAggregates 会补）
      body: { id, ...(name === '' ? {} : { name }), members: [{ provider, model, enabled: true }] },
    })
    document.getElementById('new-id').value = ''
    document.getElementById('new-name').value = ''
    document.getElementById('new-model').value = ''
    hint.textContent = ''
    openGroups.add(id)
    await refreshList()
    flash(`已创建汇聚点「${name === '' ? id : name}」，展开它可以把更多模型加进来`)
  } catch (error) {
    hint.textContent = error.message
    flash(error.message, 'error')
  }
}

async function refreshList() {
  await loadList()
  await refreshModelOptions()
}

// ── 启动 ──────────────────────────────────────────────────────────────────────

/** 健康状态轮询间隔。 */
const HEALTH_POLL_MS = 15_000

/**
 * 启动。
 *
 * 除了首次载入，还开一个**健康状态轮询**：汇聚点的「当前使用 / 已挡住 N 分」
 * 是服务端的运行时状态，只会在代理真的接了请求之后才变。不轮询的话，
 * 页面会一直显示打开时的快照——用户从别的客户端用了几次，回来看到的还是旧状态，
 * 于是以为「状态不会自动更新」。
 *
 * 用 `syncHealth()` 而不是重新 `loadList()`：只 patch 徽章与说明文字，
 * 不动 DOM 结构，用户的滚动位置、正在输入的内容、下拉框选中值都不受影响。
 */
async function boot() {
  document.getElementById('add-entry').addEventListener('click', () => void addEntry())
  bindCheckin()

  // 顶栏/环境条的尺寸变化都要重算两栏高度；窗口缩放同理。
  window.addEventListener('resize', syncLayoutHeight)

  await refresh()

  // 定时轮询：标签页不可见时跳过，别在后台白耗请求
  setInterval(() => {
    if (document.visibilityState === 'visible') void syncHealth()
  }, HEALTH_POLL_MS)

  // 切回标签页时立刻对齐一次，不用等下一个 15 秒
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void syncHealth()
  })
}

/** 载入所有数据。 */
// ── 每日签到 ──────────────────────────────────────────────────────────────────
//
// 白嫖渠道的额度每天发一次，不领就作废。这里提供两件事：
//   - 一键把所有**支持签到**的渠道领一遍
//   - 「每日自动签到」开关（服务端按「今天跑过没有」决定是否自动跑）
//
// 状态文案必须能解释「为什么只跑了 8 个」——有些不支持签到，把数字说清楚
// 比让用户去猜要好。

/**
 * 把「服务端没有这个接口」翻译成可操作的提示。
 *
 * 这类失败几乎总是同一个原因：**浏览器加载了磁盘上最新的 `app.js`，
 * 而 Node 进程里还是启动时加载的旧 `lib/*.js`**。静态文件每请求都重读，
 * 后端代码却要重启才生效——于是页面比服务端「新」，调用一个新接口就 404。
 *
 * 原始错误 `no admin route for GET /api/admin/checkin` 完全看不出这一点，
 * 用户只会以为功能坏了。这里补一句「重启服务」。
 *
 * @param {unknown} error
 * @returns {string}
 */
function explainApiError(error) {
  const message = String(error?.message ?? error)
  if (/no admin route for/i.test(message)) {
    return '服务端代码是旧版本（缺这个接口），重启服务即可生效'
  }
  return message
}

/** 载入签到状态并渲染。 */
async function loadCheckin() {
  try {
    const data = await api('/api/admin/checkin')
    renderCheckin(data)
    return data
  } catch (error) {
    const status = document.getElementById('checkin-status')
    const message = explainApiError(error)
    if (status !== null) {
      status.textContent = message
      // 「服务端是旧的」是运维问题，用警告色而不是普通错误色
      status.className = /重启服务/.test(message) ? 'checkin-status pending' : 'checkin-status off'
    }
    // 服务端缺接口时把「一键签到」也禁掉，点了只会再报一次同样的错
    const run = document.getElementById('checkin-run')
    if (run !== null && /重启服务/.test(message)) run.disabled = true
    return null
  }
}

/**
 * 渲染签到栏。
 *
 * @param {object} data - GET /api/admin/checkin 的返回
 */
function renderCheckin(data) {
  const auto = document.getElementById('checkin-auto')
  const status = document.getElementById('checkin-status')
  const result = document.getElementById('checkin-result')
  const run = document.getElementById('checkin-run')

  if (auto !== null) auto.checked = data.enabled !== false
  // 读取成功说明服务端有接口：把上一次因「旧版本」禁用的按钮恢复
  if (run !== null) run.disabled = false

  if (status !== null) {
    if (data.enabled === false) {
      status.textContent = '自动签到已关闭'
      status.className = 'checkin-status off'
    } else if (data.ranToday === true) {
      status.textContent = '今日已签到'
      status.className = 'checkin-status ok'
    } else {
      status.textContent = '今日尚未签到'
      status.className = 'checkin-status pending'
    }
  }

  if (result === null) return
  const last = data.lastResult
  if (last === null || last === undefined) {
    result.textContent = '还没有签到记录'
    return
  }

  const summary = last.summary ?? {}
  const unsupported = (data.unsupported ?? []).length
  const parts = [
    `${summary.ok ?? 0}/${summary.supported ?? 0} 个渠道`,
    `今天已领 ${summary.accountsCovered ?? 0} 个账号`,
  ]
  if ((summary.credits ?? 0) > 0) parts.push(`本次共 ${summary.credits} 积分`)
  if ((summary.failed ?? 0) > 0) parts.push(`${summary.failed} 个渠道失败`)
  if (unsupported > 0) parts.push(`${unsupported} 个渠道不支持签到`)
  result.textContent = `上次结果：${parts.join('，')}`
  result.title = last.providers
    ?.map(row => (row.ok
      ? `${row.provider}: 今天已领 ${row.coversToday}`
      : `${row.provider}: 失败 ${row.error ?? ''}`))
    .join('\n') ?? ''
}

/** 一键签到全部。 */
async function runCheckinAll() {
  const btn = document.getElementById('checkin-run')
  const status = document.getElementById('checkin-status')
  if (btn !== null) {
    btn.disabled = true
    btn.textContent = '签到中…'
  }
  if (status !== null) status.textContent = '正在签到…'
  try {
    const result = await api('/api/admin/checkin/run', { post: true })
    // 签到会改积分与「今日已领」，所以渠道卡也要重刷
    await loadChannels({ silent: true })
    await loadCheckin()
    const summary = result?.summary ?? {}
    flash(
      `签到完成：${summary.ok ?? 0}/${summary.supported ?? 0} 个渠道，`
      + `今天已领 ${summary.accountsCovered ?? 0} 个账号`,
    )
  } catch (error) {
    flash(`签到失败：${explainApiError(error)}`, 'error')
    await loadCheckin()
  } finally {
    if (btn !== null) {
      btn.disabled = false
      btn.textContent = '一键签到全部'
    }
  }
}

/** 绑定签到栏的事件。 */
function bindCheckin() {
  const auto = document.getElementById('checkin-auto')
  auto?.addEventListener('change', async () => {
    const want = auto.checked
    try {
      await api('/api/admin/checkin', { post: true, body: { enabled: want } })
      flash(want ? '已开启每日自动签到' : '已关闭每日自动签到')
      await loadCheckin()
    } catch (error) {
      auto.checked = !want
      flash(error.message, 'error')
    }
  })

  document.getElementById('checkin-run')?.addEventListener('click', () => void runCheckinAll())
}

async function refresh() {
  try {
    const overview = await api('/api/admin/overview')
    // 这几个字段都带兜底：后端结构随版本变过（entries → groups → aggregates），
    // 一个字段对不上就让整个页面报错，代价远大于这里多写几个 `??`。
    const loggedIn = overview.loggedIn?.length ?? 0
    const modelCount = overview.models ?? 0
    const aggregateCount = overview.list?.aggregates?.length ?? 0
    document.getElementById('status').textContent =
      `${loggedIn} 家已登录 · ${modelCount} 个模型 · ${aggregateCount} 个汇聚点`
    document.getElementById('status').className = 'status ok'
    renderEnvBar(overview)
    // 三件事并行载入：串行会让右边等左边读完，首屏明显更慢。
    // 各自挂错误处理，一边失败不影响另一边。
    await Promise.all([
      loadChannels().catch(error => {
        document.getElementById('channels').innerHTML =
          `<p class="empty error">${escapeHtml(error.message)}</p>`
      }),
      refreshList().catch(error => {
        document.getElementById('entries').innerHTML =
          `<p class="empty error">${escapeHtml(error.message)}</p>`
      }),
      loadCheckin(),
    ])
    // 环境条可能刚被显示出来，此时才知道真实高度
    syncLayoutHeight()
  } catch (error) {
    document.getElementById('status').textContent = error.message
    document.getElementById('status').className = 'status error'
    const bar = document.getElementById('env-bar')
    bar.classList.remove('hidden')
    bar.className = 'env-bar error'
    bar.innerHTML = `<div class="env-problem">⚠ ${escapeHtml(error.message)}</div>`
      + '<div class="env-path">确认服务在运行，并且数据目录与启动时一致。</div>'
    syncLayoutHeight()
  }
}

void boot()

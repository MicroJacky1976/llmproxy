/**
 * 渠道元信息：与 dsh-our-free-model 的 `CHANNEL_PROVIDERS` 对齐。
 *
 * 每一项提供页面渲染所需的三样东西：中文名、厂商、主色（`accent`）。
 *
 * ## 为什么这张表是必要的
 *
 * pack 只给路由 id（`codearts`、`qodercn`…）。直接把这些 id 印在界面上有两个问题：
 * 用户看不懂 `qodercn` 和 `qoder` 的区别，而 OFM 用「Qoder 中国版」和「Qoder」
 * 加上各自的厂商标注。另外主色是每张卡的视觉身份——OFM 用它做顶部高光条与 logo 渐变。
 *
 * 数据从 `client.js` 的 `CHANNEL_PROVIDERS` 逐项抄出，不是猜的。
 *
 * @module lib/channels.js
 */

/**
 * 13 个渠道的展示信息。
 *
 * `login` 字段记录该渠道的登录方式，用于界面上给一句提示：
 * - `browser`      —— 打开授权页，完成即回
 * - `browser+sms`  —— 授权页里可能需要短信验证码
 */
export const CHANNEL_PROVIDERS = Object.freeze([
  { id: 'codearts', name: 'CodeArts', org: '华为云', accent: '#C7000B', note: 'DeepSeek · GLM · openPangu，每日免费额度', login: 'browser' },
  { id: 'buddy', name: 'CodeBuddy 国内版', org: '腾讯 · copilot.tencent.com', accent: '#0A7AFF', note: 'CodeBuddy 同一端点：DeepSeek · Kimi · GLM 免费线，每日积分', login: 'browser' },
  { id: 'workbuddy', name: 'WorkBuddy 国际版', org: '腾讯 · workbuddy.ai', accent: '#0B63CE', note: '国际版端点：独立账号与积分体系', login: 'browser' },
  { id: 'lobsterai', name: 'LobsterAI', org: '有道', accent: '#FF6A00', note: '龙虾 · 每日签到积分', login: 'browser' },
  { id: 'qoder', name: 'Qoder', org: '阿里系', accent: '#615CED', note: '每日 100 Credits，加密推理端点', login: 'browser' },
  { id: 'qodercn', name: 'Qoder 中国版', org: '阿里系', accent: '#7A6CF0', note: '中国版端点与模型池', login: 'browser' },
  { id: 'trae', name: 'TRAE', org: '字节', accent: '#00BFA6', note: '手机号登录', login: 'browser' },
  { id: 'cline', name: 'Cline', org: 'Cline', accent: '#5B5BD6', note: 'Cline 账号免费额度', login: 'browser' },
  { id: 'loomy', name: 'Loomy', org: '讯飞', accent: '#2F6BFF', note: '微信扫码，或短信验证码备用', login: 'browser+sms' },
  { id: 'raccoon', name: 'Raccoon', org: '商汤', accent: '#00A6A6', note: '手机号登录', login: 'browser' },
  { id: 'minimax', name: 'MiniMax Code', org: 'MiniMax', accent: '#E4007F', note: '设备码 + PKCE，每日签到', login: 'browser' },
  { id: 'zcode', name: 'ZCode', org: '智谱', accent: '#3B6EF6', note: '浏览器登录（需本机可开浏览器）', login: 'browser' },
  { id: 'gemini', name: 'Gemini', org: 'Google Code Assist', accent: '#4285F4', note: '本地回调 OAuth 免费线', login: 'browser' },
])

/** 按 id 建索引。 */
const BY_ID = new Map(CHANNEL_PROVIDERS.map(entry => [entry.id, entry]))

/**
 * 取一个渠道的展示信息。
 *
 * 未知路由（pack 升级后新增的渠道）回退到「id 当名字、无主色」，
 * 而不是让它从界面上消失——宁可显示得丑一点，也不要静默隐藏一个能用的渠道。
 *
 * @param {string} provider
 * @returns {{id: string, name: string, org: string, accent: string, note: string, login: string}}
 */
export function channelMeta(provider) {
  const known = BY_ID.get(provider)
  if (known !== undefined) return known
  return {
    id: provider,
    name: provider,
    org: '',
    // 兜底主色用中性灰蓝，与任何配色都不冲突。
    accent: '#6b7280',
    note: '',
    login: 'browser',
  }
}

/**
 * 把渠道信息合并进一个状态行（供 admin API 使用）。
 *
 * @param {object} row - `shapeChannelStatus` 的输出项
 * @returns {object}
 */
export function withChannelMeta(row) {
  const meta = channelMeta(row.provider)
  return {
    ...row,
    name: meta.name,
    org: meta.org,
    accent: meta.accent,
    note: meta.note,
    login: meta.login,
    /** 首字母/首两字，用于 logo 文字。 */
    initials: initialsOf(meta.name),
  }
}

/**
 * 生成 logo 上的字母。
 *
 * OFM 的 logo 是渐变方块 + 字母。规则：
 * - 含中文 → 取第一个汉字（「Qoder 中国版」→「中」比「Q中」更像一个汉字标识）
 * - 多个英文词 → 每个词首字母（`MiniMax Code` → `MC`）
 * - 单个英文词且是驼峰 → 取驼峰首字母（`CodeArts` → `CA`，而不是 `CO`）
 * - 单个短词 → 前两个字母（`TRAE` → `TR`）
 *
 * @param {string} name
 * @returns {string}
 */
export function initialsOf(name) {
  const text = String(name ?? '').trim()
  if (text === '') return '?'

  const words = text.split(/[\s\-_.]+/).filter(word => word !== '')
  const latin = words.filter(word => /[A-Za-z]/.test(word))
  const chineseWords = words.filter(word => /[\u4e00-\u9fa5]/.test(word))

  // 一个英文词 + 一个中文词 → 用「英文首字母 + 中文首字」。
  //
  // 这条规则是为 `Qoder` vs `Qoder 中国版` 这类同族渠道定的：只取英文会撞成
  // 两个 `QO`，而中文后缀恰好是唯一能区分它们的信息，所以取「Q中」。
  if (latin.length === 1 && chineseWords.length >= 1) {
    const chinese = /[\u4e00-\u9fa5]/.exec(chineseWords[0])
    return (latin[0][0] + (chinese === null ? '' : chinese[0])).toUpperCase()
  }

  if (latin.length >= 2) return (latin[0][0] + latin[1][0]).toUpperCase()
  if (latin.length === 1) {
    const word = latin[0]
    const capitals = [...word].filter(char => char >= 'A' && char <= 'Z')
    if (capitals.length >= 2) return (capitals[0] + capitals[1]).toUpperCase()
    return word.slice(0, 2).toUpperCase()
  }

  const chinese = /[\u4e00-\u9fa5]/.exec(text)
  return chinese === null ? text.slice(0, 2).toUpperCase() : chinese[0]
}

/**
 * 用**真实的旧后端**验证前端的选取逻辑。
 *
 * 背景：18900 上跑的服务不认 `?provider=` 参数，会返回全部 13 个渠道。
 * 第一版前端写 `channel[0]`，于是刷新任意渠道都取到 buddy（字母序第一），
 * 目标卡片被替换成「CodeBuddy 国内版」——点几次就出现几张。
 *
 * 这个脚本打真实的 18900，把响应交给修复后的选取逻辑，断言拿到的是目标渠道。
 *
 *   node scripts/verify-provider-pick.mjs
 */

const BASE = process.env.LLMPROXY_BASE ?? 'http://127.0.0.1:18900'
const KEY = process.env.LLMPROXY_KEY ?? ''

/**
 * 复刻 app.js `refreshChannel` 里的选取逻辑。
 *
 * @param {any} response - 后端返回（可能是数组或单个对象）
 * @param {string} provider - 目标渠道
 * @returns {object|undefined}
 */
function pickProvider(response, provider) {
  const rows = Array.isArray(response) ? response : [response]
  return rows.find(entry => entry?.provider === provider)
}

async function fetchChannels(provider) {
  const url = provider === null
    ? `${BASE}/api/admin/channels`
    : `${BASE}/api/admin/channels?provider=${encodeURIComponent(provider)}`
  const response = await fetch(url, { headers: { Authorization: `Bearer ${KEY}` } })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const payload = await response.json()
  if (payload.ok === false) throw new Error(payload.error?.message ?? 'request failed')
  return payload.data
}

const targets = ['cline', 'trae', 'lobsterai', 'raccoon']
let failed = 0

for (const provider of targets) {
  let rows
  try {
    rows = await fetchChannels(provider)
  } catch (error) {
    console.log(`  ${provider}: 请求失败 — ${error.message}`)
    failed += 1
    continue
  }

  const list = Array.isArray(rows) ? rows : [rows]
  const picked = pickProvider(rows, provider)
  const backendIgnoresParam = list.length > 1

  const status = picked === undefined
    ? '✗ 没找到'
    : picked.name === list[0]?.name && provider !== list[0]?.provider
      ? `✗ 取成了 ${picked.provider}`
      : '✓'

  if (status !== '✓') failed += 1

  console.log(
    `  ${provider.padEnd(11)} ${status}  `
    + `响应 ${list.length} 条${backendIgnoresParam ? '（旧后端，忽略 ?provider=）' : ''}  `
    + `→ 选中 ${picked === undefined ? '无' : `${picked.provider}/${picked.name}`}  `
    + `（盲取[0]会拿到 ${list[0]?.provider}/${list[0]?.name}）`,
  )
}

console.log('')
if (failed === 0) {
  console.log('PASS: 无论后端是否支持 ?provider=，都能挑出目标渠道')
} else {
  console.log(`FAIL: ${failed} 个渠道没挑对`)
  process.exitCode = 1
}

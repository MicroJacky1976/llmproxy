/**
 * 启动前检查：数据是否就位、端口是否可用。
 *
 * 刻意**不**打印任何凭据内容——只报条数与就绪状态。
 * （教训：曾用一行 PowerShell 把 credentials.json 整个打印进会话，
 * 里面是 17 个账号的真实令牌。这个脚本存在的部分原因就是让这种事
 * 有一个安全的默认做法可用。）
 *
 *   node scripts/preflight.mjs
 */

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'

const dataDir = process.env.LLMPROXY_DATA ?? path.join(os.homedir(), '.llmproxy')

/** 读一个 JSON 文件的顶层键数量，不暴露内容。 */
function countOf(file, pick) {
  try {
    return pick(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return `读取失败（${error?.code ?? error?.message}）`
  }
}

/** 探测端口是否空闲。 */
function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen(port, '127.0.0.1')
  })
}

const checks = []

const credentials = countOf(path.join(dataDir, 'credentials.json'), value => {
  return typeof value === 'object' && value !== null ? Object.keys(value).length : 0
})
checks.push({
  name: '凭据',
  ok: typeof credentials === 'number' && credentials > 0,
  detail: credentials === null
    ? `未导入 —— 先跑 node bin/llmproxy.mjs import-credentials --write`
    : `${credentials} 条`,
})

const accounts = countOf(path.join(dataDir, 'channel-pack', 'channel-pack', 'state.json'), value => {
  return Array.isArray(value?.accounts) ? value.accounts.length : 0
})
checks.push({
  name: '账号索引',
  ok: typeof accounts === 'number' && accounts > 0,
  detail: accounts === null
    ? '缺失 —— 首次 serve 会创建，但需要先导入凭据'
    : `${accounts} 个账号`,
})

const settings = countOf(path.join(dataDir, 'settings.json'), value => {
  return Array.isArray(value?.entries) ? value.entries.length : 0
})
checks.push({
  name: '模型列表',
  ok: typeof settings === 'number' && settings > 0,
  detail: settings === null
    ? '未配置 —— 打开配置页添加，或 node bin/llmproxy.mjs add <id> <provider/model>'
    : `${settings} 条`,
})

const proxyPort = Number(process.env.LLMPROXY_PORT ?? 18900)
checks.push({
  name: `端口 ${proxyPort}`,
  ok: await portFree(proxyPort),
  detail: (await portFree(proxyPort)) ? '空闲' : '被占用 —— 服务会启动失败，用 --port 换一个',
})

const gatewayPort = 18326
checks.push({
  name: `端口 ${gatewayPort}`,
  ok: await portFree(gatewayPort),
  detail: (await portFree(gatewayPort)) ? '空闲（渠道包内置网关）' : '被占用（DSH 可能开着；代理本身不受影响）',
})

console.log(`数据目录  ${dataDir}\n`)
let blocking = 0
for (const check of checks) {
  const mark = check.ok ? '✓' : '✗'
  console.log(`  ${mark} ${check.name.padEnd(12)} ${check.detail}`)
  if (!check.ok) blocking += 1
}
console.log('')
if (blocking === 0) {
  console.log('就绪。启动： node bin/llmproxy.mjs serve')
} else {
  console.log(`${blocking} 项未就绪，见上。`)
  process.exitCode = 1
}

#!/usr/bin/env node
/**
 * llmproxy —— 白嫖模型汇聚代理的 CLI。
 *
 * 用法：
 *
 *   node bin/llmproxy.mjs serve                起代理（含配置页）
 *   node bin/llmproxy.mjs serve --port 8200
 *   node bin/llmproxy.mjs status               渠道与列表状态
 *   node bin/llmproxy.mjs key                  显示当前 API key
 *   node bin/llmproxy.mjs key --rotate          轮换
 *   node bin/llmproxy.mjs import-credentials    从 DSH 导入已登录账号
 *   node bin/llmproxy.mjs list                  列出汇聚列表
 *   node bin/llmproxy.mjs add <id> <provider/model>
 *   node bin/llmproxy.mjs rm <id>
 *   node bin/llmproxy.mjs ask "你好"            不经 HTTP 直接问一句
 *
 * 配置的日常管理请用配置页（`serve` 后打开 http://127.0.0.1:18900/）；
 * 这里的 list/add/rm 是给脚本与无浏览器环境用的。
 *
 * 环境变量：
 *   LLMPROXY_DATA       数据目录（默认 ~/.llmproxy）
 *   LLMPROXY_PORT       监听端口（默认 18900）
 *   LLMPROXY_HOST       监听地址（默认 127.0.0.1）
 *   LLMPROXY_API_KEY    固定 key（省略则用数据目录里的 api-key）
 *   LOG_LEVEL           info | error | debug
 */

import path from 'node:path'
import process from 'node:process'
import { ChannelRuntime, EXPECTED_ROUTES } from '../lib/runtime.js'
import { SettingsStore } from '../lib/settings.js'
import { AggregateTable, runPoller, STRATEGIES } from '../lib/poller.js'
import { CheckinStore, runCheckin, startCheckinScheduler } from '../lib/checkin.js'
import { claimableProviders } from '../lib/channel-rpc.js'
import { createProxyServer } from '../lib/server.js'
import { createAdminRoutes } from '../lib/admin.js'
import { createLogger } from '../shim/cordis.js'
import { hostOf, pathsOf as pathsFromConfig, portOf } from '../lib/config.js'

/** 解析 `--name value` 与 `--flag`。 */
function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) { positional.push(token); continue }
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) { flags[name] = true; continue }
    flags[name] = next
    index += 1
  }
  return { positional, flags }
}

/** 数据目录与各文件位置（统一走 lib/config.js）。 */
function pathsOf() {
  return pathsFromConfig()
}

/** 配置页目录。 */
function uiDir() {
  return path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'ui')
}

/** 装好运行时 + 配置 + 列表。 */
async function bootstrap({ logger }) {
  const paths = pathsOf()
  const runtime = await ChannelRuntime.start({ dataDir: paths.dataDir, logger })
  const settings = new SettingsStore({ file: paths.settings, logger })
  const checkinStore = new CheckinStore({ file: paths.checkin, logger })
  return { runtime, settings, list: settings.list, paths, checkinStore }
}

/** `serve` */
async function commandServe(args, logger) {
  const paths = pathsOf()
  const { runtime, settings, list, checkinStore } = await bootstrap({ logger })
  const host = typeof args.flags.host === 'string' ? args.flags.host : hostOf()
  const port = Number(args.flags.port ?? 0) || portOf()

  /**
   * 跑一次签到（全渠道）。调度器与「一键签到全部」共用这一条路径，
   * 免得定时任务和手动按钮行为不一致。
   */
  const runCheckinNow = async () => {
    const snapshot = await runtime.snapshot()
    const loggedIn = new Set(Array.isArray(snapshot.loggedIn) ? snapshot.loggedIn : [])
    const providers = claimableProviders().filter(provider => loggedIn.has(provider))
    const result = await runCheckin({ rpc: runtime.rpc, providers, logger })
    checkinStore.record(result)
    return result
  }

  // 列表变更后要让 HTTP 层用新的 AggregateTable。SettingsStore 每次 save 都会重建，
  // 所以这里传的是一个读取函数而不是快照。
  const adminRoutes = createAdminRoutes({
    runtime,
    settings,
    checkinStore,
    onListChanged: () => logger.info?.('admin: model list changed'),
  })

  // 每日自动签到：启动后检查一次，之后每 5 分钟看一眼「今天跑过没有」。
  // 不按固定时刻触发——机器多半不在 0 点开机。
  const stopScheduler = startCheckinScheduler({
    run: runCheckinNow,
    enabled: () => settings.value.checkin?.enabled !== false,
    ranToday: () => checkinStore.ranToday(),
    logger,
  })

  // 不再有全局 API key：管理页不鉴权（只绑回环地址），
  // 而每个汇聚点有自己的 key（在配置页里显示、可重置）。
  const { server } = createProxyServer({
    runtime,
    list,
    settings,
    adminRoutes,
    staticDir: uiDir(),
    logger,
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })

  const snapshot = await runtime.snapshot()
  const base = `http://${host}:${port}`
  const line = '─'.repeat(66)
  console.log(line)
  console.log(`llmproxy 已启动  ${base}`)
  console.log(line)
  console.log(`数据目录  ${paths.dataDir}`)
  console.log(`渠道      ${snapshot.routes.length}/${EXPECTED_ROUTES.length} 个路由，${snapshot.loggedIn.length} 家已登录`)
  console.log(`账号      ${snapshot.accounts} 个`)
  console.log(`模型      ${snapshot.models} 个（渠道层面可选）`)
  console.log(`汇聚点    ${list.enabled().length} 个启用 / ${list.aggregates.length} 个`)
  console.log(
    `签到      ${settings.value.checkin?.enabled !== false ? '每日自动' : '已关闭'}`
    + ` · ${checkinStore.ranToday() ? '今天已签到' : '今天尚未签到'}`,
  )
  console.log('')
  console.log(`  配置页  ${base}/`)
  // 统一接入点：所有汇聚点共用一套 BaseUrl + API Key，用 model 区分
  if (list.aggregates.length > 0) {
    const serviceKey = settings.value.apiKey ?? ''
    console.log(`  BaseUrl ${base}/v1`)
    console.log(`  API Key ${serviceKey === '' ? '（未生成）' : `${serviceKey.slice(0, 14)}…`}`)
    console.log('  model   填下面任意一个：')
    for (const entry of list.aggregates) {
      const label = entry.name && entry.name !== entry.id ? `${entry.id}（${entry.name}）` : entry.id
      console.log(`    ${label}`)
    }
  }
  console.log('')
  console.log('  完整 key 在配置页顶部的「接入信息」里复制')
  console.log(`  单模型专用入口 ${base}/agg/<id>/v1 仍可用（旧的 agg-… key 也仍被接受）`)
  console.log('')
  console.log('⚠  管理页不鉴权：本机任何进程都能读写配置。只绑回环地址可降低风险。')
  console.log(line)
  if (list.enabled().length === 0) {
    console.log('⚠  还没有汇聚点：打开配置页新建一个，或用 `node bin/llmproxy.mjs add <id> <provider/model>`')
  }
  if (snapshot.missingRoutes.length > 0) {
    logger.warn?.(`serve: routes not registered: ${snapshot.missingRoutes.join(', ')}`)
  }

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    console.log('\n正在停止 …')
    stopScheduler?.()
    await new Promise(resolve => server.close(resolve))
    await runtime.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

/** `status` */
async function commandStatus(logger) {
  const { runtime, list, paths } = await bootstrap({ logger })
  const snapshot = await runtime.snapshot()
  console.log(`数据目录    ${paths.dataDir}`)
  console.log(`渠道包      ${snapshot.packName} (${snapshot.packState})`)
  console.log(`路由        ${snapshot.routes.length}/${EXPECTED_ROUTES.length}`)
  if (snapshot.missingRoutes.length > 0) console.log(`  缺失      ${snapshot.missingRoutes.join(', ')}`)
  console.log(`已登录      ${snapshot.loggedIn.length} 家  ${snapshot.loggedIn.join(', ')}`)
  console.log(`账号        ${snapshot.accounts}`)
  console.log(`渠道模型    ${snapshot.models}`)
  console.log('')
  console.log(`汇聚点      ${list.enabled().length} 个启用 / ${list.aggregates.length} 个`)
  if (list.aggregates.length === 0) {
    console.log('  （空）用 `node bin/llmproxy.mjs add <id> <provider/model>` 建一组')
  } else {
    for (const group of list.aggregates) {
      const mark = group.enabled === false ? '✗' : '·'
      console.log(`  ${mark} ${group.id.padEnd(20)} ${group.members.length} 个模型`)
      for (const member of group.members) {
        const m = member.enabled === false ? '  ✗' : '   ·'
        console.log(`      ${m} ${member.provider}/${member.model}`)
      }
    }
  }
  await runtime.stop()
}

/** `list` */
async function commandList(logger) {
  const { settings, runtime } = await bootstrap({ logger })
  const data = settings.snapshot()
  if (data.aggregates.length === 0) {
    console.log('（还没有汇聚点）')
  } else {
    for (const entry of data.aggregates) {
      const mark = entry.enabled === false ? '✗' : '▶'
      // 策略属于每个汇聚点，所以逐个打印
      const policy = `${entry.strategy} · 最多试 ${entry.maxAttempts} 次`
      console.log(`${mark} ${entry.id}${entry.name === undefined ? '' : ` (${entry.name})`}  · ${policy}`)
      entry.members.forEach((member, index) => {
        const m = member.enabled === false ? '✗' : `${index + 1}.`
        console.log(`    ${m} ${member.provider}/${member.model}`)
      })
    }
  }
  await runtime.stop()
}

/**
 * `add <id> <provider/model>` —— 建一个分组并把该模型加进去。
 *
 * 早期这个命令是「加一条平铺条目」，现在语义变成「确保这个分组存在，并把模型加进去」，
 * 所以对同一个 id 重复执行会往组里追加成员，而不是报「id 已存在」。
 */
async function commandAdd(args, logger) {
  const id = args.positional[1]
  const target = args.positional[2]
  if (id === undefined || target === undefined) {
    console.error('用法: llmproxy add <id> <provider/model>')
    process.exitCode = 1
    return
  }
  const slash = target.indexOf('/')
  if (slash <= 0) {
    console.error(`"${target}" 的格式应为 provider/model`)
    process.exitCode = 1
    return
  }
  const provider = target.slice(0, slash)
  const model = target.slice(slash + 1)
  const { settings, runtime } = await bootstrap({ logger })
  try {
    const existing = settings.value.groups.find(group => group.id === id)
    if (existing === undefined) {
      settings.addAggregate({ id, members: [{ provider, model, enabled: true }] })
      console.log(`已创建分组 ${id}，并加入 ${provider}/${model}`)
    } else if (existing.members.some(member => member.provider === provider && member.model === model)) {
      console.log(`${id} 里已经有 ${provider}/${model}，未改动`)
    } else {
      settings.addMember(id, { provider, model, enabled: true })
      console.log(`已在分组 ${id} 中加入 ${provider}/${model}（共 ${existing.members.length + 1} 个模型）`)
    }
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  }
  await runtime.stop()
}

/** `rm <id>` */
async function commandRemove(args, logger) {
  const id = args.positional[1]
  if (id === undefined) {
    console.error('用法: llmproxy rm <id>')
    process.exitCode = 1
    return
  }
  const { settings, runtime } = await bootstrap({ logger })
  settings.removeAggregate(id)
  console.log(`已删除 ${id}`)
  await runtime.stop()
}

/**
 * `key` —— 列出每个汇聚点的接入地址与 API Key。
 *
 * 语义随架构变过：早期管理页要鉴权，这个命令打印**全局** admin key；
 * 现在管理页不鉴权，key 属于汇聚点，所以它列出每个汇聚点的 key。
 * 保留命令名是因为这是最自然的叫法（用户想找的是「key 在哪」）。
 */
async function commandKey(args, logger) {
  const { settings, runtime } = await bootstrap({ logger })
  try {
    const base = `http://${hostOf()}:${portOf()}`
    const rotate = args.positional[1]

    // `key --service`：轮换所有汇聚点共用的那把 key
    if (args.flags.service === true) {
      const saved = settings.rotateServiceKey()
      console.log('已重置统一的服务级 API Key：')
      console.log(`  ${saved.apiKey}`)
      console.log('\n所有汇聚点共用这一把，所有客户端都会立刻收到 401，需同步更新。')
      return
    }

    if (rotate !== undefined) {
      // `key <id>`：轮换指定汇聚点的 key
      const entry = settings.value.aggregates.find(item => item.id === rotate)
      if (entry === undefined) {
        console.error(`没有叫 "${rotate}" 的汇聚点。现有：${settings.value.aggregates.map(item => item.id).join(', ') || '（无）'}`)
        process.exitCode = 1
        return
      }
      const saved = settings.rotateAggregateKey(rotate)
      const next = saved.aggregates.find(item => item.id === rotate)
      console.log(`已轮换「${rotate}」的 key：`)
      console.log(`  ${next.apiKey}`)
      console.log('\n正在使用旧 key 的客户端会立刻收到 401。')
      return
    }

    if (settings.value.aggregates.length === 0) {
      console.log('还没有汇聚点。用 `node bin/llmproxy.mjs add <id> <provider/model>` 建一个。')
      return
    }

    // 统一接入点：所有汇聚点共用这一套，只有 model 不同
    const sharedKey = settings.value.apiKey ?? ''
    console.log('统一接入点（所有汇聚点共用）')
    console.log(`  BaseUrl   ${base}/v1`)
    console.log(`  API Key   ${sharedKey === '' ? '（未生成，启动一次服务即会生成）' : sharedKey}`)
    console.log(`  model     下面任意一个 id`)
    console.log('')

    for (const entry of settings.value.aggregates) {
      const off = entry.enabled === false ? '（已停用）' : ''
      const label = entry.name && entry.name !== entry.id ? `  ${entry.name}` : ''
      console.log(`${entry.id}${off}${label}`)
      console.log(`  成员      ${entry.members.map(member => `${member.provider}/${member.model}`).join(', ')}`)
      // 单模型专用入口：把汇聚点写进路径，适合「一个客户端只用一个模型」
      console.log(`  专用入口  ${base}/agg/${encodeURIComponent(entry.id)}/v1`)
      console.log(`  旧 key    ${entry.apiKey}（仅在该专用入口上仍被接受）`)
      console.log('')
    }
    console.log('重置统一 key：`node bin/llmproxy.mjs key --service`')
  } finally {
    await runtime.stop()
  }
}

/** `import-credentials` */
async function commandImport(args) {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const script = fileURLToPath(new URL('../scripts/import-credentials.mjs', import.meta.url))
  const passthrough = args.flags.write === true ? (args.flags.overwrite === true ? ['--write', '--overwrite'] : ['--write']) : []
  await new Promise(resolve => {
    const child = spawn(process.execPath, [script, ...passthrough], { stdio: 'inherit' })
    child.on('exit', code => {
      if (code !== 0) process.exitCode = code ?? 1
      resolve()
    })
  })
}

/** `ask` */
async function commandAsk(args, logger) {
  const prompt = args.positional.slice(1).join(' ')
  if (prompt === '') {
    console.error('用法: llmproxy ask "你的问题" [--id <列表ID>]')
    process.exitCode = 1
    return
  }
  const { runtime, list } = await bootstrap({ logger })
  if (list.enabled().length === 0) {
    console.error('汇聚列表为空。先用 `llmproxy add <id> <provider/model>` 或配置页添加条目。')
    process.exitCode = 1
    await runtime.stop()
    return
  }
  const id = typeof args.flags.id === 'string' ? args.flags.id : list.enabled()[0].id
  const started = Date.now()
  let firstTokenAt
  let text = ''
  let reasoning = ''
  let finish
  let chosen = ''

  for await (const chunk of runPoller({
    list,
    runtime,
    logger,
    request: { model: id, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }] },
    onAttempt: attempt => {
      chosen = `${attempt.provider}/${attempt.model}`
      if (args.flags.verbose === true) console.error(`  → [${attempt.index}/${attempt.total}] ${chosen}`)
    },
  })) {
    if (firstTokenAt === undefined && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')) {
      firstTokenAt = Date.now()
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text
    else if (chunk.type === 'finish') finish = chunk.reason
  }

  console.log(`模型: ${id} → ${chosen}`)
  console.log(`耗时: ${Date.now() - started} ms${firstTokenAt === undefined ? '' : `  (首字 ${firstTokenAt - started} ms)`}`)
  console.log(`结束: ${finish?.kind ?? '未知'}`)
  if (reasoning !== '') console.log(`\n[思考 ${reasoning.length} 字符]`)
  console.log(`\n${text}`)
  if (finish?.kind !== 'stop') process.exitCode = 1
  await runtime.stop()
}

/** 入口。 */
async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const command = positional[0] ?? 'serve'
  const logger = createLogger({ level: process.env.LOG_LEVEL ?? (command === 'serve' ? 'info' : 'error') })

  switch (command) {
    case 'serve': return commandServe({ positional, flags }, logger)
    case 'key': return commandKey({ flags, positional }, logger)
    case 'status': return commandStatus(logger)
    case 'list': return commandList(logger)
    case 'add': return commandAdd({ positional, flags }, logger)
    case 'rm': return commandRemove({ positional, flags }, logger)
    case 'ask': return commandAsk({ positional, flags }, logger)
    case 'import-credentials': return commandImport({ positional, flags })
    case 'help':
    case '--help':
    case '-h':
      console.log('命令: serve | status | key | list | add | rm | ask | import-credentials')
      return
    default:
      console.error(`未知命令 "${command}"。可用：serve, status, key, list, add, rm, ask, import-credentials`)
      process.exitCode = 1
  }
}

main().catch(error => {
  console.error(error?.stack ?? error)
  process.exit(1)
})

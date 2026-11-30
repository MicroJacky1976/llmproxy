/**
 * 缺口扫描：反复加载 channel-pack，把「shim 缺少某个导出」这类错误一条条挖出来。
 *
 * ESM 的具名导入缺失会在**链接阶段**就失败，一次只报一个。因此要循环：记下缺的名字、
 * 往 shim 里补一个占位导出、再试。这个脚本负责「记下并汇报」，补代码的动作由人做，
 * 但脚本会把整张缺口清单一次跑完，省掉几十轮手工。
 *
 *   node scripts/scan-missing-exports.mjs
 *
 * 输出是一份可直接抄进 shim 的导出清单。
 */

import { installShimHooks } from '../shim/hooks.mjs'

const PACK = process.env.CHANNEL_PACK_URL
  ?? 'file:///C:/Users/nina/.dsh/profiles/desktop/node_modules/dsh-our-free-model/vendor/channel-pack/pack.js'

/** 从 V8 的链接错误里抠出「哪个模块缺哪个导出」。 */
function parseMissing(message) {
  const single = message.match(/The requested module '([^']+)' does not provide an export named '([^']+)'/)
  if (single !== null) return { module: single[1], names: [single[2]] }
  const multi = message.match(/The requested module '([^']+)' (?:does not provide exports named|contains conflicting star exports for name[s]?) '?([^']+)'?/)
  if (multi !== null) {
    const names = multi[2].split(/['\s,]+and\s+|['\s,]+/).filter(Boolean)
    return { module: multi[1], names }
  }
  return null
}

async function main() {
  await installShimHooks()

  /** module → Set<name> */
  const gaps = new Map()
  // 已补的占位不再补：每轮都从干净状态开始，靠 shim 文件本身提供。
  for (let round = 0; round < 200; round += 1) {
    let error
    try {
      await import(`${PACK}?round=${round}`)
      console.log('\n===== 加载成功 =====')
      console.log(`共发现并补上 ${[...gaps.values()].reduce((sum, set) => sum + set.size, 0)} 个导出缺口：`)
      for (const [module, names] of [...gaps].sort()) {
        console.log(`\n${module}`)
        for (const name of [...names].sort()) console.log(`  ${name}`)
      }
      return
    } catch (thrown) {
      error = thrown
    }
    const missing = parseMissing(String(error?.message ?? error))
    if (missing === null) {
      console.error('\n无法解析的错误：', error?.message?.split('\n').slice(0, 6).join('\n'))
      process.exitCode = 1
      return
    }
    const set = gaps.get(missing.module) ?? new Set()
    let added = 0
    for (const name of missing.names) {
      if (set.has(name)) continue
      set.add(name)
      added += 1
    }
    gaps.set(missing.module, set)
    if (added === 0) {
      console.error(`\n同一个缺口重复出现，停止：${missing.module} → ${missing.names.join(', ')}`)
      process.exitCode = 1
      return
    }
    console.error(`round ${round}: ${missing.module} 缺 ${missing.names.join(', ')}`)
  }
  console.error('\n轮次用尽，仍有缺口。')
  process.exitCode = 1
}

await main()

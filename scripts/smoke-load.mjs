/**
 * 冒烟测试：装上 shim 钩子后，能否把 channel-pack 加载进来。
 *
 * 这一步不启动任何渠道、不联网，只验证「模块能解析、能求值」——
 * 这是整个独立化路线的第一道门。
 *
 *   node scripts/smoke-load.mjs
 */

import { installShimHooks } from '../shim/hooks.mjs'

const PACK = process.env.CHANNEL_PACK_URL
  ?? 'file:///C:/Users/nina/.dsh/profiles/desktop/node_modules/dsh-our-free-model/vendor/channel-pack/pack.js'

async function main() {
  console.log('[1/3] 安装 shim 钩子 …')
  await installShimHooks()
  console.log('      ok')

  console.log('[2/3] 导入 channel-pack …')
  const started = Date.now()
  let pack
  try {
    pack = await import(PACK)
  } catch (error) {
    console.error('      FAILED:', error?.code ?? '', error?.message?.split('\n')[0])
    process.exitCode = 1
    return
  }
  console.log(`      ok (${Date.now() - started} ms)`)

  console.log('[3/3] 检查导出面：')
  const exported = Object.keys(pack).sort()
  for (const key of exported) {
    const value = pack[key]
    const kind = typeof value
    const extra = kind === 'string' ? ` = ${JSON.stringify(value)}` : kind === 'function' ? '()' : ''
    console.log(`      ${key}: ${kind}${extra}`)
  }
  const required = ['apply', 'Config', 'name', 'inject']
  const missing = required.filter(key => pack[key] === undefined)
  if (missing.length > 0) {
    console.error(`      MISSING required exports: ${missing.join(', ')}`)
    process.exitCode = 1
    return
  }
  console.log('\nPASS: channel-pack 已可在普通 Node 中加载')
}

await main()

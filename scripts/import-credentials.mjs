/**
 * 从 DSH 的凭据库导入白嫖渠道的账号凭据。
 *
 * channel-pack 的 13 个渠道把登录令牌存在宿主的 `credentials` 服务里，DSH 把它落成
 * `$DSH_HOME/.credentials.yaml`。独立进程要复用这些**已经登录好的**账号，就必须把它们
 * 读出来、写进本仓库的凭据库。
 *
 * 为什么是「导入」而不是「直接读 DSH 的文件」：
 *
 *   - DSH 的凭据文件是它的私有格式与私有所有权，两个进程同时写它会互相覆盖
 *     （refresh token 会轮换，双写等于互相作废）；
 *   - 独立进程需要能**续期**凭据（渠道的 access_token 通常几小时就过期），
 *     续期要写回，写回 DSH 的文件就是在篡改别人的数据库。
 *
 * 因此：一次性单向导入，此后由本进程独立维护。这是有意的复制，README 里会写清楚。
 *
 * 用法：
 *   node scripts/import-credentials.mjs            # 预览要导入什么，不写
 *   node scripts/import-credentials.mjs --write     # 真正写入
 *   node scripts/import-credentials.mjs --write --overwrite   # 覆盖已存在的
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FileCredentialStore } from '../lib/credentials.js'
import { dataDirOf, envOf } from '../lib/config.js'

/**
 * 解析 DSH 的 `.credentials.yaml`。
 *
 * 刻意手写而不是引入 YAML 依赖：这个文件的结构极其稳定，只有两种顶层段——
 *
 *     records:                 # 宿主自己的凭据（deepseek 账号、浏览器会话等）
 *       <name>:
 *         kind: grant
 *         payload:
 *           ...
 *
 *     refs:                    # **渠道账号在这里**，一个单引号包裹的 JSON 串
 *       <REF_NAME>: '{"access_token":"...", ...}'
 *
 * 第一版只看 `records:`，结果 17 个账号一个都没解析出来——渠道凭据全在 `refs:` 下。
 * 所以这里对**两段都**解析，并且把解析不出来的条目明确计数并列出，而不是悄悄跳过。
 *
 * @param {string} text
 * @returns {{records: Record<string, {kind: string, section: string, value: string}>, skipped: string[]}}
 */
export function parseCredentialYaml(text) {
  const lines = text.split(/\r?\n/)
  /** 扁平字符串形态：`  NAME: 'json'`（refs 段的主要形态） */
  const records = {}
  const skipped = []
  let index = 0
  /** 当前所在的顶层段：'records' | 'refs' | null */
  let section = null

  while (index < lines.length) {
    const line = lines[index]
    if (/^\S/.test(line)) {
      const top = line.match(/^(\w+):\s*$/)
      section = top === null ? null : top[1]
      index += 1
      continue
    }
    if (section === null) {
      index += 1
      continue
    }

    // 两空格缩进 + 名字 + 冒号 → 一条记录的开始
    const flat = line.match(/^ {2}([^\s:][^:]*): (.+)$/)
    if (flat !== null) {
      const name = flat[1].trim()
      const rawValue = flat[2].trim()
      if (rawValue.startsWith("'")) {
        // 单引号字符串：内部的 '' 是一个转义的单引号
        const collected = [rawValue]
        let cursor = index
        while (!isClosedSingleQuoted(collected.join('\n')) && cursor + 1 < lines.length) {
          cursor += 1
          collected.push(lines[cursor])
        }
        records[name] = { kind: 'string', section, value: unquoteSingle(collected.join('\n')) }
        index = cursor + 1
      } else {
        // 非字符串值：记住有这条但解析不了（可能是内联对象/多行结构）
        skipped.push(`${name} (unsupported inline value in "${section}")`)
        index += 1
      }
      continue
    }

    // 两空格缩进 + 名字 + 冒号（无值）→ 块状记录，往下读到缩进回退
    const block = line.match(/^ {2}([^\s:][^:]*):\s*$/)
    if (block !== null) {
      const name = block[1].trim()
      const body = []
      index += 1
      while (index < lines.length && (/^ {4,}/.test(lines[index]) || lines[index].trim() === '')) {
        body.push(lines[index])
        index += 1
      }
      const value = blockRecordToJson(body)
      if (value === undefined) skipped.push(`${name} (unsupported block in "${section}")`)
      else records[name] = { kind: 'block', section, value }
      continue
    }

    index += 1
  }
  return { records, skipped }
}

/** 单引号字符串是否已闭合（末尾单引号，且不是被 '' 转义的一半）。 */
function isClosedSingleQuoted(text) {
  const trimmed = text.trimEnd()
  if (!trimmed.endsWith("'")) return false
  // 统计结尾连续单引号个数：奇数表示闭合
  let count = 0
  for (let i = trimmed.length - 1; i >= 0 && trimmed[i] === "'"; i -= 1) count += 1
  return count % 2 === 1
}

/** 去掉 YAML 单引号并还原 '' 转义。 */
function unquoteSingle(text) {
  let value = text.trim()
  if (value.startsWith("'")) value = value.slice(1)
  if (value.endsWith("'")) value = value.slice(0, -1)
  // YAML 的引号字符串允许跨行，折行的物理换行按规范**折叠成一个空格**。
  // 这一点必须实现：DSH 写出的长凭据（CodeBuddy / WorkBuddy 约 3.8 KB）就是
  // 跨行折起来的，若把换行原样留在 JSON 里，JSON.parse 直接失败——
  // 第一版就是这样丢掉 3 个账号的。
  value = value.split(/\r?\n/).map(part => part.trim()).join(' ')
  return value.split("''").join("'")
}

/**
 * 把一个块状记录转成 JSON 字符串。
 *
 * 只支持这两层：`kind: <scalar>` 与 `payload:` 下的一层标量。遇到解析不了的
 * 结构返回 undefined，由调用方计入 skipped。
 */
function blockRecordToJson(body) {
  const fields = {}
  for (const line of body) {
    const match = line.match(/^(\s+)([^\s:][^:]*):\s*(.*)$/)
    if (match === null) continue
    const depth = (match[1].length - 4) / 2
    const key = match[2].trim()
    const rawValue = match[3].trim()
    if (depth <= 0) {
      if (key === 'payload' && rawValue === '') {
        fields.payload = {}
        continue
      }
      if (rawValue === '') {
        fields[key] = {}
        continue
      }
      fields[key] = scalar(rawValue)
      continue
    }
    if (fields.payload === undefined) fields.payload = {}
    if (rawValue === '') {
      fields.payload[key] = {}
      continue
    }
    fields.payload[key] = scalar(rawValue)
  }
  if (Object.keys(fields).length === 0) return undefined
  const payload = fields.payload ?? {}
  return JSON.stringify({ ...payload, ...(fields.kind === undefined ? {} : { _kind: fields.kind }) })
}

/** 解析一个 YAML 标量。 */
function scalar(raw) {
  if (raw === '' || raw === '~' || raw === 'null') return null
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  if (raw.startsWith("'")) return unquoteSingle(raw)
  if (raw.startsWith('"')) {
    try { return JSON.parse(raw) } catch { return raw.slice(1, -1) }
  }
  return raw
}

async function main() {
  const argv = new Set(process.argv.slice(2))
  const write = argv.has('--write')
  const overwrite = argv.has('--overwrite')

  const dshHome = envOf('DSH_HOME') ?? path.join(os.homedir(), '.dsh')
  const source = envOf('DSH_CREDENTIALS_FILE') ?? path.join(dshHome, '.credentials.yaml')
  // 必须走共享的解析：这里曾经用 `process.cwd()/.data` 作 fallback，与 CLI 的
  // `~/.llmproxy` 不一致，造成「导入说成功、启动说没凭据」这种最难查的问题。
  const dataDir = dataDirOf()

  console.log(`源:   ${source}`)
  console.log(`目标: ${path.join(dataDir, 'credentials.json')}`)
  console.log(`模式: ${write ? (overwrite ? '写入（覆盖已有）' : '写入（保留已有）') : '预览（不写入）'}\n`)

  if (!fs.existsSync(source)) {
    console.error(`找不到 ${source}`)
    process.exitCode = 1
    return
  }

  const { records, skipped } = parseCredentialYaml(fs.readFileSync(source, 'utf8'))
  // 只导渠道账号：它们的引用名形如 `<PROVIDER>_ACCOUNT_<HEX>`
  const channelNames = Object.keys(records).filter(name => /^[A-Z][A-Z0-9]*_ACCOUNT_[0-9A-F]+$/.test(name))
  const others = Object.keys(records).filter(name => !channelNames.includes(name))

  console.log(`解析到 ${Object.keys(records).length} 条记录，其中渠道账号 ${channelNames.length} 条：`)
  for (const name of channelNames.sort()) {
    const value = records[name].value
    let preview = `${value.length} 字节`
    try {
      const parsed = JSON.parse(value)
      const provider = String(parsed.provider ?? name.split('_')[0].toLowerCase())
      const keyCount = Object.keys(parsed).length
      const hasToken = ['access_token', 'accessToken', 'token', 'refresh_token', 'zcode_jwt', 'security_oauth_token']
        .some(key => typeof parsed[key] === 'string' && parsed[key] !== '')
      preview = `${provider} · ${keyCount} 字段 · ${hasToken ? '有令牌' : '⚠ 无令牌'}`
    } catch {
      preview = `⚠ 不是 JSON（${value.length} 字节）`
    }
    console.log(`  ${name.padEnd(28)} ${preview}`)
  }
  if (others.length > 0) {
    console.log(`\n跳过非渠道记录 ${others.length} 条：${others.join(', ')}`)
  }
  if (skipped.length > 0) {
    console.log(`\n⚠ 无法解析 ${skipped.length} 条：`)
    for (const entry of skipped) console.log(`  ${entry}`)
  }

  if (!write) {
    console.log('\n这是预览。加 --write 真正写入。')
    return
  }

  const store = new FileCredentialStore({ dir: dataDir, logger: console })
  let written = 0
  let kept = 0
  for (const name of channelNames) {
    const existing = await store.describe(name)
    if (existing.configured && !overwrite) {
      kept += 1
      continue
    }
    await store.set(name, records[name].value)
    written += 1
  }
  console.log(`\n完成：写入 ${written} 条，保留 ${kept} 条，库中共 ${store.keys().length} 条。`)
  console.log(`凭据库位置：${path.join(dataDir, 'credentials.json')}（权限 0600）`)

  // ── 检测「另一套数据目录」────────────────────────────────────────────────────
  //
  // 这个故障反复出现过三次：导入凭据、启动服务、打开页面各自落在一套数据上，
  // 表现永远是「看起来成功了，但实际是空的」——因为在另一个目录里导入的凭据，
  // 当前实例看不到。
  //
  // 光是打印当前目录不够（用户不一定会对照），所以这里主动去找**另一个**已有
  // 凭据的目录并明确说出来。
  const otherDataDirs = []
  const home = os.homedir()
  const candidates = [
    path.join(home, '.llmproxy'),
    path.join(process.cwd(), '.data'),
  ]
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate)
    if (resolved === path.resolve(dataDir)) continue
    const file = path.join(resolved, 'credentials.json')
    if (!fs.existsSync(file)) continue
    let count = 0
    try {
      count = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).length
    } catch { count = 0 }
    if (count > 0) otherDataDirs.push({ dir: resolved, count })
  }
  if (otherDataDirs.length > 0) {
    console.log('')
    console.log('⚠ 发现**另一套**数据目录里也有凭据：')
    for (const other of otherDataDirs) console.log(`    ${other.dir}  （${other.count} 条）`)
    console.log('')
    console.log('  如果你启动代理时用的是那个目录，现在导入的这批它看不到。')
    console.log('  想让两处一致，用同一个 LLMPROXY_DATA 重跑：')
    console.log(`    set LLMPROXY_DATA=${otherDataDirs[0].dir}`)
    console.log('    node bin/llmproxy.mjs import-credentials --write')
  }

  console.log('\n注意：这是**复制**，不是共享。DSH 与本代理会各自轮换 refresh token，')
  console.log('      同一个账号可能在其中一边失效。详见 README。')
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

if (invokedDirectly) await main()

/**
 * 把 vendor/channel-pack/pack.js 里内嵌的 Gemini OAuth 凭据换成环境变量注入。
 *
 * ## 为什么必须这么做
 *
 * 那两行是上游包自带的 Google OAuth client（形态同 gemini-cli 的公开 client），
 * 不是我们的私人凭据。但 GitHub 的 push protection 一律拦截
 * `GOCSPX-…` 这类字符串——它没法区分「公开的客户端标识」和「泄漏的私钥」。
 *
 * 这次改动的取舍：
 *   - 代码里不再含真实值 → 能正常推送、也避免真的把凭据散布出去
 *   - 需要 Gemini 渠道时，用 `LLMPROXY_GEMINI_CLIENT_ID` /
 *     `LLMPROXY_GEMINI_CLIENT_SECRET` 两个环境变量提供
 *   - 没提供时该渠道不可用，**不影响其它 12 个渠道**
 *
 *   node scripts/strip-vendor-secrets.mjs
 *
 * 幂等：已经替换过的文件不会重复处理。
 */

import fs from 'node:fs'
import path from 'node:path'

const FILE = path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js')

if (!fs.existsSync(FILE)) {
  console.error(`找不到 ${FILE}`)
  process.exit(1)
}

let text = fs.readFileSync(FILE, 'utf8')
const original = text

/** 两个待替换的字段：变量名 → 环境变量名。 */
const FIELDS = [
  { name: 'GEMINI_DEFAULT_CLIENT_ID', env: 'LLMPROXY_GEMINI_CLIENT_ID' },
  { name: 'GEMINI_DEFAULT_CLIENT_SECRET', env: 'LLMPROXY_GEMINI_CLIENT_SECRET' },
]

let changed = 0
for (const { name, env } of FIELDS) {
  // 已经替换过就跳过（幂等）
  const already = new RegExp(`var ${name} = \\(typeof process`)
  if (already.test(text)) {
    console.log(`  ${name}: 已是环境变量注入，跳过`)
    continue
  }
  // 匹配 `var NAME = "任意非引号内容";`
  const re = new RegExp(`var ${name} = "[^"]*";`)
  if (!re.test(text)) {
    console.log(`  ${name}: 未找到该行`)
    continue
  }
  const replacement = `var ${name} = (typeof process !== "undefined" && process.env && process.env.${env}) || "";`
  text = text.replace(re, replacement)
  changed += 1
  console.log(`  ${name}: 已改为读 ${env}`)
}

if (changed === 0 && text === original) {
  console.log('\n无需改动')
  process.exit(0)
}

fs.writeFileSync(FILE, text, 'utf8')

// 复查：确认敏感串确实没了
const check = fs.readFileSync(FILE, 'utf8')
const leftovers = ['GOCSPX-', 'apps.googleusercontent.com'].filter(s => check.includes(s))
if (leftovers.length > 0) {
  console.error(`\n仍有残留：${leftovers.join(', ')}`)
  process.exit(1)
}

console.log('\n已清理。Gemini 渠道现在需要两个环境变量才可用：')
console.log('  LLMPROXY_GEMINI_CLIENT_ID')
console.log('  LLMPROXY_GEMINI_CLIENT_SECRET')

/**
 * 提交前扫描：确认待提交文件里没有真实凭据。
 *
 * 每一条规则都是「真实令牌的形态」，而不是「字段名」——`access_token`
 * 这个词本身出现在代码和文档里是正常的，出现一串 JWT 才是问题。
 *
 *   node scripts/scan-secrets.mjs
 *
 * 退出码 0 = 干净，1 = 发现可疑内容。
 */

import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

/** 不扫描的目录/文件（与 .gitignore 一致）。 */
const SKIP_DIRS = new Set([
  '.git', '.data', '.llmproxy', 'node_modules', '__pycache__',
  '.dsh-acl-reports', '.memsearch', 'vendor',
])
const SKIP_FILES = new Set([
  'credentials.json', 'observations.json', 'checkin.json', 'api-key',
  'package-lock.json',
])
const SKIP_EXT = new Set(['.log', '.err', '.out', '.pyc', '.wasm'])

/**
 * 真实令牌的形态。命中任何一条都要人工核对。
 *
 * 刻意**不**匹配 `access_token` 这类字段名：它们在代码里是正常的，
 * 只按字段名报警会把 90% 的输出变成噪音。
 */
const PATTERNS = [
  { name: 'JWT（eyJ 开头）', re: /eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{30,}/ },
  { name: 'Qoder dt- 令牌', re: /\bdt-[A-Za-z0-9_-]{20,}/ },
  { name: 'Qoder drt- 刷新令牌', re: /\bdrt-[A-Za-z0-9_-]{20,}/ },
  { name: 'MiniMax 令牌', re: /\bmmo(at|rt)_[A-Za-z0-9_-]{20,}/ },
  { name: '华为 AK（20 位大写）', re: /"access_key_id"\s*:\s*"[A-Z0-9]{20}"/ },
  { name: '华为 SK', re: /"secret_access_key"\s*:\s*"[A-Za-z0-9]{30,}"/ },
  { name: '服务级 key 实值', re: /sk-llmproxy-[A-Za-z0-9_-]{20,}/ },
  { name: 'ZCode JWT 字段', re: /"zcode_jwt"\s*:\s*"ey/ },
]

/** 递归收集要扫描的文件。 */
function collect(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collect(path.join(dir, entry.name), out)
      continue
    }
    if (SKIP_FILES.has(entry.name)) continue
    if (SKIP_EXT.has(path.extname(entry.name))) continue
    if (entry.name.startsWith('.tmp-')) continue
    out.push(path.join(dir, entry.name))
  }
  return out
}

const files = collect(ROOT)
const findings = []

for (const file of files) {
  let text
  try {
    const stat = fs.statSync(file)
    // 超过 2MB 的文件（如 vendor 的 pack.js）跳过：已单独排除
    if (stat.size > 2 * 1024 * 1024) continue
    text = fs.readFileSync(file, 'utf8')
  } catch {
    continue
  }
  for (const { name, re } of PATTERNS) {
    const match = re.exec(text)
    if (match === null) continue
    // 报告位置但不回显命中内容本身
    const line = text.slice(0, match.index).split('\n').length
    findings.push({
      file: path.relative(ROOT, file),
      line,
      rule: name,
      // 只给前 6 个字符，够定位、不够泄漏
      preview: `${match[0].slice(0, 6)}…`,
    })
  }
}

console.log(`扫描 ${files.length} 个文件\n`)

if (findings.length === 0) {
  console.log('✓ 未发现疑似真实凭据')
  process.exit(0)
}

console.log(`✗ 发现 ${findings.length} 处疑似凭据：\n`)
for (const f of findings) {
  console.log(`  ${f.file}:${f.line}  [${f.rule}]  ${f.preview}`)
}
console.log('\n请确认这些是文档示例还是真实令牌；真实的必须移除后再提交。')
process.exit(1)

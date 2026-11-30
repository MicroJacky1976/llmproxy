/**
 * 用 .git-token 里的 Personal Access Token 推送到 GitHub。
 *
 * ## 为什么要这个脚本
 *
 * 把 token 写进 remote URL（`https://user:token@github.com/...`）是最常见做法，
 * 但它会把明文 token **留在 `.git/config`** 里，之后任何
 * `git remote -v`、目录备份、截图都会泄漏它。
 *
 * 这里用 `http.extraheader` 把凭据喂给 git，**不写进任何文件**：
 * 那次 `git push` 的进程内有效，结束后 `.git/config` 里只留干净的 https URL。
 *
 * ## 为什么用 stdio: 'inherit'
 *
 * 这个沙箱禁止通过管道捕获子进程输出（`spawnSync git EPERM`），
 * 所以不能 `spawnSync` + `encoding` 读 stdout。改成让 git 直接写终端：
 * 我们只需要它的退出码，输出用户自己看得见。
 *
 * 用法：
 *
 *   1. 把 token 存进 `.git-token`（已在 .gitignore 里）
 *   2. node scripts/push-token.mjs
 *   3. 成功后删掉 `.git-token`
 *
 * 退出码：0 成功，1 失败。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const TOKEN_FILE = path.join(ROOT, '.git-token')
const REMOTE_URL = 'https://github.com/MicroJacky1976/llmproxy.git'

/** 读 token；文件缺失、为空或格式明显不对就明确报错。 */
function readToken() {
  if (!fs.existsSync(TOKEN_FILE)) {
    fail(`找不到 ${TOKEN_FILE}`, '请把 Personal Access Token 写进该文件（只写 token 本身）。')
  }
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
  if (token === '') fail(`${TOKEN_FILE} 是空的`)
  if (!/^(ghp_|github_pat_|gho_|ghs_)/.test(token)) {
    fail(
      '这个 token 看起来不像 GitHub 的 Personal Access Token',
      `应以 ghp_ 或 github_pat_ 开头；实际前缀 ${token.slice(0, 8)}…（长度 ${token.length}）`,
    )
  }
  return token
}

/** 打印错误并退出。 */
function fail(...lines) {
  for (const line of lines) console.error(line)
  process.exit(1)
}

/**
 * 跑一条 git 命令。
 *
 * `stdio: 'inherit'` 是必须的：沙箱禁止管道捕获子进程输出。
 * 因此这里拿不到 stdout，只判断退出码。
 */
function git(args) {
  const result = spawnSync('git', args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  if (result.error) fail(`无法执行 git：${result.error.message}`)
  return result.status === 0
}

const token = readToken()
console.log(`token 已读取（${token.slice(0, 7)}…，长度 ${token.length}）`)

// 确保 origin 是干净的 https 地址（不带凭据）
console.log(`\n设置 origin = ${REMOTE_URL}`)
if (!git(['remote', 'set-url', 'origin', REMOTE_URL])) {
  // 还没有 origin 时会失败，改成 add
  if (!git(['remote', 'add', 'origin', REMOTE_URL])) {
    fail('设置 origin 失败')
  }
}

// 用 http.extraheader 提供认证：
//   - `credential.helper=` 清空助手，走不到 Windows 凭据管理器
//   - extraheader 只对这一次子进程生效，不落盘
const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
console.log('\n推送中…\n')

const ok = git([
  '-c', 'credential.helper=',
  '-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
  'push', '-u', 'origin', 'HEAD:main',
])

if (!ok) {
  fail(
    '\n推送失败。常见原因：',
    '  · token 没有 repo 权限',
    '  · token 已过期或被撤销',
    '  · 仓库不存在（先去 https://github.com/new 建一个空仓库）',
    '  · 远程已有提交导致需要先 pull（首推不该出现）',
  )
}

console.log('\n推送成功')
console.log('⚠ 请现在删掉 token 文件：Remove-Item .git-token')

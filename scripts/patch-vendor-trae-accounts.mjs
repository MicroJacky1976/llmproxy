/**
 * 给渠道包的 TRAE 适配器打「账号级轮换」补丁。
 *
 * ## 为什么需要
 *
 * 目标策略（用户提出）：
 *
 *   1. TRAE 有多个账号
 *   2. 第一个账号软限流 → 换下一个**健康**的账号
 *   3. 所有账号都被软限流 → 退而用「恢复最早」的那个再试一次，而不是直接失败
 *
 * 现状：
 *   - (2) 已经实现（`getAvailableAccount` 会过滤掉未到恢复时间的账号）
 *   - (3) **没实现**：全被限流时返回 null，适配器直接抛 QUOTA_EXCEEDED
 *   - 另外 `TRAE_MAX_ROTATE = 3` 让一次请求最多只试 3 个账号，
 *     有 5 个账号时后两个根本没机会
 *
 * 而且那个「1 小时」是 `TRAE_RATE_LIMIT_FALLBACK_MS` 猜的——上游并没有
 * 告诉我们真实窗口。实测用户能在 TRAE 里正常用同一账号，很可能真实限制
 * 只有几十秒。所以「全限流时再试一次最早恢复的那个」不只是兜底，
 * 也是对错误猜测的自我纠正。
 *
 * ## 改动（三处，全部精确文本替换）
 *
 *   1. `TRAE_MAX_ROTATE` 3 → 32（配合 tried 集合，实际次数受账号数限制）
 *   2. 往账号池注入 `getLeastRateLimitedAccount()`：
 *      在「当前被限流」的账号里挑恢复最早的
 *   3. 两处换号点：健康账号取不到时，回退调用上面的方法
 *
 * 幂等：已打过就跳过。锚点找不到会**报错退出**——这样上游更新包之后
 * 不会静默漏打。
 *
 *   node scripts/patch-vendor-trae-accounts.mjs
 */

import fs from 'node:fs'
import path from 'node:path'

const FILE = path.join(process.cwd(), 'vendor', 'channel-pack', 'pack.js')

if (!fs.existsSync(FILE)) {
  console.error(`找不到 ${FILE}`)
  process.exit(1)
}

let text = fs.readFileSync(FILE, 'utf8')
const before = text
const applied = []

/** 必须命中的替换；没命中就整体失败，避免「以为打了其实没打」。 */
function replaceExact(label, from, to) {
  // 先看是不是已经打过了：打过之后 `from` 已不存在，不能先判 `from`。
  if (text.includes(to)) {
    console.log(`  ${label}: 已打过，跳过`)
    return
  }
  if (!text.includes(from)) {
    console.error(`\n✗ 找不到锚点：${label}`)
    console.error('  渠道包可能已更新，请重新确认这段代码。')
    process.exit(1)
  }
  text = text.replace(from, to)
  applied.push(label)
  console.log(`  ${label}: 已替换`)
}

// ── 1. 提高单次请求的换号次数上限 ────────────────────────────────────────────
replaceExact(
  'TRAE_MAX_ROTATE 3 → 32',
  'var TRAE_MAX_ROTATE = 3;',
  'var TRAE_MAX_ROTATE = 32;',
)

// ── 2. 往账号池注入 getLeastRateLimitedAccount ──────────────────────────────
const METHOD_ANCHOR = 'async getAvailableAccount(provider, modelId, excludeAccountIds) {'

/**
 * 从 `async getAvailableAccount(` 开始做花括号配平，找到方法结尾。
 *
 * @param {string} source
 * @returns {number} 结尾 `}` 之后的下标
 */
function endOfMethod(source) {
  const start = source.indexOf(METHOD_ANCHOR)
  if (start < 0) return -1
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

if (text.includes('getLeastRateLimitedAccount(provider, modelId, excludeAccountIds)')) {
  console.log('  getLeastRateLimitedAccount: 已存在，跳过')
} else {
  const end = endOfMethod(text)
  if (end < 0) {
    console.error('\n✗ 找不到 getAvailableAccount 的方法体结尾')
    process.exit(1)
  }

  const method = `

  /**
   * 在「当前被限流」的账号里挑恢复最早的一个。
   *
   * 只在所有账号都被限流时作为**最后手段**调用：那个恢复时间是本地记录的
   * 估算值（TRAE_RATE_LIMIT_FALLBACK_MS），上游并没有给出真实窗口，
   * 真实限制往往短得多。再试一次比直接判死更接近事实。
   *
   * @returns {Promise<{entry: object, credential: object}|null>}
   */
  async getLeastRateLimitedAccount(provider, modelId, excludeAccountIds) {
    const now = Date.now();
    const candidates = this.readAccounts().filter((a) => a.provider === provider && a.enabled).filter((a) => excludeAccountIds === void 0 || !excludeAccountIds.has(a.id)).filter((a) => {
      if (!a.modelRateLimits) return false;
      const resetAt = a.modelRateLimits[modelId];
      return typeof resetAt === "number" && resetAt > now;
    }).sort((a, b) => a.modelRateLimits[modelId] - b.modelRateLimits[modelId]);
    for (const entry of candidates) {
      try {
        const resolved = await this.ctx.credentials.resolve(credentialRef(entry.credentialRef));
        if (!resolved) continue;
        return { entry, credential: JSON.parse(resolved.value) };
      } catch {
        continue;
      }
    }
    return null;
  }`

  text = `${text.slice(0, end)}${method}${text.slice(end)}`
  applied.push('注入 getLeastRateLimitedAccount')
  console.log('  注入 getLeastRateLimitedAccount: 已插入')
}

// ── 3. 账号池本身兜底：全被限流时返回恢复最早的那个 ────────────────────────
//
// 三处调用方（初始取号、非流式换号、流式换号）都走 getAvailableAccount
// 或它背后的 resolveCredential，所以在池子里兜底比改每个调用点更可靠。
replaceExact(
  '账号池全限流兜底',
  '    if (candidates.length === 0) return null;\n    const failures = [];',
  '    // 全部账号都被软限流：退而返回「恢复最早」的那个。\n'
  + '    // 那个 1 小时窗口只是本地估算（TRAE_RATE_LIMIT_FALLBACK_MS），\n'
  + '    // 上游并不保证，真实限制往往短得多；再试一次比直接判死更接近事实。\n'
  + '    if (candidates.length === 0) return this.getLeastRateLimitedAccount(provider, modelId, excludeAccountIds);\n'
  + '    const failures = [];',
)

// ── 4. 非流式换号点：健康账号取不到时回退 ──────────────────────────────────
replaceExact(
  '非流式换号点回退',
  `          const next = await this.options.accountPool.getAvailableAccount(
            this.product.id,
            options.model,
            tried
          );
          if (!next || tried.has(next.entry.id)) break;`,
  `          let next = await this.options.accountPool.getAvailableAccount(
            this.product.id,
            options.model,
            tried
          );
          if (!next || tried.has(next.entry.id)) {
            next = await this.options.accountPool.getLeastRateLimitedAccount(
              this.product.id,
              options.model,
              tried
            );
          }
          if (!next || tried.has(next.entry.id)) break;`,
)

// ── 4. 流式换号点：同上 ────────────────────────────────────────────────────
replaceExact(
  '流式换号点回退',
  `          const next = await this.options.accountPool.getAvailableAccount(
            this.product.id,
            options.model,
            triedStreamAccounts
          );
          if (next === null || next === void 0 || triedStreamAccounts.has(next.entry.id)) {
            throw new LlmError8(error.message, "QUOTA_EXCEEDED");
          }`,
  `          let next = await this.options.accountPool.getAvailableAccount(
            this.product.id,
            options.model,
            triedStreamAccounts
          );
          if (next === null || next === void 0 || triedStreamAccounts.has(next.entry.id)) {
            next = await this.options.accountPool.getLeastRateLimitedAccount(
              this.product.id,
              options.model,
              triedStreamAccounts
            );
          }
          if (next === null || next === void 0 || triedStreamAccounts.has(next.entry.id)) {
            throw new LlmError8(error.message, "QUOTA_EXCEEDED");
          }`,
)

if (text !== before) fs.writeFileSync(FILE, text, 'utf8')

// ── 第二批：限流窗口递增 + 软限流换号封顶 ────────────────────────────────────
//
// 背景：`updateModelRateLimit` 会「不让窗口变短」，所以每撞一次 4011 都把窗口
// 推到「现在 + 1 小时」。Agent 每重试一次就往后退一次，越撞越久。
//
// 现在的策略：
//   - 第一次 60 秒，之后 5 分钟 → 15 分钟 → 1 小时（按同一账号同一模型连续撞计）
//   - 软限流最多试 2 个账号就停：撞第 3~5 个不会成功，只会延长它们的窗口
//   - auth / quota 仍然遍历全池（那是真换号，有意义）
text = fs.readFileSync(FILE, 'utf8')
const beforeSecond = text

// 1) 递增窗口的档位常量
replaceExact(
  '限流窗口档位常量',
  'var TRAE_RATE_LIMIT_FALLBACK_MS = 36e5;',
  'var TRAE_RATE_LIMIT_FALLBACK_MS = 36e5;\n'
  + '// 软限流的递增窗口：60s → 5min → 15min → 1h。\n'
  + '// 上游不给真实重置时间，先短后长比一律 1 小时更接近事实。\n'
  + 'var TRAE_RATE_LIMIT_STEPS_MS = [6e4, 3e5, 9e5, 36e5];',
)

// 2) 账号池新增 noteTraeRateLimit：按连续命中次数选窗口
const SWEEP_ANCHOR = '  async sweepExpiredRateLimits() {'
if (text.includes('noteTraeRateLimit(accountId, modelId, kind)')) {
  console.log('  noteTraeRateLimit: 已存在，跳过')
} else {
  if (!text.includes(SWEEP_ANCHOR)) {
    console.error('\n✗ 找不到 sweepExpiredRateLimits 锚点')
    process.exit(1)
  }
  const method = `  /**
   * 记录一次限流，并按**连续命中次数**选择窗口长度。
   *
   * 与 updateModelRateLimit 的区别：那个是「设置某个时刻」，调用方每次都给
   * 「现在 + 1 小时」，于是每撞一次窗口就往后跳一小时。这里按次数递增：
   * 第一次 60 秒，连续撞才升到 5 分钟、15 分钟、1 小时。
   *
   * 计数只在内存里：进程重启就归零。限流本来就是短时现象，
   * 重启后按 60 秒重新估比沿用旧的长窗口更合理。
   */
  async noteTraeRateLimit(accountId, modelId, kind) {
    const now = Date.now();
    const strikes = this.rateLimitStrikes ?? (this.rateLimitStrikes = /* @__PURE__ */ new Map());
    const key = \`\${accountId}/\${modelId}\`;
    const prev = strikes.get(key);
    const nextStrikes = prev !== void 0 && prev.until > now ? prev.strikes + 1 : 1;
    const steps = TRAE_RATE_LIMIT_STEPS_MS;
    const windowMs = kind === "soft-rate" ? steps[Math.min(nextStrikes - 1, steps.length - 1)] : TRAE_RATE_LIMIT_FALLBACK_MS;
    const until = now + windowMs;
    strikes.set(key, { strikes: nextStrikes, until });
    await this.updateModelRateLimit(accountId, modelId, until);
    this.ctx.logger?.info?.(
      \`[channel-pack] 限流窗口: 账号 \${accountId} 模型 \${modelId} 第 \${nextStrikes} 次 \${Math.round(windowMs / 1000)}s\`
    );
  }
  /** 清理已过期的重置时间记录 */
  async sweepExpiredRateLimits() {
`
  text = text.replace(SWEEP_ANCHOR, method)
  applied.push('注入 noteTraeRateLimit')
  console.log('  注入 noteTraeRateLimit: 已插入')
}

// 3) 两处限流记录改走递增窗口
replaceExact(
  '非流式限流窗口递增',
  `          if (currentAccountId && recordsTraeRateLimit(lastKind)) {
            await this.options.accountPool.updateModelRateLimit(
              currentAccountId,
              options.model,
              Date.now() + TRAE_RATE_LIMIT_FALLBACK_MS
            );
          }`,
  `          if (currentAccountId && recordsTraeRateLimit(lastKind)) {
            await this.options.accountPool.noteTraeRateLimit(
              currentAccountId,
              options.model,
              lastKind
            );
          }`,
)

replaceExact(
  '流式限流窗口递增',
  `          if (currentAccountId.length > 0) {
            await this.options.accountPool.updateModelRateLimit(
              currentAccountId,
              options.model,
              Date.now() + TRAE_RATE_LIMIT_FALLBACK_MS
            );
          }`,
  `          if (currentAccountId.length > 0) {
            await this.options.accountPool.noteTraeRateLimit(
              currentAccountId,
              options.model,
              /4011/.test(String(error.message)) ? "soft-rate" : "quota-exceeded"
            );
          }`,
)

// 4) 软限流换号封顶：一次请求最多试 2 个账号
replaceExact(
  '非流式软限流封顶',
  '        const maxRotate = TRAE_MAX_ROTATE - 1;',
  '        const maxRotate = TRAE_MAX_ROTATE - 1;\n'
  + '        // 软限流是账号级的：撞第 3~5 个不会成功，只会延长它们的窗口\n'
  + '        let softHits = lastKind === "soft-rate" ? 1 : 0;',
)

replaceExact(
  '非流式软限流计数',
  `          lastKind = classifyTraeError(response.status, errorText);
          if (!shouldRotateTraeAccount(lastKind)) break;`,
  `          lastKind = classifyTraeError(response.status, errorText);
          if (lastKind === "soft-rate") {
            softHits += 1;
            if (softHits >= 2) break;
          }
          if (!shouldRotateTraeAccount(lastKind)) break;`,
)

replaceExact(
  '流式软限流计数变量',
  '    let rotateBudget = TRAE_MAX_ROTATE - 1;',
  '    let rotateBudget = TRAE_MAX_ROTATE - 1;\n'
  + '    // 软限流最多试 2 个账号（见 noteTraeRateLimit 的注释）\n'
  + '    let softRotateHits = 0;',
)

replaceExact(
  '流式软限流封顶',
  `          if (options.signal?.aborted) throw error;
          rotateBudget -= 1;`,
  `          if (options.signal?.aborted) throw error;
          if (/4011/.test(String(error.message))) {
            softRotateHits += 1;
            if (softRotateHits >= 2) throw new LlmError8(error.message, "QUOTA_EXCEEDED");
          }
          rotateBudget -= 1;`,
)

if (text !== beforeSecond) {
  fs.writeFileSync(FILE, text, 'utf8')
  console.log(`\n第二批已写入，改动 ${applied.length} 处`)
} else {
  console.log('\n第二批无需改动（全部已打过）')
}

console.log('\n策略现在是：')
console.log('  1. 优先用没被限流的账号')
console.log('  2. 一个被限流就换下一个（软限流最多试 2 个）')
console.log('  3. 全部被限流时，用恢复最早的那个再试一次')
console.log('  4. 限流窗口 60s → 5min → 15min → 1h 递增，不再每次都 1 小时')


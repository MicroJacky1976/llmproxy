/**
 * 共享配置：数据目录、端口、API key 的解析。
 *
 * 这个模块存在的理由是**一处不一致导致的真实故障**：
 *
 * CLI 用 `~/.llmproxy` 作默认目录，而 `scripts/import-credentials.mjs` 用
 * `process.cwd()/.data`。于是「按文档导入凭据再启动」会在两个不同的目录里各建
 * 一份数据——启动时看到的是空的凭据库，报「未导入」，但导入器明明说成功了。
 *
 * 同一类问题的第二个来源是空字符串：`process.env.LLMPROXY_DATA ?? 默认` 在环境变量
 * 被设为 `''` 时**不会**取默认值（空串不是 nullish），于是数据目录变成空字符串，
 * 相对路径落到 cwd 上。必须用「trim 后非空」判断，而不是 `??`。
 *
 * @module lib/config.js
 */

import path from 'node:path'
import os from 'node:os'

/**
 * 读一个环境变量，把空字符串与纯空白都当作「未设置」。
 *
 * @param {string} name
 * @returns {string|undefined}
 */
export function envOf(name) {
  const value = process.env[name]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 数据目录。
 *
 * 默认 `~/.llmproxy`。所有入口（CLI、脚本）都必须经过这里，不允许各自再写一份
 * `process.cwd()` 的 fallback。
 *
 * @returns {string} 绝对路径
 */
export function dataDirOf() {
  const configured = envOf('LLMPROXY_DATA')
  if (configured !== undefined) return path.resolve(configured)
  return path.join(os.homedir(), '.llmproxy')
}

/** 代理监听端口，默认 18900。 */
export function portOf() {
  const raw = envOf('LLMPROXY_PORT')
  if (raw === undefined) return 18900
  const port = Number(raw)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 18900
}

/** 监听地址，默认回环。 */
export function hostOf() {
  return envOf('LLMPROXY_HOST') ?? '127.0.0.1'
}

/**
 * 各数据文件的位置。
 * @returns {{dataDir: string, credentials: string, observations: string, channelState: string, apiKey: string, settings: string}}
 */
export function pathsOf() {
  const dataDir = dataDirOf()
  return {
    dataDir,
    credentials: path.join(dataDir, 'credentials.json'),
    observations: path.join(dataDir, 'observations.json'),
    apiKey: path.join(dataDir, 'api-key'),
    /** 代理自身的配置：对外模型列表、轮询策略。与渠道凭据分开存。 */
    settings: path.join(dataDir, 'settings.json'),
    /**
     * 每日签到的运行时状态：今天跑过没有、上次结果。
     *
     * 与 `settings.json` 分开：它每天都会变，混进配置文件会让用户看到
     * 「配置老是变动」，也让「配置被手改」这类判断变糊。
     */
    checkin: path.join(dataDir, 'checkin.json'),
    // 渠道包自己在 home 下再嵌一层 channel-pack/（它的 FileStore 约定）
    channelState: path.join(dataDir, 'channel-pack', 'channel-pack', 'state.json'),
  }
}

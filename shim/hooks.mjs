/**
 * Node 模块解析钩子：把 channel-pack 的裸导入重定向到本仓库的 shim。
 *
 * `vendor/channel-pack/pack.js` 里写死了四个 DSH 包的裸导入，而这些包只存在于
 * DSH 的 `app.asar` 内，普通 Node 的解析路径看不到：
 *
 *   import { Service } from "@deepseek-ai/cordis"
 *   import { credentialRef } from "@deepseek-ai/dsh-credentials"
 *   import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm"
 *   import Schema from "@deepseek-ai/schemastery"
 *
 * 做法是注册一个 ESM `resolve` 钩子：命中这四个说明符时，返回 shim 文件自己
 * 的 URL。**不修改 pack.js 一个字节**——它是上游产物，改了就没法跟随上游更新。
 *
 * 使用方式（必须在加载 pack 之前注册）：
 *
 *   import { installShimHooks } from './shim/hooks.mjs'
 *   await installShimHooks()
 *   const pack = await import('.../vendor/channel-pack/pack.js')
 *
 * @module shim/hooks.mjs
 */

import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

/** shim 目录的绝对路径。 */
const SHIM_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

/**
 * 说明符 → shim 文件名。
 *
 * 子路径（如 `@deepseek-ai/dsh-llm/error`）也一并映射到同一个文件：pack 只用
 * 根导入，但上游若改成子路径导入，这里不至于静默失败。
 */
const ALIASES = new Map([
  ['@deepseek-ai/cordis', 'cordis.js'],
  ['@deepseek-ai/schemastery', 'schemastery.js'],
  ['@deepseek-ai/dsh-llm', 'dsh-llm.js'],
  ['@deepseek-ai/dsh-credentials', 'dsh-credentials.js'],
])

/**
 * 把说明符解析成 shim 的 file URL，或返回 null 表示「不归我管」。
 * @param {string} specifier
 * @returns {string|null}
 */
export function shimUrlFor(specifier) {
  const direct = ALIASES.get(specifier)
  if (direct !== undefined) return pathToFileURL(path.join(SHIM_DIR, direct)).href
  // 子路径形式：@deepseek-ai/<pkg>/<sub> 归到 <pkg> 的 shim
  for (const [bare, file] of ALIASES) {
    if (specifier.startsWith(`${bare}/`)) return pathToFileURL(path.join(SHIM_DIR, file)).href
  }
  return null
}

/**
 * `resolve` 钩子。同步优先（`resolveSync`）不够用——`register()` 的 ESM 钩子
 * 只支持异步 `resolve`，所以我们提供异步版本。
 *
 * @param {string} specifier
 * @param {object} context
 * @param {(specifier: string, context: object) => Promise<object>} nextResolve
 */
export async function resolve(specifier, context, nextResolve) {
  const shim = shimUrlFor(specifier)
  if (shim !== null) return { url: shim, shortCircuit: true, format: 'module' }
  return nextResolve(specifier, context)
}

/**
 * 注册钩子。
 *
 * 钩子通过 `register()` 在**独立的线程**里运行，因此它无法看到调用方后来修改的
 * 模块状态，但它可以 import 这个文件——`shimUrlFor` 是纯函数，没有问题。
 *
 * @returns {Promise<void>}
 */
export async function installShimHooks() {
  register(import.meta.url, pathToFileURL(SHIM_DIR + path.sep))
}

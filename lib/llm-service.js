/**
 * LLM 服务：`ctx.llm` 的独立实现。
 *
 * channel-pack 只在这个服务上做三件事（静态清点确认）：
 *
 *   - `registerAdapter(providers, adapter)`（每提供方一次，共 13 次）；
 *   - `listProviders()`——把已注册的路由名读回来；
 *   - `listModels(provider)`——读某个路由的模型目录。
 *
 * 真实 LlmRuntime 还有 `prepareCall` / `stream` / `resolveModelInfo` 等一整套调用链，
 * 但那是**消费方**用的（agent 循环），channel-pack 自己不调用它们。因此这里的实现
 * 先只覆盖注册表 + 目录读取；真正的推理调用由本仓库的代理层直接驱动适配器的
 * `prepareCall()`，见 `lib/router.js`。
 *
 * 这样切分的好处：渠道适配器只依赖它们真正用到的那一小片接口，而调用链握在我们自己
 * 手里，将来换成「固定模型名 + 自动选路」时不需要动 shim。
 *
 * @module lib/llm-service.js
 */

import { LlmError, resolveRetryPolicy } from '../shim/dsh-llm.js'

/**
 * 一个已注册的路由。
 * @typedef {object} Registration
 * @property {string} provider - 路由 id
 * @property {{id: string, name: string}} info - `providerInfo()` 的返回值
 * @property {object} retryPolicy - 已解析的重试策略
 * @property {object} adapter - 适配器实例
 */

/**
 * 适配器注册表。
 *
 * 与真实 LlmRuntime 的语义保持一致的地方：注册时**校验**（provider 名非空、
 * `providerInfo()` 返回的 id 必须等于路由名、name 非空、同名路由不可重复注册），
 * 因为 pack 的 13 个适配器就是靠这套校验在真实 DSH 上工作的——放宽校验会让
 * 一个写错的适配器在调用时才炸，而不是在注册时说清楚。
 */
export class LlmService {
  /** @param {{logger?: object}} [options] */
  constructor(options = {}) {
    /** @type {Map<string, Registration>} */
    this.adapters = new Map()
    this.logger = options.logger ?? console
  }

  /**
   * `registerAdapter(providers, adapter)`
   *
   * @param {string[]} providers
   * @param {object} adapter
   * @returns {(() => void) & {replace?: (next: string[]) => void}} 撤销句柄
   */
  registerAdapter(providers, adapter) {
    if (!Array.isArray(providers) || providers.length === 0) {
      throw new LlmError('an adapter must register at least one provider', 'INVALID_ADAPTER')
    }
    if (adapter === null || typeof adapter !== 'object') {
      throw new LlmError('an adapter must be an object', 'INVALID_ADAPTER')
    }
    // 先全量校验再提交：真实实现是 all-or-nothing，半个注册会让路由表处于
    // 「有的 provider 有适配器、有的没有」的中间态。
    const prepared = []
    const seen = new Set()
    for (const provider of providers) {
      if (typeof provider !== 'string' || provider.length === 0) {
        throw new LlmError('adapter provider names must be non-empty', 'INVALID_ADAPTER')
      }
      if (seen.has(provider)) {
        throw new LlmError(`an adapter for provider "${provider}" is already registered by this call`, 'DUPLICATE_ADAPTER')
      }
      if (this.adapters.has(provider)) {
        throw new LlmError(`an adapter for provider "${provider}" is already registered`, 'DUPLICATE_ADAPTER')
      }
      const info = adapter.providerInfo(provider)
      if (typeof info?.id !== 'string' || info.id !== provider || typeof info?.name !== 'string' || info.name.length === 0) {
        throw new LlmError(`adapter metadata for provider "${provider}" must preserve its id and have a non-empty name`, 'INVALID_ADAPTER')
      }
      seen.add(provider)
      let retryPolicy
      try {
        retryPolicy = resolveRetryPolicy(adapter.providerRetryPolicy?.(provider), `llm: provider "${provider}" retryPolicy`)
      } catch (error) {
        // 真实实现也是在这里抛，说明是适配器自己的策略写错了。
        throw new LlmError(`provider "${provider}" declared an invalid retry policy: ${error?.message ?? error}`, 'INVALID_CONFIG')
      }
      prepared.push({ provider, info: { id: info.id, name: info.name }, retryPolicy, adapter })
    }
    for (const registration of prepared) this.adapters.set(registration.provider, registration)
    this.emitUpdated()

    const owned = new Set(prepared.map(entry => entry.provider))
    const dispose = () => {
      for (const provider of owned) this.adapters.delete(provider)
      owned.clear()
      this.emitUpdated()
    }
    /** 真实实现支持原子替换路由集；pack 里没用到，但保留以对齐契约。 */
    dispose.replace = next => {
      if (owned.size === 0) throw new LlmError('a disposed adapter registration cannot replace its routes', 'REGISTRATION_DISPOSED')
      for (const provider of owned) this.adapters.delete(provider)
      owned.clear()
      const added = this.registerAdapter(next, adapter)
      for (const provider of next) owned.add(provider)
      return added
    }
    return dispose
  }

  /** 广播拓扑变化，让上层刷新目录缓存。 */
  emitUpdated() {
    this.onUpdated?.(this.listProviders())
  }

  /**
   * `listProviders()`
   * @returns {Array<{id: string, name: string}>}
   */
  listProviders() {
    return [...this.adapters.values()].map(({ info }) => ({ ...info }))
  }

  /**
   * `listModels(provider)`
   * @param {string} provider
   */
  async listModels(provider) {
    const registration = this.registration(provider)
    const models = await registration.adapter.listModels(provider)
    const seen = new Set()
    const out = []
    for (const model of Array.isArray(models) ? models : []) {
      // 真实实现会在这里拒绝畸形条目（这是它防止目录爆掉的唯一一处校验）。
      if (typeof model?.provider !== 'string' || model.provider !== provider) continue
      if (typeof model?.id !== 'string' || model.id.length === 0) continue
      if (typeof model?.name !== 'string' || model.name.length === 0) continue
      if (seen.has(model.id)) continue
      seen.add(model.id)
      out.push({
        provider: model.provider,
        id: model.id,
        name: model.name,
        ...model.description === undefined ? {} : { description: model.description },
        ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
      })
    }
    return out
  }

  /**
   * 取一个已注册的路由，未注册时抛出与真实实现同码的错误。
   * @param {string} provider
   * @returns {Registration}
   */
  registration(provider) {
    const registration = this.adapters.get(provider)
    if (registration === undefined) {
      throw new LlmError(`no adapter registered for provider "${provider}"`, 'NO_ADAPTER')
    }
    return registration
  }

  /** 已注册路由的 id 列表。 */
  providers() {
    return [...this.adapters.keys()]
  }

  /** 供代理层取适配器；等价于 `registration(provider).adapter`。 */
  adapterFor(provider) {
    return this.registration(provider).adapter
  }
}

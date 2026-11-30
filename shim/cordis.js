/**
 * `@deepseek-ai/cordis` 的最小独立实现。
 *
 * channel-pack 需要的是 Cordis 的**服务容器语义**，不是它的响应式系统。实际用到的
 * 只有七样东西（数字来自对 pack.js 的静态清点）：
 *
 *   - `Service` 基类，渠道的服务都 `extends Service`（13 处）；
 *   - `ctx.logger`（190 次调用）；
 *   - `ctx.effect(fn)`（11 次）—— 注册可撤销的资源，dispose 时执行；
 *   - `ctx.get(name, strict?)`（8 次）—— 取一个服务，`strict: false` 时不存在返回 undefined；
 *   - `ctx.inject(deps, callback)`（2 次）—— 依赖就绪后开一条子 scope；
 *   - `ctx.emit(event, ...args)`（3 次）；
 *   - `ctx.provide(name, value)`（1 次）—— 把账号池暴露出去。
 *
 * 真实 Cordis 里这些是 fiber（协程化的生命周期）与响应式依赖图。这里实现为普通的
 * 对象图 + 显式 dispose 栈：对 channel-pack 的用法来说，语义差别只在「服务在
 * 什么时候被 provide」。因此 {@link Context} 采用**共享注册表**：`inject` 建子 scope
 * 时继承父 scope 的注册表，子 scope 的 `provide` 也写回同一张表，父 scope 就能看到
 * 子 scope 提供的服务——这正是 pack 里 `apply()` 结尾 `ctx.provide('accountPool', pool)`
 * 之后、外层立即 `scoped.get('accountPool', false)` 能读到它的原因。
 *
 * @module shim/cordis
 */

/** 事件监听器的类型。 */
/** @typedef {(this: any, ...args: any[]) => any} Listener */

/**
 * 所有渠道服务的基类。
 *
 * 真实 Cordis 的 `Service` 构造签名是 `(ctx, name)`，并把自己注册到
 * `ctx[Service.provide]`。这里做同样的事：构造即注册，这样 `new CodeArtsAuth(ctx)`
 * 之后 `ctx.get('codeArtsAuth')` 就能取到——pack 里对部分服务正是这么用的。
 */
export class Service {
  /**
   * @param {Context} ctx
   * @param {string} [name] - 服务名；缺省时取构造函数的静态 `provide`
   */
  constructor(ctx, name) {
    /** @type {Context} */
    this.ctx = ctx
    const registered = name ?? this.constructor.provide
    if (typeof registered === 'string' && registered !== '') {
      this.name = registered
      this[Service.provide] = registered
      ctx.provide(registered, this)
    }
  }

  /**
   * 真实 Cordis 用它把实例挂进 `ctx[name]`。这里保留同名符号，让
   * `class X extends Service { static provide = 'x' }` 的写法继续生效。
   */
  static provide = undefined

  /** 服务名，由子类或构造参数给。 */
  name = ''

  /** 撤销本服务的资源。子类可覆盖；基类只负责从注册表里摘除自己。 */
  dispose() {
    if (this.name !== '') this.ctx.unprovide(this.name, this)
  }
}

/** `Service.provide` 的符号键，与真实 Cordis 同名，便于迁移。 */
Service.provide = Symbol.for('cordis.service.provide')

/**
 * 一个作用域：服务注册表 + dispose 栈 + 事件表。
 *
 * 父子 scope **共享** `registry` 与 `events`（见模块注释：这是 pack 的
 * `provide`/`get` 时序能成立的前提），各自持有自己的 dispose 栈，所以子 scope
 * 被销毁时只撤销自己注册的资源。
 */
export class Context {
  /**
   * @param {object} [options]
   * @param {Context} [options.parent] - 父 scope
   * @param {Record<string, any>} [options.services] - 初始服务，直接写进注册表
   * @param {object} [options.logger]
   */
  constructor(options = {}) {
    const parent = options.parent
    /** @type {Context|null} */
    this.parent = parent ?? null
    /** 与父 scope 共享，见模块注释。 */
    this.registry = parent?.registry ?? new Map()
    /** 与父 scope 共享。 */
    this.events = parent?.events ?? new Map()
    /** 本 scope 自己的撤销栈，后进先出。 */
    this.effects = []
    /** 已销毁标记，防止重复执行撤销。 */
    this.disposed = false
    /** 本 scope 的标识，只用于日志。 */
    this.scopeId = options.scopeId ?? `scope-${Context.nextScopeId++}`
    /** 子 scope 列表，销毁本 scope 时一并销毁。 */
    this.children = new Set()
    /**
     * 服务别名表：真实 Cordis 允许 `ctx.llm` 这种属性式访问。这里用一个固定的
     * 代理列表把常见服务名接到注册表上；未列出的走 `ctx.get()`。
     */
    this.logger = options.logger ?? parent?.logger ?? createLogger()
    for (const [name, value] of Object.entries(options.services ?? {})) {
      this.registry.set(name, value)
    }
    // 把已经在注册表里的服务挂成本 scope 的属性，让 `ctx.credentials` /
    // `ctx.llm` / `ctx.connection` 这些直接属性读到的不是 undefined。
    // pack 里对这三者都有 `ctx.<name>` 形式的访问。
    this.exposeRegistry()
    if (this.parent !== null) this.parent.children.add(this)
  }

  /**
   * 把注册表里已有的服务挂成实例属性。
   *
   * 这是一个折中：真实 Cordis 用 Proxy 拦截属性访问，这里在已知时机
   * （构造、`provide`）同步一次。pack 的访问时序都能被这两处覆盖。
   * 已存在的自有属性（如 `logger`）不被覆盖。
   */
  exposeRegistry() {
    for (const [name, value] of this.registry) {
      if (Object.prototype.hasOwnProperty.call(this, name)) continue
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue
      this[name] = value
    }
  }

  /**
   * 注册一个服务。真实 Cordis 里 provide 由服务自己的 fiber 完成；这里直接写表。
   *
   * @param {string} name
   * @param {any} value
   * @returns {any} 传入的值，便于链式使用
   */
  provide(name, value) {
    this.registry.set(name, value)
    if (!Object.prototype.hasOwnProperty.call(this, name) || this[name] === undefined) {
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) this[name] = value
    }
    return value
  }

  /**
   * 摘除一个服务。只有当前值仍是该实例时才摘，避免覆盖别人后提供的新值。
   * @param {string} name
   * @param {any} [expected]
   */
  unprovide(name, expected) {
    const current = this.registry.get(name)
    if (expected !== undefined && current !== expected) return
    this.registry.delete(name)
    if (this[name] === expected) delete this[name]
  }

  /**
   * 取一个服务。
   *
   * **语义已对照真实 Cordis 4.1.0 的 `ReflectService.get()` 核实**：未提供时一律
   * 返回 `undefined`，绝不抛错。`strict` 只控制一件事——是否返回「尚未激活」的
   * 服务提供者（真实实现里是 `fiber.state !== ACTIVE` 时跳过）。也就是说
   * `strict` 是**可用性过滤**，不是「缺失即报错」。
   *
   * 这一点很关键：pack 里 `readService()` 就是 `ctx.get(key)`，然后对返回值做
   * `?.` 判断和降级。若这里抛错，`resolveChannelPackHome` 这类「软取 + 后备」
   * 的代码会直接崩掉——第一版就踩了这个坑。
   *
   * @param {string} name
   * @param {boolean} [strict] - 为 true 时跳过尚未就绪的服务；缺省 true
   * @returns {any}
   */
  get(name, strict = true) {
    const entry = this.registry.get(name)
    if (entry === undefined) return undefined
    // 本 shim 的 provide 是同步写表，没有「pending fiber」这一状态；
    // 但为对齐语义，允许登记一个 `pending` 标记，strict 时视为尚未就绪。
    if (strict && this.pendingServices?.has(name) === true) return undefined
    return entry
  }

  /**
   * 注册一个可撤销的资源。`fn` 的返回值若是一个函数，会在 dispose 时调用；
   * 若返回一个生成器，也会被驱动到 `yield` 的撤销函数（真实 Cordis 的
   * `ctx.effect(function*(){ ... yield () => cleanup() })` 写法）。
   *
   * @param {Function} fn
   * @param {string} [label] - 仅用于日志
   * @returns {() => void} 手动撤销句柄
   */
  effect(fn, label) {
    if (this.disposed) {
      const error = new Error(`cordis: effect("${label ?? 'anonymous'}") registered on a disposed scope`)
      error.name = 'ContextDisposedError'
      throw error
    }
    const disposers = []
    let result
    try {
      result = fn()
    } catch (error) {
      this.logger.warn?.(`cordis: effect("${label ?? 'anonymous'}") threw while registering: ${String(error)}`)
      throw error
    }
    if (typeof result === 'function') {
      disposers.push(result)
    } else if (result !== null && typeof result === 'object' && typeof result.next === 'function') {
      // 生成器：跑最后一个 yield 出来的撤销函数（真实 Cordis 的含义）。
      const generator = result
      let step = generator.next()
      while (step.done !== true) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = generator.next()
      }
      if (typeof step.value === 'function') disposers.push(step.value)
    }
    const dispose = () => {
      for (const disposer of disposers.splice(0)) {
        try {
          disposer()
        } catch (error) {
          this.logger.warn?.(`cordis: effect("${label ?? 'anonymous'}") dispose threw: ${String(error)}`)
        }
      }
    }
    this.effects.push(dispose)
    return dispose
  }

  /**
   * 依赖就绪后开一条子 scope。
   *
   * 真实 Cordis 会把这条 fiber 挂起直到依赖全部 provide；这里因为服务在构造时
   * 就写进了共享注册表，所以「检查 + 立即执行」等价于「就绪后执行」——除非依赖
   * 确实缺失，那时按真实 Cordis 的行为**挂起**（不执行、不报错），并把依赖名记下来
   * 供诊断。
   *
   * @param {string[]} deps
   * @param {(scope: Context) => void} callback
   * @returns {Context|null} 子 scope；依赖缺失时为 null（已挂起）
   */
  inject(deps, callback) {
    const missing = deps.filter(name => this.registry.get(name) === undefined)
    if (missing.length > 0) {
      this.logger.warn?.(`cordis: inject([${deps.join(', ')}]) is pending — missing: ${missing.join(', ')}`)
      this.pendingInjects ??= []
      this.pendingInjects.push({ deps, callback, missing })
      return null
    }
    const scope = new Context({ parent: this, logger: this.logger })
    try {
      callback(scope)
    } catch (error) {
      scope.dispose()
      throw error
    }
    return scope
  }

  /**
   * 触发一个事件。监听器的返回值被忽略，与 `emit` 语义一致；异常被隔离，
   * 一个坏监听器不该让事件源失败。
   *
   * @param {string} event
   * @param {...any} args
   */
  emit(event, ...args) {
    const listeners = this.events.get(event)
    if (listeners === undefined) return
    for (const listener of [...listeners]) {
      try {
        const returned = listener.apply(this, args)
        if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') {
          Promise.resolve(returned).catch(error => {
            this.logger.warn?.(`cordis: async "${event}" listener failed: ${String(error)}`)
          })
        }
      } catch (error) {
        this.logger.warn?.(`cordis: "${event}" listener failed: ${String(error)}`)
      }
    }
  }

  /**
   * 订阅一个事件。
   * @param {string} event
   * @param {Listener} listener
   * @returns {() => void} 取消订阅
   */
  on(event, listener) {
    const listeners = this.events.get(event) ?? new Set()
    listeners.add(listener)
    this.events.set(event, listeners)
    return () => { listeners.delete(listener) }
  }

  /** `ctx.off`：`ctx.on` 的逆操作。 */
  off(event, listener) {
    this.events.get(event)?.delete(listener)
  }

  /** 挂载一个子插件：等价于 `plugin.apply(ctx, config)`。 */
  plugin(plugin, config) {
    if (typeof plugin === 'function') plugin(this, config)
    else if (typeof plugin?.apply === 'function') plugin.apply(this, config)
    return this
  }

  /**
   * 销毁本 scope：先销毁子 scope，再按后进先出执行本 scope 的撤销栈。
   * 幂等。
   */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const child of [...this.children]) child.dispose()
    this.children.clear()
    for (const dispose of this.effects.splice(0).reverse()) {
      try {
        dispose()
      } catch (error) {
        this.logger.warn?.(`cordis: dispose threw: ${String(error)}`)
      }
    }
    if (this.parent !== null) this.parent.children.delete(this)
  }
}

/** 生成 scope 编号。 */
Context.nextScopeId = 1

/**
 * 一个最小 logger：写 stdout/stderr，带级别前缀。
 *
 * 真实 Cordis 的 logger 有 `ctx.logger.info/warn/error/debug`，且 pack 用了
 * 反引号模板字符串传参（`ctx.logger.warn(\`...\`)`）。这里全部兼容。
 *
 * @param {{level?: string, silent?: boolean}} [options]
 */
export function createLogger(options = {}) {
  const silent = options.silent === true
  const write = (stream, level, args) => {
    if (silent) return
    const text = args.map(value => (typeof value === 'string' ? value : safeStringify(value))).join(' ')
    stream.write(`${new Date().toISOString()} [${level}] ${text}\n`)
  }
  return {
    level: options.level ?? 'info',
    info: (...args) => write(process.stdout, 'info', args),
    warn: (...args) => write(process.stderr, 'warn', args),
    error: (...args) => write(process.stderr, 'error', args),
    debug: (...args) => { if (options.level === 'debug') write(process.stdout, 'debug', args) },
  }
}

/** `JSON.stringify` 的安全版本：循环引用与 BigInt 都不抛。 */
function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

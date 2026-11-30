/**
 * `connection` 服务：让 channel-pack 的 RPC 端点能被挂载与调用。
 *
 * ## 这一层为什么是关键
 *
 * channel-pack 的**全部管理能力**——账号列表、登录、短信验证码、积分领取、模型黑名单、
 * 渠道启停——都是通过一套 RPC 暴露的，而它只在 `connection.fetch.register()` 可用时
 * 才注册：
 *
 *     ctx.inject(["connection"], connectionCtx => {
 *       registerChannelPackEndpoints(connectionCtx, ...)
 *     })
 *     // 里面第一件事就是：
 *     if (!connection || typeof connection.fetch.register !== "function") {
 *       ctx.logger.warn("connection.fetch not available, RPC endpoints not registered")
 *       return
 *     }
 *
 * 所以没有这个服务，13 个渠道的**模型**能用，但**一个管理接口都没有**——
 * 这正是第一版的状态（shim 把 `inject(['connection'])` 记成 pending）。
 * 配置页要做的每一件事都走这些 RPC，因此必须先把它补上。
 *
 * ## 语义
 *
 * DSH 的 `connection` 是一个请求拦截器：插件声明「这个路径的请求交给我」，
 * 宿主在派发前先问它。这里不需要拦截任何真实流量——我们只借用它的注册表，
 * 然后自己按 `(path, method)` 直接调用注册进来的 handler。
 *
 * 注册的 handler 收一个标准 `Request`、返回标准 `Response`，所以这套接口
 * 干净得可以直接接到 HTTP 上：见 `lib/rpc.js` 的 `dispatch`。
 *
 * @module lib/connection.js
 */

/**
 * 一个可拦截的路径注册表。
 *
 * 与真实 `connection.fetch` 的契约保持一致的最小集合：`register(options)`。
 * `options.path` + `options.methods` 决定它接哪些请求。
 */
export class ConnectionService {
  constructor({ logger } = {}) {
    this.logger = logger ?? console
    /** @type {Array<{path: string, methods: string[], fetch: Function, dispose: Function}>} */
    this.routes = []
    // pack 里用的是 `ctx.connection ?? ctx.get('connection')` 然后读 `.fetch.register`，
    // 所以 fetch 必须挂在实例上而不是返回一个新对象。
    this.fetch = {
      register: options => this.register(options),
    }
  }

  /**
   * 注册一个 handler。返回撤销函数（pack 自己不用它，但契约里有）。
   *
   * @param {object} options
   * @param {string} options.path
   * @param {string[]} [options.methods]
   * @param {(request: Request) => Promise<Response>|Response} options.fetch
   * @returns {() => void}
   */
  register(options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('connection.fetch.register: options must be an object')
    }
    if (typeof options.path !== 'string' || options.path === '') {
      throw new TypeError('connection.fetch.register: path must be a non-empty string')
    }
    if (typeof options.fetch !== 'function') {
      throw new TypeError('connection.fetch.register: fetch must be a function')
    }
    const methods = Array.isArray(options.methods) && options.methods.length > 0
      ? options.methods.map(method => String(method).toUpperCase())
      : ['GET']
    const entry = {
      path: options.path,
      methods,
      fetch: options.fetch,
      dispose: () => {
        const index = this.routes.indexOf(entry)
        if (index !== -1) this.routes.splice(index, 1)
      },
    }
    this.routes.push(entry)
    this.logger.info?.(`connection: registered ${methods.join('/')} ${options.path}`)
    return entry.dispose
  }

  /**
   * 派发一个请求到最匹配的 handler。
   *
   * @param {string} path - 请求路径（不含查询串）
   * @param {Request} request
   * @returns {Promise<Response|null>} 没有匹配的 handler 时返回 null
   */
  async dispatch(path, request) {
    const method = request.method.toUpperCase()
    for (const entry of this.routes) {
      if (entry.path !== path) continue
      if (!entry.methods.includes(method)) continue
      return entry.fetch(request)
    }
    return null
  }

  /** 已注册的路径，供诊断。 */
  describe() {
    return this.routes.map(entry => `${entry.methods.join('/')} ${entry.path}`)
  }
}

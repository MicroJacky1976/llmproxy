/**
 * HTTP 服务：对外 OpenAI 兼容接口 + 配置页 API + 静态页面。
 *
 * 三个面：
 *
 * - `/v1/*`        —— 给客户端用的推理接口。模型名由配置列表决定。
 * - `/api/admin/*` —— 给配置页用的管理接口（渠道、登录、列表）。
 * - `/`            —— 配置页本身（单页，无构建步骤）。
 *
 * ## 鉴权
 *
 * 推理接口与管理接口用**同一个 key**（`api-key` 文件）。这样只有一个凭据要管，
 * 而且「谁能调代理」与「谁能改代理配置」在单机场景下本来就是同一权限级。
 * 如果将来要多用户，再拆不迟——现在拆只是多一个要同步的 secret。
 *
 * ## 协议转换
 *
 * OpenAI 的消息/工具形态与渠道适配器期望的形态不同，两处转换都在这里：
 * `toHarnessMessages` / `toHarnessTools`。它们各自对应一次实测故障，见注释。
 *
 * @module lib/server.js
 */

import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'

/** 最近的选路决策保留条数（诊断用）。 */
const DECISION_HISTORY = 50

/**
 * 把 OpenAI 形态的消息转成渠道适配器期望的 harness 消息形态。
 *
 * 适配器的消息投影认的是**内容块数组**（`[{type:'text', text:'…'}]`）。
 * 第一版把 `{role:'user', content:'你好'}` 直接透传，结果模型回了一句
 * 「我看不到你的问题」——请求成功了，但模型看到的是一句空话。
 * 这是最难发现的那类 bug：没有报错，只有答非所问。
 *
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
export function toHarnessMessages(messages) {
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    const content = message.content
    const blocks = []

    if (typeof content === 'string') {
      if (content !== '') blocks.push({ type: 'text', text: content })
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part === null || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string') {
          blocks.push({ type: 'text', text: part.text })
        } else if (part.type === 'image_url' || part.type === 'input_image') {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
          if (typeof url === 'string' && url !== '') {
            blocks.push({ type: 'image', url, ...mediaTypeOf(url) === undefined ? {} : { mediaType: mediaTypeOf(url) } })
          }
        } else if (typeof part.text === 'string') {
          blocks.push({ type: 'text', text: part.text })
        }
      }
    }

    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      if (call === null || typeof call !== 'object') continue
      blocks.push({
        type: 'tool-call',
        id: typeof call.id === 'string' ? call.id : '',
        name: typeof call.function?.name === 'string' ? call.function.name : '',
        arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : '',
      })
    }

    const converted = { role, content: blocks }
    if (role === 'tool' && typeof message.tool_call_id === 'string') converted.toolCallId = message.tool_call_id
    if (typeof message.name === 'string' && message.name !== '') converted.name = message.name
    out.push(converted)
  }
  return out
}

/** 从 data URL 里读 media type。 */
function mediaTypeOf(url) {
  const match = /^data:([^;,]+)[;,]/.exec(url)
  return match === null ? undefined : match[1]
}

/**
 * 把 OpenAI 形态的工具定义转成渠道适配器期望的扁平形态。
 *
 * OpenAI 是 `[{type:'function', function:{name, description, parameters}}]`，
 * 适配器要 `[{name, description, parameters}]`。直接透传会让 Qoder 适配器里的
 * `tool.description.length` 对 `undefined` 取属性，抛 TypeError 变成 502。
 *
 * @param {Array<object>} tools
 * @returns {Array<{name: string, description: string, parameters: object}>}
 */
export function toHarnessTools(tools) {
  const out = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const fn = tool.type === 'function' && tool.function !== null && typeof tool.function === 'object'
      ? tool.function
      : tool
    const name = typeof fn.name === 'string' ? fn.name.trim() : ''
    if (name === '') continue
    const description = typeof fn.description === 'string' ? fn.description : ''
    const parameters = fn.parameters !== null && typeof fn.parameters === 'object'
      ? fn.parameters
      : { type: 'object', properties: {} }
    out.push({ name, description, parameters })
  }
  return out
}

/**
 * 从 OpenAI 请求体里取出需要的字段。
 *
 * @param {any} body
 * @returns {{ok: true, request: object} | {ok: false, message: string}}
 */
export function parseChatRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'the request body must be a JSON object' }
  }
  const model = typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : ''
  if (model === '') return { ok: false, message: 'missing "model": use one of the ids from your model list' }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { ok: false, message: '"messages" must be a non-empty array' }
  }
  const tools = toHarnessTools(body.tools)
  const request = {
    model,
    messages: toHarnessMessages(body.messages),
    stream: body.stream === true,
    ...Number.isFinite(body.max_tokens) && body.max_tokens > 0 ? { maxTokens: Math.trunc(body.max_tokens) } : {},
    ...Number.isFinite(body.max_completion_tokens) && body.max_completion_tokens > 0
      ? { maxTokens: Math.trunc(body.max_completion_tokens) }
      : {},
    ...typeof body.reasoning_effort === 'string' && body.reasoning_effort !== ''
      ? { reasoningEffort: body.reasoning_effort }
      : {},
    ...tools.length > 0 ? { tools } : {},
  }
  return { ok: true, request }
}

/**
 * 把 harness chunk 流翻译成 OpenAI 的 SSE 帧 / 完整响应。
 */
export class ChatCompletionsWriter {
  /**
   * @param {object} options
   * @param {string} options.model - 调用方请求的模型名
   */
  constructor({ model }) {
    this.model = model
    this.id = `chatcmpl-${crypto.randomUUID()}`
    this.created = Math.floor(Date.now() / 1000)
    this.roleSent = false
    this.text = ''
    this.reasoning = ''
    this.toolCalls = new Map()
    this.finishReason = null
    this.failure = null
    this.usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  }

  /** 一帧 SSE。 */
  frame(delta, finishReason = null) {
    return `data: ${JSON.stringify({
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`
  }

  /**
   * 吃一个 chunk，吐出零个或多个 SSE 帧。
   * @param {object} chunk
   * @returns {string}
   */
  push(chunk) {
    switch (chunk?.type) {
      case 'text-delta': {
        if (typeof chunk.text !== 'string' || chunk.text === '') return ''
        this.text += chunk.text
        return `${this.takeRole()}${this.frame({ content: chunk.text })}`
      }
      case 'reasoning-delta': {
        if (typeof chunk.text !== 'string' || chunk.text === '') return ''
        this.reasoning += chunk.text
        // `reasoning_content` 是非标准但被广泛接受的字段（DeepSeek / vLLM 同款）。
        return `${this.takeRole()}${this.frame({ reasoning_content: chunk.text })}`
      }
      case 'tool-call-delta': {
        const index = this.toolIndex(chunk)
        const entry = this.toolCalls.get(index) ?? { id: '', name: '', arguments: '' }
        if (typeof chunk.id === 'string' && chunk.id !== '') entry.id = chunk.id
        if (typeof chunk.name === 'string' && chunk.name !== '') entry.name = chunk.name
        if (typeof chunk.argumentsDelta === 'string') entry.arguments += chunk.argumentsDelta
        this.toolCalls.set(index, entry)
        return `${this.takeRole()}${this.frame({
          tool_calls: [{
            index,
            ...entry.id === '' ? {} : { id: entry.id },
            type: 'function',
            function: {
              ...entry.name === '' ? {} : { name: entry.name },
              arguments: typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '',
            },
          }],
        })}`
      }
      case 'usage': {
        const usage = chunk.usage ?? {}
        this.usage = {
          prompt_tokens: Number(usage.inputTokens) || 0,
          completion_tokens: Number(usage.outputTokens) || 0,
          total_tokens: Number(usage.totalTokens) || 0,
        }
        return ''
      }
      case 'finish': {
        const reason = chunk.reason ?? {}
        if (reason.kind === 'stop') {
          this.finishReason = this.toolCalls.size > 0 ? 'tool_calls' : 'stop'
        } else if (reason.kind === 'aborted') {
          this.finishReason = 'stop'
        } else {
          this.finishReason = 'error'
          this.failure = reason.failure ?? { message: 'the model failed without a message' }
        }
        return ''
      }
      default:
        return ''
    }
  }

  /** 首个增量前先发一个带 role 的帧，客户端靠它初始化消息。 */
  takeRole() {
    if (this.roleSent) return ''
    this.roleSent = true
    return this.frame({ role: 'assistant', content: '' })
  }

  /** 工具调用的稳定序号。 */
  toolIndex(chunk) {
    if (Number.isInteger(chunk.index) && chunk.index >= 0) return chunk.index
    if (this.toolCalls.size === 0) return 0
    for (const [index, entry] of this.toolCalls) {
      if (entry.id !== '' && entry.id === chunk.id) return index
    }
    return this.toolCalls.size
  }

  /** 流末尾的终止帧。失败时按 OpenAI 的错误帧形状给出。 */
  end() {
    if (this.failure !== null) {
      return `data: ${JSON.stringify({
        error: {
          message: String(this.failure.message ?? 'the model failed'),
          type: 'upstream_error',
          code: String(this.failure.code ?? 'UNKNOWN'),
        },
      })}\n\ndata: [DONE]\n\n`
    }
    const final = this.frame({}, this.finishReason ?? 'stop')
    const usage = `data: ${JSON.stringify({
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [],
      usage: this.usage,
    })}\n\n`
    return `${final}${usage}data: [DONE]\n\n`
  }

  /** 非流式响应体。 */
  completion() {
    if (this.failure !== null) return null
    const message = { role: 'assistant', content: this.text }
    if (this.reasoning !== '') message.reasoning_content = this.reasoning
    if (this.toolCalls.size > 0) {
      message.tool_calls = [...this.toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, entry]) => ({
          id: entry.id === '' ? `call_${index}` : entry.id,
          type: 'function',
          function: { name: entry.name, arguments: entry.arguments },
        }))
    }
    return {
      id: this.id,
      object: 'chat.completion',
      created: this.created,
      model: this.model,
      choices: [{
        index: 0,
        message,
        finish_reason: this.toolCalls.size > 0 ? 'tool_calls' : 'stop',
      }],
      usage: this.usage,
    }
  }
}

/** 读一个 JSON 请求体，带大小上限。 */
async function readJsonBody(req, limitBytes = 16 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limitBytes) {
      const error = new Error(`request body exceeds ${limitBytes} bytes`)
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error('the request body is not valid JSON')
    error.status = 400
    throw error
  }
}

/** 统一的 JSON 响应。 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 建 HTTP 服务。
 *
 * @param {object} options
 * @param {import('./runtime.js').ChannelRuntime} options.runtime
 * @param {import('./poller.js').ModelList} options.list
 * @param {import('./settings.js').SettingsStore} options.settings
 * @param {Map<string, Function>} [options.adminRoutes]
 * @param {string} [options.staticDir] - 配置页目录
 * @param {string} [options.apiKey] - 空字符串表示不鉴权
 * @param {object} [options.logger]
 */
export function createProxyServer({ runtime, list: initialList, settings, adminRoutes, staticDir, apiKey, logger }) {
  const decisions = []
  /**
   * 当前生效的模型列表。
   *
   * ⚠ 这里必须每次都从 `settings.list` 读，不能捕获启动时的那个实例。
   * 实测缺陷：`SettingsStore.save()` 会**重建** `this.list`，而 serve 捕获的是
   * 旧实例——于是配置页加完条目、`/api/admin/list` 也读到了，但 `/v1/models`
   * 与推理仍然用空列表，看起来像「配置没生效」。
   * 传一个读取函数而不是快照，才能让配置变更立刻生效。
   */
  const currentList = () => (settings === undefined ? initialList : settings.list)

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    try {
      // 静态页不需要鉴权：它是一个空壳，数据全靠 /api/admin/*（那里要鉴权）。
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        serveIndex(res, staticDir)
        return
      }
      if (req.method === 'GET' && staticDir !== undefined && url.pathname.startsWith('/static/')) {
        serveStatic(res, staticDir, url.pathname.slice('/static/'.length))
        return
      }

      // 健康检查不需要鉴权，便于探活。
      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/health')) {
        sendJson(res, 200, await runtime.snapshot())
        return
      }

      // ── 汇聚点路由 ──
      //
      // 每个汇聚点是一个独立的接入点：`/agg/<id>/v1/*`，用**它自己的** key 鉴权。
      // 这个前缀是汇聚点暴露给上层的 BaseUrl 的一部分，多个汇聚点因此互不干扰——
      // 用 fast 的 key 打不到 cheap 的模型。
      //
      // `/v1/*` 是**兼容路径**，指向唯一/第一个启用的汇聚点：早期版本用全局 key，
      // 老客户端不该因为升级就失效。
      const routed = routeAggregate(url.pathname, url.searchParams)
      if (routed !== null) {
        await handleAggregateRequest(req, res, url, routed, {
          settings,
          currentList,
          runtime,
          decisions,
          logger,
          adminKey: apiKey,
        })
        return
      }

      // ── 管理 API ──
      //
      // **不做鉴权**（用户的明确选择）：这个服务只绑回环地址，管理页仅供本机使用。
      // 权衡写在 README 里：本机任何进程都能读改配置，包括汇聚点的 API Key。
      // 如果将来要放到局域网，必须先把这一层加回来。
      //
      // 注意：汇聚点自己的 key **仍然校验**（见 handleAggregateRequest）——
      // 那是给客户端用的，与「谁能改配置」是两件事。
      if (url.pathname.startsWith('/api/admin/')) {
        await handleAdmin(req, res, url, adminRoutes)
        return
      }

      // ── 诊断 ──
      if (req.method === 'GET' && url.pathname === '/admin/decisions') {
        sendJson(res, 200, { data: decisions })
        return
      }

      sendJson(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}`, type: 'invalid_request_error' } })
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500
      logger?.warn?.(`server: ${req.method} ${url.pathname} failed (${status}): ${error?.message ?? error}`)
      if (!res.headersSent) {
        sendJson(res, status, { error: { message: String(error?.message ?? error), type: 'internal_error' } })
      } else {
        res.end()
      }
    }
  })

  return { server, decisions }
}

/**
 * 把请求路径解析成一个汇聚点 + 相对路径。
 *
 * 支持的形态：
 *   - `/agg/<id>/v1/...`  —— 汇聚点写进路径（单模型专用入口）
 *   - `/v1/...`           —— **统一入口**，用 body 里的 `model` 区分汇聚点
 *   - `/models`、`/chat/completions`（**不带 `/v1`**）
 *
 * 最后一种是为了消除「base_url 该不该带 /v1」这个坑。不同客户端的约定相反：
 *
 *   - OpenAI SDK / 多数 Chat 前端：`base_url = http://host:port/v1`，自己拼 `/chat/completions`
 *   - 少数客户端：`base_url = http://host:port`，自己拼 `/v1/chat/completions`
 *
 * 两种都接受的话，用户粘哪个都对——这比让他去查「我的客户端到底会不会补 /v1」好得多。
 *
 * `?aggregate=<id>` 可以在统一入口上显式指定汇聚点，便于「一个客户端只用一个模型」。
 *
 * @param {string} pathname
 * @param {URLSearchParams} searchParams
 * @returns {{aggregateId: string|null, rest: string}|null} 不相干路径返回 null
 */
export function routeAggregate(pathname, searchParams) {
  /** 统一入口上由 `?aggregate=` 指定的汇聚点。 */
  const explicitAggregate = () => {
    const value = searchParams?.get('aggregate')
    return value === null || value === undefined || value === '' ? null : value
  }

  // /agg/<id>/<rest>
  const prefixed = /^\/agg\/([^/]+)(\/.*)?$/.exec(pathname)
  if (prefixed !== null) {
    const id = decodeURIComponent(prefixed[1])
    const rest = prefixed[2] ?? '/'
    return { aggregateId: id, rest }
  }

  // 统一入口：/v1/...
  if (pathname.startsWith('/v1/')) {
    return { aggregateId: explicitAggregate(), rest: pathname }
  }

  // 统一入口：不带 /v1 的写法，归一化成 /v1/... 再分发
  if (pathname === '/models' || pathname === '/chat/completions') {
    return { aggregateId: explicitAggregate(), rest: `/v1${pathname}` }
  }

  return null
}

/**
 * 处理一个汇聚点请求。
 *
 * ## 统一接入点
 *
 * 默认用**一个** BaseUrl + **一把** API Key：
 *
 * ```
 * base_url = http://host:port/v1
 * api_key  = sk-llmproxy-…
 * model    = <汇聚点 id>      ← 用模型名区分汇聚点
 * ```
 *
 * 这是 OpenAI 客户端的标准用法，配置一次就够，切换只改 `model`。
 * `/agg/<id>/v1/*` 仍然保留：把汇聚点写进路径，适合「一个客户端只用一个模型」，
 * 也让旧的配置不会因为这次简化而失效。
 *
 * ## 鉴权
 *
 * 服务级 key 对**所有**路径有效；此外为兼容旧配置，某个汇聚点自己那把 `agg-…`
 * 在它自己的路径下仍然有效。两把都不匹配就 401。
 *
 * ## 模型清单免鉴权
 *
 * 客户端在配置阶段会先拉 `/v1/models` 让用户选模型。这一步要求 key 的话，
 * 用户得「先填 key 才能看到有哪些模型」——而他填 key 之前并不知道该用哪个。
 * 清单不消耗额度、不触发上游，放开的收益远大于风险。
 * 推理仍然必须带 key：那才是真正花额度和用账号的动作。
 */
async function handleAggregateRequest(req, res, url, routed, context) {
  const { settings, currentList, runtime, decisions, logger } = context
  const table = currentList()
  const presented = bearerOf(req)
  const rest = routed.rest
  const serviceKey = settings?.value?.apiKey ?? ''
  /** 请求带的是不是服务级 key（统一那一把）。 */
  const isServiceKey = serviceKey !== '' && keyMatches(presented, serviceKey)

  // ── 模型清单：免鉴权，最先处理 ──
  if (req.method === 'GET' && rest === '/v1/models') {
    const detail = url.searchParams.get('detail') === '1'

    /** 把一个汇聚点变成 OpenAI 的 model 对象。 */
    const toModel = entry => ({
      id: entry.id,
      object: 'model',
      owned_by: 'llmproxy',
      ...entry.name === undefined ? {} : { name: entry.name },
      ...detail
        ? { members: entry.members.map(member => `${member.provider}/${member.model}`) }
        : {},
    })

    // 显式路径：/agg/<id>/v1/models 只回这一个（存在性仍要检查）
    if (routed.aggregateId !== null) {
      const entry = table.byId(routed.aggregateId)
      if (entry === null) {
        sendJson(res, 404, {
          error: {
            message: `unknown aggregate "${routed.aggregateId}" — available: `
              + `${table.enabled().map(item => item.id).join(', ') || '(none)'}`,
            type: 'invalid_request_error',
          },
        })
        return
      }
      if (entry.enabled === false) {
        sendJson(res, 403, {
          error: { message: `the aggregate "${entry.id}" is disabled`, type: 'invalid_request_error' },
        })
        return
      }
      sendJson(res, 200, { object: 'list', data: [toModel(entry)] })
      return
    }

    /*
     * 兼容路径 `/v1/models`：
     *   - 服务级 key（或不带 key）→ 所有启用的汇聚点
     *   - 某个汇聚点自己的旧 key   → 只返回它
     *
     * 统一 key 之后第一类就是常态：客户端拉一次清单就能看到全部可选模型，
     * 换个 `model` 就等于换汇聚点。旧 key 仍然只看到自己那一个，保持升级前的行为。
     */
    const mine = isServiceKey ? null : table.byApiKey(presented)
    sendJson(res, 200, {
      object: 'list',
      data: (mine === null ? table.enabled() : [mine]).map(toModel),
    })
    return
  }

  // ── 其余请求：解析目标汇聚点 ──
  let entry = null
  /** 兼容路径上由请求体 `model` 解析出的汇聚点 id（用于告诉轮询器走哪个）。 */
  let bodyModel = null

  if (routed.aggregateId !== null) {
    entry = table.byId(routed.aggregateId)
    if (entry === null) {
      sendJson(res, 404, {
        error: {
          message: `unknown aggregate "${routed.aggregateId}" — available: `
            + `${table.enabled().map(item => item.id).join(', ') || '(none)'}`,
          type: 'invalid_request_error',
        },
      })
      return
    }
  } else if (req.method === 'POST' && rest === '/v1/chat/completions') {
    /*
     * 统一接入点的核心：**用请求体里的 `model` 选汇聚点**。
     *
     * body 只能读一次，所以在这里读出来、一路传下去，绝不能让
     * handleCompletions 再读一遍（会拿到空对象）。
     */
    let body = null
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, {
        error: {
          message: `invalid JSON body: ${error?.message ?? error}`,
          type: 'invalid_request_error',
        },
      })
      return
    }

    const requested = typeof body?.model === 'string' ? body.model.trim() : ''
    if (requested !== '') {
      entry = table.byId(requested)
      if (entry === null) {
        sendJson(res, 400, {
          error: {
            message: `unknown model "${requested}" — available: `
              + `${table.enabled().map(item => item.id).join(', ') || '(none)'}`,
            type: 'invalid_request_error',
            code: 'UNKNOWN_MODEL',
          },
        })
        return
      }
      bodyModel = requested
    } else {
      // 没写 model：退回「按 key 认汇聚点」，再退回第一个启用的
      entry = table.byApiKey(presented) ?? table.enabled()[0] ?? null
      if (entry === null) {
        sendJson(res, 503, {
          error: { message: 'no aggregate is configured yet', type: 'invalid_request_error' },
        })
        return
      }
    }

    if (entry.enabled === false) {
      sendJson(res, 403, {
        error: { message: `the aggregate "${entry.id}" is disabled`, type: 'invalid_request_error' },
      })
      return
    }
    if (!isServiceKey && !keyMatches(presented, entry.apiKey ?? '')) {
      sendJson(res, 401, { error: { message: 'invalid API key', type: 'invalid_request_error' } })
      return
    }

    await handleCompletions(req, res, {
      runtime,
      list: table,
      body,
      requestAggregateId: bodyModel,
      logger,
      decisions,
    })
    return
  } else {
    // 兼容路径上的其它方法：按 key 认汇聚点
    entry = table.byApiKey(presented) ?? table.enabled()[0] ?? null
    if (entry === null) {
      sendJson(res, 503, {
        error: { message: 'no aggregate is configured yet', type: 'invalid_request_error' },
      })
      return
    }
  }

  if (entry.enabled === false) {
    sendJson(res, 403, {
      error: { message: `the aggregate "${entry.id}" is disabled`, type: 'invalid_request_error' },
    })
    return
  }

  // 服务级 key 对一切路径有效；否则必须匹配该汇聚点自己的 key（兼容旧配置）
  if (!isServiceKey && !keyMatches(presented, entry.apiKey ?? '')) {
    sendJson(res, 401, { error: { message: 'invalid API key', type: 'invalid_request_error' } })
    return
  }

  // ── 推理 ──
  if (req.method === 'POST' && rest === '/v1/chat/completions') {
    await handleCompletions(req, res, {
      runtime,
      list: table,
      requestAggregateId: entry.id,
      logger,
      decisions,
    })
    return
  }

  sendJson(res, 404, {
    error: { message: `no route for ${req.method} ${url.pathname}`, type: 'invalid_request_error' },
  })
}

/** 取请求里的 bearer token。 */
function bearerOf(req) {
  const header = req.headers.authorization ?? ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

/** 定长常量时间比较；长度不同直接返回 false（`timingSafeEqual` 要求等长）。 */
function keyMatches(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false
  if (presented.length !== expected.length) return false
  return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(expected))
}

/** 配置页的入口 HTML。 */
function serveIndex(res, staticDir) {
  if (staticDir === undefined) {
    sendPlain(res, 404, 'the config page is not installed (static dir missing)')
    return
  }
  const file = path.join(staticDir, 'index.html')
  serveFile(res, file, 'text/html; charset=utf-8')
}

/** 配置页的静态资源。 */
function serveStatic(res, staticDir, relative) {
  // 防目录穿越：解析后必须仍在 staticDir 内。
  const resolved = path.resolve(staticDir, relative)
  const root = path.resolve(staticDir)
  if (!resolved.startsWith(root + path.sep) && resolved !== root) {
    sendPlain(res, 400, 'bad path')
    return
  }
  const type = resolved.endsWith('.js') ? 'text/javascript; charset=utf-8'
    : resolved.endsWith('.css') ? 'text/css; charset=utf-8'
      : resolved.endsWith('.json') ? 'application/json; charset=utf-8'
        : 'application/octet-stream'
  serveFile(res, resolved, type)
}

/** 发一个文件。 */
function serveFile(res, file, contentType) {
  fs.readFile(file, (error, data) => {
    if (error) {
      sendPlain(res, error.code === 'ENOENT' ? 404 : 500, error.code === 'ENOENT' ? 'not found' : String(error.message))
      return
    }
    res.writeHead(200, { 'content-type': contentType, 'content-length': data.length })
    res.end(data)
  })
}

/** 纯文本响应。 */
function sendPlain(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

/** 处理一个管理 API 请求。 */
async function handleAdmin(req, res, url, adminRoutes) {
  if (adminRoutes === undefined) {
    sendJson(res, 501, { ok: false, error: { message: 'the admin API is not mounted' } })
    return
  }
  const key = `${req.method} ${url.pathname}`
  const handler = adminRoutes.get(key)
  if (handler === undefined) {
    sendJson(res, 404, { ok: false, error: { message: `no admin route for ${key}` } })
    return
  }
  const body = req.method === 'POST' ? await readJsonBody(req) : Object.fromEntries(url.searchParams)
  try {
    const data = await handler(body)
    sendJson(res, 200, { ok: true, data })
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 502
    sendJson(res, status, {
      ok: false,
      error: {
        message: String(error?.message ?? error),
        ...typeof error?.code === 'string' ? { code: error.code } : {},
        ...error?.details === undefined ? {} : { details: error.details },
      },
    })
  }
}

/**
 * 处理一次 completions 请求。
 *
 * `body` 可以由调用方预先读好传进来：统一接入点上，路由层必须先看 `model`
 * 才知道该走哪个汇聚点，而请求流只能读一次。
 *
 * `requestAggregateId` 是路由层定下的汇聚点：
 *   - 走 `/agg/<id>/v1/...` 时有值 → 以路径为准，忽略 body 里的 model
 *   - 走 `/v1/...` 时是 body 的 model 解析结果 → 这里不覆盖它
 */
async function handleCompletions(
  req,
  res,
  { runtime, list, logger, decisions, requestAggregateId, body: preReadBody },
) {
  const body = preReadBody !== undefined && preReadBody !== null
    ? preReadBody
    : await readJsonBody(req)
  const parsed = parseChatRequest(body)
  if (parsed.ok !== true) {
    sendJson(res, 400, { error: { message: parsed.message, type: 'invalid_request_error' } })
    return
  }
  const request = parsed.request
  // 路径已确定入口时，以路径为准
  if (typeof requestAggregateId === 'string' && requestAggregateId !== '') {
    request.model = requestAggregateId
  }

  // 客户端断开时要真的取消上游请求，否则一个关掉的标签页还在烧额度。
  const controller = new AbortController()
  req.on('close', () => { if (!res.writableEnded) controller.abort() })

  const onAttempt = attempt => {
    decisions.unshift({ at: Date.now(), requested: request.model, ...attempt })
    if (decisions.length > DECISION_HISTORY) decisions.length = DECISION_HISTORY
    logger?.info?.(
      `server: ${request.model} → ${attempt.provider}/${attempt.model} `
      + `(${attempt.index}/${attempt.total})`,
    )
  }

  const writer = new ChatCompletionsWriter({ model: request.model })
  const stream = runWith({ runtime, list, request: { ...request, signal: controller.signal }, logger, onAttempt })

  if (request.stream !== true) {
    for await (const chunk of stream) writer.push(chunk)
    const completion = writer.completion()
    if (completion === null) {
      sendJson(res, 502, {
        error: {
          message: String(writer.failure?.message ?? 'the model failed'),
          type: 'upstream_error',
          code: String(writer.failure?.code ?? 'UNKNOWN'),
        },
      })
      return
    }
    sendJson(res, 200, completion)
    return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  try {
    for await (const chunk of stream) {
      const out = writer.push(chunk)
      if (out !== '') res.write(out)
    }
    res.write(writer.end())
  } catch (error) {
    logger?.warn?.(`server: stream aborted (${error?.message ?? error})`)
    res.write(writer.end())
  } finally {
    res.end()
  }
}

/**
 * 把轮询器包一层，顺便在结束后推进游标。
 *
 * 单独抽出来是为了让「推进游标」只发生在一处：无论正常结束、失败还是客户端断开，
 * 游标都该前进一格——否则一次失败的请求会让同一个坏项被反复选中。
 *
 * 游标是**按分组**推进的：`runPoller` 内部在全部失败时已经推过一次（按试过的数量），
 * 这里只在**成功**时补推一格。重复推进会跳过本该被选中的成员。
 */
async function * runWith({ runtime, list, request, logger, onAttempt }) {
  const { runPoller } = await import('./poller.js')
  let finished = false
  let ok = false
  try {
    for await (const chunk of runPoller({ list, runtime, request, logger, onAttempt })) {
      if (chunk.type === 'finish') {
        finished = true
        ok = chunk.reason?.kind === 'stop'
      }
      yield chunk
    }
  } finally {
    // 只在「正常收尾」时补推一格；runPoller 在全部失败时已自行推进。
    if (finished && ok) list.advance(request.model, 1)
  }
}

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
 * 把 Responses 的 `input` 转成 OpenAI 形态的 messages。
 *
 * Responses 的 `input` 可以是纯字符串，也可以是「条目数组」。条目有四种：
 *
 *   - `message`：角色 + 内容块（`input_text` / `output_text` / `text`）
 *   - `function_call`：模型上一轮发起的工具调用
 *   - `function_call_output`：工具的执行结果
 *   - 裸字符串：等价于一条 user 消息
 *
 * 转成 OpenAI 形态要处理一个顺序问题：`function_call` 必须挂在**assistant 消息的
 * `tool_calls` 上**，而 `function_call_output` 是独立的 `role:'tool'` 消息。
 * 所以这里维护一个「待挂载的工具调用」缓冲，遇到输出或下一条消息时先落盘。
 *
 * @param {unknown} input
 * @param {unknown} instructions
 * @returns {Array<object>}
 */
function responsesInputToMessages(input, instructions) {
  const messages = []
  if (typeof instructions === 'string' && instructions.trim() !== '') {
    messages.push({ role: 'system', content: instructions })
  }

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
    return messages
  }
  if (!Array.isArray(input)) return messages

  /** 已收集、尚未挂到 assistant 消息上的工具调用。 */
  let pendingCalls = []

  const flushCalls = () => {
    if (pendingCalls.length === 0) return
    messages.push({ role: 'assistant', content: '', tool_calls: pendingCalls })
    pendingCalls = []
  }

  /** 把内容块数组里的文字拼起来。 */
  const textOf = content => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    const parts = []
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      if (typeof part.text === 'string') parts.push(part.text)
    }
    return parts.join('')
  }

  for (const item of input) {
    if (typeof item === 'string') {
      flushCalls()
      messages.push({ role: 'user', content: item })
      continue
    }
    if (item === null || typeof item !== 'object') continue

    const type = typeof item.type === 'string' ? item.type : ''

    if (type === 'function_call') {
      pendingCalls.push({
        id: typeof item.call_id === 'string' && item.call_id !== '' ? item.call_id : `call_${pendingCalls.length}`,
        type: 'function',
        function: {
          name: typeof item.name === 'string' ? item.name : '',
          arguments: typeof item.arguments === 'string' ? item.arguments : '',
        },
      })
      continue
    }

    if (type === 'function_call_output') {
      flushCalls()
      const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '')
      messages.push({
        role: 'tool',
        tool_call_id: typeof item.call_id === 'string' ? item.call_id : '',
        content: output,
      })
      continue
    }

    // `message` 条目，或没有 type 但带 role 的宽松写法
    const role = typeof item.role === 'string' ? item.role : 'user'
    if (role === 'assistant') flushCalls()
    else flushCalls()
    // `developer` 是 OpenAI 新叫法，语义等同 system
    const mapped = role === 'developer' ? 'system' : role
    messages.push({ role: mapped, content: textOf(item.content) })
  }

  flushCalls()
  return messages
}

/**
 * 解析 Responses 请求体。
 *
 * 只支持**无状态**子集：`input` / `instructions` / `function` 工具 /
 * `max_output_tokens` / `reasoning.effort` / `stream`。
 *
 * @param {any} body
 * @returns {{ok: true, request: object} | {ok: false, message: string}}
 */
export function parseResponsesRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'the request body must be a JSON object' }
  }
  const model = typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : ''
  if (model === '') return { ok: false, message: 'missing "model": use one of the ids from your model list' }

  /*
   * `previous_response_id` 要求服务端保存对话历史。我们是**无状态**代理，
   * 收了也接不上——不如明确拒绝，而不是假装成功再给出一个断掉上下文的回答。
   */
  if (typeof body.previous_response_id === 'string' && body.previous_response_id !== '') {
    return {
      ok: false,
      message: 'previous_response_id is not supported: this proxy is stateless. '
        + 'Send the full conversation in "input" instead.',
    }
  }

  // 空字符串与空数组都算「没给输入」——放过去只会得到一条空消息，
  // 上游会回一句莫名其妙的「我看不到你的问题」。
  const hasStringInput = typeof body.input === 'string' && body.input.trim() !== ''
  const hasArrayInput = Array.isArray(body.input) && body.input.length > 0
  if (!hasStringInput && !hasArrayInput) {
    return { ok: false, message: '"input" must be a non-empty string or array' }
  }

  const messages = responsesInputToMessages(body.input, body.instructions)
  if (messages.length === 0) {
    return { ok: false, message: '"input" must be a non-empty string or array' }
  }

  // 只认 function 工具。web_search / file_search / computer_use 是 OpenAI 侧的能力，
  // 我们转发不了；`custom`（自由格式）留到后续版本。
  const tools = toHarnessTools(
    (Array.isArray(body.tools) ? body.tools : []).filter(tool => {
      if (tool === null || typeof tool !== 'object') return false
      return tool.type === undefined || tool.type === 'function'
    }),
  )

  const effort = body.reasoning !== null && typeof body.reasoning === 'object'
    ? body.reasoning.effort
    : undefined

  const request = {
    model,
    messages: toHarnessMessages(messages),
    stream: body.stream === true,
    ...Number.isFinite(body.max_output_tokens) && body.max_output_tokens > 0
      ? { maxTokens: Math.trunc(body.max_output_tokens) }
      : {},
    ...typeof effort === 'string' && effort !== '' ? { reasoningEffort: effort } : {},
    ...tools.length > 0 ? { tools } : {},
  }
  return { ok: true, request }
}

/**
 * 吃 harness chunk、累积出「这次回答长什么样」。
 *
 * chat 与 responses 两种对外格式需要的**累积状态完全一样**（文本 / 思考 /
 * 工具调用 / 用量 / 收尾原因），只有渲染不同。复制一份状态机意味着以后
 * 修 bug 要改两处，早晚漏一处——所以按状态与渲染分层。
 */
class ChunkAccumulator {
  constructor({ model }) {
    this.model = model
    this.text = ''
    this.reasoning = ''
    this.toolCalls = new Map()
    /** 'stop' | 'tool_calls' | 'error' */
    this.finishReason = null
    this.failure = null
    /** 统一用 camelCase 存，渲染时再转成各自的字段名。 */
    this.usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  }

  /**
   * 吃一个 chunk，返回这次带来的变化；没有可渲染的变化返回 null。
   *
   * @param {object} chunk
   * @returns {{kind: 'text'|'reasoning'|'tool', [key: string]: any} | null}
   */
  consume(chunk) {
    switch (chunk?.type) {
      case 'text-delta': {
        if (typeof chunk.text !== 'string' || chunk.text === '') return null
        this.text += chunk.text
        return { kind: 'text', text: chunk.text }
      }
      case 'reasoning-delta': {
        if (typeof chunk.text !== 'string' || chunk.text === '') return null
        this.reasoning += chunk.text
        return { kind: 'reasoning', text: chunk.text }
      }
      case 'tool-call-delta': {
        const index = this.toolIndex(chunk)
        const entry = this.toolCalls.get(index) ?? { id: '', name: '', arguments: '' }
        if (typeof chunk.id === 'string' && chunk.id !== '') entry.id = chunk.id
        if (typeof chunk.name === 'string' && chunk.name !== '') entry.name = chunk.name
        const argumentsDelta = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
        entry.arguments += argumentsDelta
        this.toolCalls.set(index, entry)
        return { kind: 'tool', index, entry, argumentsDelta }
      }
      case 'usage': {
        const usage = chunk.usage ?? {}
        const inputTokens = Number(usage.inputTokens) || 0
        const outputTokens = Number(usage.outputTokens) || 0
        // 有的渠道只给 input/output，total 留空或给 0。客户端拿 total 算成本，
        // 0 会让它以为这次调用免费——所以缺了就自己加。
        const reported = Number(usage.totalTokens) || 0
        this.usage = {
          inputTokens,
          outputTokens,
          totalTokens: reported > 0 ? reported : inputTokens + outputTokens,
        }
        return null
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
        return null
      }
      default:
        return null
    }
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

  /** 工具调用按出现顺序排好，供渲染使用。 */
  orderedToolCalls() {
    return [...this.toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, entry]) => ({
        index,
        id: entry.id === '' ? `call_${index}` : entry.id,
        name: entry.name,
        arguments: entry.arguments,
      }))
  }
}

/**
 * 把 writer 的失败翻译成 HTTP 状态、错误体与额外响应头。
 *
 * @param {object} failure - writer.failure
 * @returns {{status: number, body: object, headers?: Record<string, string>}}
 */
function failureResponse(failure) {
  const code = String(failure?.code ?? 'UNKNOWN')

  /*
   * 全部成员都被短时限流挡住 → 429 + Retry-After。
   *
   * 用 429 而不是 502：502 的意思是「上游坏了」，会让 Agent 觉得这个模型
   * 废了；429 是「现在太快，过一会儿再来」，所有 HTTP 客户端和 Agent 框架
   * 都认得，也会读 Retry-After 自己安排重试。
   *
   * 为什么不在这里 sleep 等：代理等会占住连接几十秒，而 Agent 有自己的调度、
   * 期间还能做别的事。把「什么时候重试」交给调用方，比代理替它决定更好。
   */
  if (code === 'ALL_BLOCKED') {
    const headers = {}
    const retryAfterMs = Number(failure?.retryAfterMs)
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      // Retry-After 用秒（RFC 7231），向上取整，至少 1 秒
      headers['retry-after'] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)))
    }
    return {
      status: 429,
      headers,
      body: {
        error: {
          type: 'rate_limit_error',
          code,
          message: String(failure?.message ?? 'all members are rate limited right now'),
          ...Number.isFinite(retryAfterMs) && retryAfterMs >= 0
            ? { retry_after_ms: retryAfterMs }
            : {},
        },
      },
    }
  }

  // 上下文超限是**请求**的问题：回 400 并说明怎么改，比回 502「上游错了」有用。
  if (code === 'CONTEXT_TOO_LONG') {
    return {
      status: 400,
      body: {
        error: {
          message: `${String(failure?.message ?? 'the request exceeds the model context window')}`
            + '\n\n这是请求本身太大，不是代理故障：请新建会话，或减少附带的文件/历史。',
          type: 'invalid_request_error',
          code,
        },
      },
    }
  }
  return {
    status: 502,
    body: {
      error: {
        message: String(failure?.message ?? 'the model failed'),
        type: 'upstream_error',
        code,
      },
    },
  }
}

/**
 * 把 harness chunk 流翻译成 OpenAI 的 SSE 帧 / 完整响应。
 */
export class ChatCompletionsWriter extends ChunkAccumulator {
  /**
   * @param {object} options
   * @param {string} options.model - 调用方请求的模型名
   */
  constructor({ model }) {
    super({ model })
    this.id = `chatcmpl-${crypto.randomUUID()}`
    this.created = Math.floor(Date.now() / 1000)
    this.roleSent = false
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
    const change = this.consume(chunk)
    if (change === null) return ''
    if (change.kind === 'text') {
      return `${this.takeRole()}${this.frame({ content: change.text })}`
    }
    if (change.kind === 'reasoning') {
      // `reasoning_content` 是非标准但被广泛接受的字段（DeepSeek / vLLM 同款）。
      return `${this.takeRole()}${this.frame({ reasoning_content: change.text })}`
    }
    // 'tool'
    return `${this.takeRole()}${this.frame({
      tool_calls: [{
        index: change.index,
        ...change.entry.id === '' ? {} : { id: change.entry.id },
        type: 'function',
        function: {
          ...change.entry.name === '' ? {} : { name: change.entry.name },
          arguments: change.argumentsDelta,
        },
      }],
    })}`
  }

  /** 首个增量前先发一个带 role 的帧，客户端靠它初始化消息。 */
  takeRole() {
    if (this.roleSent) return ''
    this.roleSent = true
    return this.frame({ role: 'assistant', content: '' })
  }

  /** OpenAI chat 的 usage 字段名。 */
  chatUsage() {
    return {
      prompt_tokens: this.usage.inputTokens,
      completion_tokens: this.usage.outputTokens,
      total_tokens: this.usage.totalTokens,
    }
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
      usage: this.chatUsage(),
    })}\n\n`
    return `${final}${usage}data: [DONE]\n\n`
  }

  /** 非流式响应体。 */
  completion() {
    if (this.failure !== null) return null
    const message = { role: 'assistant', content: this.text }
    if (this.reasoning !== '') message.reasoning_content = this.reasoning
    if (this.toolCalls.size > 0) {
      message.tool_calls = this.orderedToolCalls().map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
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
      usage: this.chatUsage(),
    }
  }
}

/**
 * 把 harness chunk 流翻译成 Responses API 的形状。
 *
 * 与 chat 的两处根本差异：
 *
 *   1. 流式用的是**具名事件**（`event: response.output_text.delta`），
 *      不是 `data:` 裸帧；每个事件还带 `sequence_number`。
 *   2. 输出是 `output` **数组**（每项是一个 item），而不是一条 message。
 *      文本是一项 `message`，每个工具调用各自是一项 `function_call`。
 *
 * 因此它需要「当前打开的是哪个 item」这种流式状态，chat 那边没有。
 */
export class ResponsesWriter extends ChunkAccumulator {
  constructor({ model }) {
    super({ model })
    this.id = `resp_${crypto.randomUUID().replaceAll('-', '')}`
    this.createdAt = Math.floor(Date.now() / 1000)
    this.sequence = 0
    /** 是否已经发过 response.created。 */
    this.started = false
    /** 下一个 item 的 output_index。 */
    this.outputIndex = 0
    /** 当前打开、尚未 done 的 item。 */
    this.open = null
    /** 已 done 的 item，供 response.completed 复用。 */
    this.emitted = []
  }

  /** 一个具名 SSE 事件。 */
  event(type, payload) {
    const body = { type, sequence_number: this.sequence, ...payload }
    this.sequence += 1
    return `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`
  }

  /** Responses 的 usage 字段名（比 chat 多两层 details）。 */
  usageFields() {
    return {
      input_tokens: this.usage.inputTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: this.usage.outputTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: this.usage.totalTokens,
    }
  }

  /** 组装一个 response 对象。 */
  responseObject({ status, output }) {
    return {
      id: this.id,
      object: 'response',
      created_at: this.createdAt,
      status,
      model: this.model,
      output,
      usage: status === 'completed' ? this.usageFields() : null,
      error: null,
      incomplete_details: null,
      instructions: null,
      max_output_tokens: null,
      parallel_tool_calls: true,
      previous_response_id: null,
      temperature: 1,
      tool_choice: 'auto',
      tools: [],
      top_p: 1,
      truncation: 'disabled',
      metadata: {},
    }
  }

  /** 首次输出前把开场事件补上。 */
  ensureStarted() {
    if (this.started) return ''
    this.started = true
    const inProgress = this.responseObject({ status: 'in_progress', output: [] })
    return `${this.event('response.created', { response: { ...inProgress, status: 'in_progress' } })}`
      + `${this.event('response.in_progress', { response: inProgress })}`
  }

  /** 关掉当前打开的 item，发出它的一串 done 事件。 */
  closeOpen() {
    if (this.open === null) return ''
    const item = this.open
    this.open = null

    if (item.kind === 'message') {
      let out = this.event('response.output_text.done', {
        item_id: item.id,
        output_index: item.outputIndex,
        content_index: 0,
        text: item.text,
      })
      const part = { type: 'output_text', text: item.text, annotations: [] }
      out += this.event('response.content_part.done', {
        item_id: item.id,
        output_index: item.outputIndex,
        content_index: 0,
        part,
      })
      const done = {
        id: item.id,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [part],
      }
      out += this.event('response.output_item.done', { output_index: item.outputIndex, item: done })
      this.emitted.push(done)
      return out
    }

    const done = {
      id: item.id,
      type: 'function_call',
      status: 'completed',
      call_id: item.callId,
      name: item.name,
      arguments: item.arguments,
    }
    let out = this.event('response.function_call_arguments.done', {
      item_id: item.id,
      output_index: item.outputIndex,
      arguments: item.arguments,
    })
    out += this.event('response.output_item.done', { output_index: item.outputIndex, item: done })
    this.emitted.push(done)
    return out
  }

  /** 确保当前打开的是一条 message item。 */
  ensureMessage() {
    if (this.open !== null && this.open.kind === 'message') return ''
    let out = this.closeOpen()
    const id = `msg_${crypto.randomUUID().replaceAll('-', '')}`
    const outputIndex = this.outputIndex
    this.outputIndex += 1
    this.open = { kind: 'message', id, outputIndex, text: '' }
    out += this.event('response.output_item.added', {
      output_index: outputIndex,
      item: { id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    })
    out += this.event('response.content_part.added', {
      item_id: id,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    })
    return out
  }

  /** 确保当前打开的是指定工具调用的 function_call item。 */
  ensureFunction(index, entry) {
    if (this.open !== null && this.open.kind === 'function' && this.open.toolIndex === index) return ''
    let out = this.closeOpen()
    const id = `fc_${crypto.randomUUID().replaceAll('-', '')}`
    const outputIndex = this.outputIndex
    this.outputIndex += 1
    this.open = {
      kind: 'function',
      id,
      outputIndex,
      toolIndex: index,
      callId: entry.id === '' ? `call_${index}` : entry.id,
      name: entry.name,
      arguments: '',
    }
    out += this.event('response.output_item.added', {
      output_index: outputIndex,
      item: {
        id,
        type: 'function_call',
        status: 'in_progress',
        call_id: this.open.callId,
        name: entry.name,
        arguments: '',
      },
    })
    return out
  }

  /**
   * 吃一个 chunk，吐出零个或多个具名事件。
   *
   * 思考内容（`reasoning-delta`）只累积、不单独开 item：Responses 的
   * `reasoning` item 是「摘要」语义，我们的上游给的是原始思维链，硬塞进去
   * 反而会让客户端显示一堆不该显示的东西。需要时再按 P2 补。
   */
  push(chunk) {
    const change = this.consume(chunk)
    if (change === null) return ''
    let out = this.ensureStarted()

    if (change.kind === 'text') {
      out += this.ensureMessage()
      this.open.text += change.text
      out += this.event('response.output_text.delta', {
        item_id: this.open.id,
        output_index: this.open.outputIndex,
        content_index: 0,
        delta: change.text,
      })
      return out
    }

    if (change.kind === 'tool') {
      out += this.ensureFunction(change.index, change.entry)
      const delta = change.argumentsDelta
      if (delta !== '') {
        this.open.arguments += delta
        out += this.event('response.function_call_arguments.delta', {
          item_id: this.open.id,
          output_index: this.open.outputIndex,
          delta,
        })
      }
      return out
    }

    return out
  }

  /** 流末尾：失败发 response.failed，否则收尾并 response.completed。 */
  end() {
    if (this.failure !== null) {
      const failed = {
        ...this.responseObject({ status: 'failed', output: this.emitted }),
        error: {
          code: String(this.failure.code ?? 'upstream_error'),
          message: String(this.failure.message ?? 'the model failed'),
        },
      }
      return `${this.ensureStarted()}${this.event('response.failed', { response: failed })}`
    }
    const out = `${this.ensureStarted()}${this.closeOpen()}`
    const completed = this.responseObject({ status: 'completed', output: this.emitted })
    return `${out}${this.event('response.completed', { response: completed })}`
  }

  /** 非流式响应体。失败时返回 null，由调用方转成 HTTP 错误。 */
  response() {
    if (this.failure !== null) return null
    const output = []
    if (this.text !== '') {
      output.push({
        id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: this.text, annotations: [] }],
      })
    }
    for (const call of this.orderedToolCalls()) {
      output.push({
        id: `fc_${crypto.randomUUID().replaceAll('-', '')}`,
        type: 'function_call',
        status: 'completed',
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      })
    }
    return this.responseObject({ status: 'completed', output })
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

/** 统一的 JSON 响应。`extraHeaders` 用于 Retry-After 这类附加响应头。 */
function sendJson(res, status, payload, extraHeaders = undefined) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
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
  if (pathname === '/models' || pathname === '/chat/completions' || pathname === '/responses') {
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
  } else if (req.method === 'POST' && (rest === '/v1/chat/completions' || rest === '/v1/responses')) {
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

    const handler = rest === '/v1/responses' ? handleResponses : handleCompletions
    await handler(req, res, {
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
  if (req.method === 'POST' && (rest === '/v1/chat/completions' || rest === '/v1/responses')) {
    const handler = rest === '/v1/responses' ? handleResponses : handleCompletions
    await handler(req, res, {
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
      const failure = failureResponse(writer.failure)
      sendJson(res, failure.status, failure.body, failure.headers)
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
 * 处理一次 Responses 请求（`POST /v1/responses`）。
 *
 * 与 `handleCompletions` 的骨架完全一样（选路、取消、错误形状），
 * 差别只在解析器与渲染器。刻意不合并成一个带 switch 的巨型函数：
 * 两套协议的错误信息与字段名都不同，混在一起会比重复更难读。
 */
async function handleResponses(
  req,
  res,
  { runtime, list, logger, decisions, requestAggregateId, body: preReadBody },
) {
  const body = preReadBody !== undefined && preReadBody !== null
    ? preReadBody
    : await readJsonBody(req)
  const parsed = parseResponsesRequest(body)
  if (parsed.ok !== true) {
    sendJson(res, 400, { error: { message: parsed.message, type: 'invalid_request_error' } })
    return
  }
  const request = parsed.request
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

  const writer = new ResponsesWriter({ model: request.model })
  const stream = runWith({ runtime, list, request: { ...request, signal: controller.signal }, logger, onAttempt })

  if (request.stream !== true) {
    for await (const chunk of stream) writer.push(chunk)
    const response = writer.response()
    if (response === null) {
      const failure = failureResponse(writer.failure)
      sendJson(res, failure.status, failure.body, failure.headers)
      return
    }
    sendJson(res, 200, response)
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
    logger?.warn?.(`server: responses stream aborted (${error?.message ?? error})`)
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

/**
 * `@deepseek-ai/dsh-llm` 的最小独立实现。
 *
 * channel-pack 从这个包拿了 7 个符号，用法都已静态清点：
 *
 *   - `LlmAdapter`（25 处 `extends`）——适配器基类，鸭子类型契约，基类方法体几乎都是默认值；
 *   - `LlmError`（187 处构造）——带 `code` 的错误，第三参是 `{ status, cause }` 这样的细节；
 *   - `ReasoningEffortId`（47 处）、`ToolCallId`（53 处）、`MessageId` —— 品牌化的字符串；
 *   - `EMPTY_RESPONSE_CODE`（4 处）——常量；
 *   - `createUserMessage` / `createAssistantMessage` / `createToolResultMessage` ——消息构造器；
 *   - `QUOTA_EXCEEDED_CODE`、`INVALID_CREDENTIAL_CODE` 等散用。
 *
 * 关键实现判断：这些「品牌化 id」在真实 dsh-llm 里是 `brandString()` 的产物——运行时就是
 * 字符串本身，品牌只存在于类型层。因此这里直接返回字符串即可，行为完全一致，而
 * `ToolCallId(x) === x` 这类等值判断在 pack 里是真实存在的用法。
 *
 * @module shim/dsh-llm
 */

// ── 失败码 ────────────────────────────────────────────────────────────────────

/** 从真实 dsh-llm 的 `LLM_FAILURE_CODES` 抄下来的码表，pack 里散用的都在这里。 */
export const LLM_FAILURE_CODES = Object.freeze({
  ABORTED: {},
  ACCOUNT_QUOTA: {},
  ACCOUNT_SIGN_IN_REQUIRED: {},
  ACCOUNT_TOKEN_INVALID: {},
  AUTH: {},
  CLIENT_UPGRADE_REQUIRED: {},
  CONTENT_REFUSED: {},
  CONTEXT_WINDOW_EXCEEDED: {},
  DISCOVERY_FAILED: {},
  DISCOVERY_UNSUPPORTED: {},
  DUPLICATE_ADAPTER: {},
  DUPLICATE_DIRECTORY: {},
  DUPLICATE_DISCOVERY: {},
  EMPTY_RESPONSE: { retryChoice: true },
  FILES_API: {},
  IMAGE_OFFLOAD_REQUIRED: {},
  INVALID_ADAPTER: {},
  INVALID_CATALOG: {},
  INVALID_CONFIG: {},
  INVALID_CREDENTIAL: {},
  INVALID_DIRECTORY: {},
  INVALID_DISCOVERY: {},
  INVALID_MODEL_CONTEXT: {},
  INVALID_MODEL_INFO: {},
  INVALID_MODEL_MAX_TOKENS: {},
  INVALID_MODEL_REASONING: {},
  INVALID_PREPARED_CALL: {},
  INVALID_REPLAY_STATE: {},
  INVALID_REQUEST: {},
  INVALID_RESPONSE: {},
  MALFORMED_RESPONSE: { retryChoice: true },
  MISSING_CREDENTIAL: {},
  MODEL_SWITCH_COMPACTION_FAILED: {},
  MODEL_UNSUPPORTED: {},
  NO_ADAPTER: {},
  NO_CREDENTIAL_STORE: {},
  NO_DISCOVERY: {},
  PI_AI_ERROR: {},
  QUOTA: { retryChoice: true },
  RATE_LIMIT: { retryChoice: true },
  REGISTRATION_DISPOSED: {},
  REQUEST_EXTENSION: {},
  REQUEST_HEADERS: {},
  SERVER: { retryChoice: true },
  STREAM_CLOSED: { retryChoice: true },
  TIMEOUT: { retryChoice: true },
  TRANSPORT: { retryChoice: true },
  UNKNOWN: {},
  UNKNOWN_MODEL: {},
  UNSTORABLE_PROVIDER_ID: {},
  UNSUPPORTED_CONTENT: {},
  UNSUPPORTED_OPTION: {},
  UNSUPPORTED_REASONING_EFFORT: {},
})

/** 需要重试的失败码，按定义顺序。 */
export const RETRY_CODE_CHOICES = Object.freeze(
  Object.keys(LLM_FAILURE_CODES).filter(code => 'retryChoice' in LLM_FAILURE_CODES[code]),
)

export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'
export const QUOTA_EXCEEDED_CODE = 'QUOTA'
export const ACCOUNT_QUOTA_EXCEEDED_CODE = 'ACCOUNT_QUOTA'
export const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE'
export const INVALID_CREDENTIAL_CODE = 'INVALID_CREDENTIAL'
export const IMAGE_OFFLOAD_REQUIRED_CODE = 'IMAGE_OFFLOAD_REQUIRED'

// ── 错误 ──────────────────────────────────────────────────────────────────────

/**
 * 错误基类。
 *
 * 真实实现在 `@deepseek-ai/dsh-error`，`LlmError` 继承它。构造签名是
 * `(message, code, details?)`，`details` 被浅合并到实例上（pack 里就是
 * `new LlmError(msg, code, { status })` 之后读 `error.status`）。
 */
export class HarnessError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {Record<string, any>} [details]
   */
  constructor(message, code, details) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
    if (details !== undefined && details !== null && typeof details === 'object') Object.assign(this, details)
  }
}

/** LLM 失败。pack 里读过它的 `message`、`code`、`status`，以及 `instanceof Error`。 */
export class LlmError extends HarnessError {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {Record<string, any>} [details]
   */
  constructor(message, code, details) {
    super(message, code, details)
    this.name = 'LlmError'
  }
}

/**
 * 判断一个错误是否代表「上下文窗口超限」。
 * 逻辑照抄真实实现（结构化码 + 若干措辞），因为 pack 用它决定要不要压缩重试。
 * @param {string} detail
 */
export function isContextWindowExceededError(detail) {
  const text = String(detail ?? '')
  return (
    /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i.test(text)
    || /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(text)
    || /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i.test(text)
    || /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i.test(text)
  )
}

/**
 * 判断一个错误是否代表「配额耗尽」而非瞬时限流。
 * @param {string} detail
 */
export function isQuotaExceededError(detail) {
  const text = String(detail ?? '')
  return (
    /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(text)
    || /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(text)
    || /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(text)
    || /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(text)
    || /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(text)
  )
}

// ── 归因头 ────────────────────────────────────────────────────────────────────

/**
 * 随每个 provider 请求发出的归因请求头。
 *
 * 真实 dsh-llm 用它把「请求来自哪个宿主」告诉上游（DSH 的 user-agent 之类）。
 * 独立运行时我们不是 DSH，冒充它既没必要也不诚实；但**空对象不行**：pack 里
 * `new Headers(attributionHeaders())` 之后直接 `headers.set(...)` 上游要求的头，
 * 而某些渠道的上游会校验 user-agent 的形态。所以这里发一个如实的标识，并允许
 * 用环境变量覆盖，方便将来接别的宿主。
 *
 * @returns {Record<string, string>}
 */
export function attributionHeaders() {
  const agent = process.env.LLMPROXY_USER_AGENT ?? 'llmproxy/0.1'
  return { 'user-agent': agent }
}

/** 错误链渲染，供日志用。 */
export function errorChain(value) {
  if (value instanceof Error) {
    const message = value.message === '' ? value.name : value.message
    const cause = value.cause
    return cause === undefined || cause === null ? message : `${message}: ${errorChain(cause)}`
  }
  return String(value)
}

export function isHarnessError(value) {
  return value instanceof HarnessError
}

// ── 品牌化 id ─────────────────────────────────────────────────────────────────
//
// 真实实现是 `brandString()`：运行时就是一个字符串，品牌只活在类型里。
// 直接返回字符串即可，且 `ToolCallId(x) === x` 在 pack 里是真实存在的等值用法。

/** @param {string} value */
export const MessageId = value => String(value)
/** @param {string} value */
export const ToolCallId = value => String(value)
/** @param {string} value */
export const ReasoningEffortId = value => String(value)
/** @param {string} value */
export const ProviderRequestId = value => String(value)
/** @param {string} value */
export const LlmAttemptId = value => String(value)

// ── 消息 ──────────────────────────────────────────────────────────────────────

/**
 * 构造一条已识别、已冻结的消息。
 *
 * 真实实现用 `structuredClone` + `deepFreeze`。这里保持同样的「不可变」承诺，
 * 但用更宽松的浅冻结：消息内容里可能带不可 clone 的值（Buffer、类实例），
 * 而 pack 只读取这些消息，不写它们。
 *
 * @param {object} input
 * @param {string} role
 */
function freezeMessage(input) {
  return Object.freeze({ ...input, id: input.id ?? globalThis.crypto.randomUUID() })
}

/** @param {{content: any[], source: object}} input */
export function createUserMessage(input) {
  return freezeMessage({ role: 'user', content: input.content ?? [], source: input.source ?? { kind: 'user' } })
}

/** @param {{content: any[], source?: object}} input */
export function createDeveloperMessage(input) {
  return freezeMessage({ role: 'developer', content: input.content ?? [], source: input.source ?? { kind: 'developer' } })
}

/** @param {{content: any[], source: object}} input */
export function createAssistantMessage(input) {
  return freezeMessage({ role: 'assistant', content: input.content ?? [], source: { kind: 'model', ...input.source } })
}

/** @param {string} text */
export function createSystemMessage(text) {
  const value = String(text ?? '')
  return freezeMessage({
    role: 'system',
    content: value.length === 0 ? [] : [{ type: 'text', text: value }],
    source: { kind: 'system-prompt' },
  })
}

/** @param {{callId: string, content: any[], isError?: boolean}} input */
export function createToolResultMessage(input) {
  return freezeMessage({
    role: 'tool',
    source: { kind: 'tool', callId: input.callId },
    toolCallId: input.callId,
    content: input.content ?? [],
    isError: input.isError,
  })
}

/** 通用的「构造一条已冻结消息」。 */
export function createMessage(input) {
  return freezeMessage(input)
}

// ── 适配器基类 ────────────────────────────────────────────────────────────────

/**
 * 适配器基类。
 *
 * 关键点（来自 OFM 的 README，也是这个插件能跨内核版本的原因）：**内核从不做
 * `instanceof` 检查**，适配器契约是结构性的——注册时逐个调用方法校验。所以这个基类
 * 只需要提供「合理的默认值」，子类覆盖它们即可。
 *
 * `resolveModel` / `listModels` / `prepareCall` / `providerInfo` / `providerRetryPolicy`
 * 都是 pack 里真实覆盖的；其余是契约里的可选方法，给默认值。
 */
export class LlmAdapter {
  /**
   * @param {string} provider
   * @returns {{id: string, name: string}}
   */
  providerInfo(provider) {
    return { id: provider, name: provider }
  }

  /** 默认没有特殊重试策略，交给内核默认值。 */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /** 默认不声明图片计价。 */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** 默认原样保留图片尺寸。 */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** 默认没有可广播的模型。 */
  listModels(_provider) {
    return Promise.resolve([])
  }

  /**
   * @param {string} provider
   * @param {string} model
   */
  resolveModel(provider, model, _signal) {
    return Promise.resolve({ provider, id: model, name: model })
  }

  /**
   * @param {string} provider
   * @param {string} model
   */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  /** 默认的流实现：报「未实现」，让错误可读而不是崩在 undefined 上。 */
  async * stream(_options) {
    throw new LlmError('this adapter does not implement stream()', 'INVALID_ADAPTER')
  }
}

// ── 重试策略 ──────────────────────────────────────────────────────────────────

const DEFAULT_MAX_RETRIES = 5
const DEFAULT_INITIAL_DELAY_MS = 500
const DEFAULT_MAX_DELAY_MS = 10000
const DEFAULT_JITTER_RATIO = 0.1
const DEFAULT_RETRYABLE_CODES = Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])

/**
 * 解析一份重试策略，缺省填默认值并冻结。
 *
 * pack 的适配器多数直接返回自己写死的扁平策略对象（这是 OFM README 记过的坑：
 * 把 delay 字段嵌套在 `backoff` 里会让调度器读到 undefined）。这里给一个
 * 与真实实现同语义的兜底，只在适配器返回 undefined 时用。
 *
 * @param {object} [config]
 * @param {string} [path]
 */
export function resolveRetryPolicy(config, path = 'retryPolicy') {
  if (config === undefined) {
    return Object.freeze({
      mode: 'normal',
      maxRetries: DEFAULT_MAX_RETRIES,
      retryableCodes: DEFAULT_RETRYABLE_CODES,
      initialDelayMs: DEFAULT_INITIAL_DELAY_MS,
      maxDelayMs: DEFAULT_MAX_DELAY_MS,
      jitterRatio: DEFAULT_JITTER_RATIO,
    })
  }
  const backoff = config.backoff ?? {}
  return Object.freeze({
    mode: config.mode ?? 'normal',
    maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
    retryableCodes: config.retryableCodes ?? DEFAULT_RETRYABLE_CODES,
    initialDelayMs: backoff.initialDelayMs ?? config.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS,
    maxDelayMs: backoff.maxDelayMs ?? config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    jitterRatio: backoff.jitterRatio ?? config.jitterRatio ?? DEFAULT_JITTER_RATIO,
  })
}

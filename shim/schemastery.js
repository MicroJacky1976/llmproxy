/**
 * `@deepseek-ai/schemastery` 的最小独立实现。
 *
 * channel-pack 只用到六个工厂：`object` / `dict` / `any` / `string` / `boolean` /
 * `array`。真实 schemastery 在这条路径上承担的职责只有两个：
 *
 *   1. 给配置项一个**声明**，让设置页能描述它（`Schema.dict(Schema.any()).default({}).volatile()`）；
 *   2. 在构造时**校验并填充默认值**（`.default()` 的语义）。
 *
 * 因此这里的实现只需要「可链式调用 + 保留默认值 + 能校验」就够了。它刻意不做
 * schemastery 的元编程部分（`.description()`、`Schema.intersect`、深层的
 * `Meta` 传播等），因为 channel-pack 一个都没碰。
 *
 * @module shim/schemastery
 */

/**
 * 一个 schema 节点。
 *
 * `check(value)` 返回错误信息字符串，或 `undefined` 表示通过。子类的
 * `parse` 只在值存在时被调用，`default` 的填充由 {@link resolve} 统一处理。
 */
class Schema {
  /** @param {string} type - 类型名，只用于错误信息 */
  constructor(type) {
    this.type = type
    /** @type {any} */
    this.meta = {}
  }

  /** 声明默认值；`volatile()` 表示「不写进持久化配置」。 */
  default(value) {
    this.meta.default = value
    return this
  }

  /** 声明该项在设置页不持久化。这里只记录，不做行为改变。 */
  volatile() {
    this.meta.volatile = true
    return this
  }

  /** 声明描述文案。schemastery 用它生成设置页标签。 */
  description(text) {
    this.meta.description = text
    return this
  }

  /** 声明该项必须在设置页出现。 */
  required() {
    this.meta.required = true
    return this
  }

  /** 声明该项可隐藏。 */
  hidden() {
    this.meta.hidden = true
    return this
  }

  /**
   * 校验并归一化一个值。
   *
   * 语义刻意宽于真实 schemastery：一个坏值只在**明确类型不符**时才报错，
   * 缺省值一律由 `meta.default` 补齐，因为这层 shim 的存在目的是让渠道跑起来，
   * 不是在启动阶段替用户拒绝配置。
   *
   * @param {any} value
   * @param {string} [path] - 出错的字段路径，仅用于报错
   * @returns {any}
   */
  parse(value, path = 'value') {
    if (value === undefined) return this.meta.default
    const problem = this.check(value)
    if (problem !== undefined) {
      const error = new TypeError(`schemastery: ${path} ${problem}`)
      error.name = 'SchemaError'
      throw error
    }
    return value
  }

  /**
   * 类型检查；子类覆盖。
   * @param {any} value
   * @returns {string|undefined} 错误描述，通过时返回 undefined
   */
  check(value) {
    return undefined
  }
}

/** `Schema.any()`：接受一切。 */
class AnySchema extends Schema {
  constructor() {
    super('any')
  }
}

/** `Schema.string()`：只接受字符串。 */
class StringSchema extends Schema {
  constructor() {
    super('string')
  }

  check(value) {
    return typeof value === 'string' ? undefined : 'must be a string'
  }
}

/** `Schema.boolean()`：只接受布尔。 */
class BooleanSchema extends Schema {
  constructor() {
    super('boolean')
  }

  check(value) {
    return typeof value === 'boolean' ? undefined : 'must be a boolean'
  }
}

/** `Schema.number()`：只接受有限数字。 */
class NumberSchema extends Schema {
  constructor() {
    super('number')
  }

  check(value) {
    return typeof value === 'number' && Number.isFinite(value) ? undefined : 'must be a finite number'
  }
}

/** `Schema.array(inner)`：数组，逐项校验。 */
class ArraySchema extends Schema {
  /** @param {Schema} [inner] */
  constructor(inner) {
    super('array')
    this.inner = inner
  }

  check(value) {
    if (!Array.isArray(value)) return 'must be an array'
    if (this.inner === undefined) return undefined
    for (let index = 0; index < value.length; index += 1) {
      const problem = this.inner.check(value[index])
      if (problem !== undefined) return `item ${index}: ${problem}`
    }
    return undefined
  }
}

/** `Schema.dict(inner)`：字符串键的对象，逐值校验。 */
class DictSchema extends Schema {
  /** @param {Schema} [inner] */
  constructor(inner) {
    super('dict')
    this.inner = inner
  }

  check(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'must be an object'
    if (this.inner === undefined) return undefined
    for (const [key, item] of Object.entries(value)) {
      const problem = this.inner.check(item)
      if (problem !== undefined) return `key "${key}": ${problem}`
    }
    return undefined
  }
}

/**
 * `Schema.object(shape)`：字段表。
 *
 * 真实 schemastery 会递归填充默认值；这里对缺失的字段照做，因为
 * channel-pack 的 `Config` 依赖 `providers: dict(any).default({})` 这一个默认值
 * 才能得到空对象而不是 `undefined`。
 */
class ObjectSchema extends Schema {
  /** @param {Record<string, Schema>} shape */
  constructor(shape) {
    super('object')
    this.shape = shape
  }

  check(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'must be an object'
    for (const [key, schema] of Object.entries(this.shape)) {
      const item = value[key]
      if (item === undefined) continue
      const problem = schema.check(item)
      if (problem !== undefined) return `field "${key}": ${problem}`
    }
    return undefined
  }

  /**
   * 校验并补齐默认值，返回一个新的对象。
   * @param {any} value
   * @param {string} [path]
   */
  parse(value, path = 'value') {
    if (value === undefined) {
      const built = {}
      for (const [key, schema] of Object.entries(this.shape)) {
        if (schema.meta.default !== undefined) built[key] = schema.meta.default
      }
      return built
    }
    const problem = this.check(value)
    if (problem !== undefined) {
      const error = new TypeError(`schemastery: ${path} ${problem}`)
      error.name = 'SchemaError'
      throw error
    }
    const out = { ...value }
    for (const [key, schema] of Object.entries(this.shape)) {
      if (out[key] === undefined && schema.meta.default !== undefined) out[key] = schema.meta.default
    }
    return out
  }
}

/** `Schema.const(value)`：字面量。channel-pack 未使用，但保留以防未来的 pack 版本。 */
class ConstSchema extends Schema {
  constructor(value) {
    super('const')
    this.value = value
  }

  check(value) {
    return value === this.value ? undefined : `must be ${JSON.stringify(this.value)}`
  }
}

/**
 * schemastery 的默认导出：一堆工厂挂在同一个对象上，`Schema.any()` 这样调用。
 *
 * `Schema` 类本身也挂上去（`Schema.Schema`），因为 schemastery 的真实导出是
 * 一个可调用的函数对象，某些代码会写 `Schema(...)`。
 */
const factory = Object.assign(
  /** 作为函数调用时等价于 `any()` —— 真实 schemastery 里 `Schema()` 就是 any。 */
  function SchemaFactory() { return new AnySchema() },
  {
    Schema,
    any: () => new AnySchema(),
    string: () => new StringSchema(),
    boolean: () => new BooleanSchema(),
    number: () => new NumberSchema(),
    /** @param {Schema} [inner] */
    array: inner => new ArraySchema(inner),
    /** @param {Schema} [inner] */
    dict: inner => new DictSchema(inner),
    /** @param {Record<string, Schema>} shape */
    object: shape => new ObjectSchema(shape),
    /** @param {any} value */
    const: value => new ConstSchema(value),
    /** 真实 schemastery 有 `Schema.union`；channel-pack 未用，保留占位以给出清晰报错。 */
    union: () => { throw new Error('schemastery shim: union() is not implemented') },
    /** 真实 schemastery 的 `Schema.intersect`；同上。 */
    intersect: () => { throw new Error('schemastery shim: intersect() is not implemented') },
  },
)

export default factory
export { Schema }

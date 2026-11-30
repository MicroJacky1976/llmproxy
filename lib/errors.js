/**
 * 共享错误类型。
 *
 * @module lib/errors
 */

/** 读取配置/数据文件失败，且无法降级。 */
export class ConfigError extends Error {
  /**
   * @param {string} message
   * @param {{file?: string, cause?: any}} [details]
   */
  constructor(message, details = {}) {
    super(message)
    this.name = 'ConfigError'
    this.file = details.file
    if (details.cause !== undefined) this.cause = details.cause
  }
}

/** 一次读取（文件、流）在预期之外结束。 */
export class ReaderError extends Error {
  /**
   * @param {string} message
   * @param {{cause?: any}} [details]
   */
  constructor(message, details = {}) {
    super(message)
    this.name = 'ReaderError'
    if (details.cause !== undefined) this.cause = details.cause
  }
}

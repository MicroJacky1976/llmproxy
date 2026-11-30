/**
 * `@deepseek-ai/dsh-credentials` 的最小独立实现。
 *
 * channel-pack 从这个包只拿三个东西：
 *
 *   - `credentialRef(name)`——把名字品牌化成凭据引用，运行时就是字符串；
 *   - `credentialRefName(ref)`——反向取名；
 *   - `CredentialRef` / `CredentialRefName` / `CredentialRefs` / `CredentialRefNames`
 *     ——品牌化类型，运行时是 `String()` 的惰性包装。
 *
 * 真正干活的是 `ctx.credentials` 服务（`resolve` / `store` / `delete`），
 * 它由 host 提供。独立运行时我们**必须自己实现这个服务**，见 `credential-store.js`。
 * 本模块只负责引用值的表示。
 *
 * @module shim/dsh-credentials
 */

/**
 * 造一个凭据引用。真实实现在运行时就是字符串（`brandString`），
 * 且 pack 里存在 `ref === otherRef` 的等值比较，因此这里必须返回原始字符串。
 *
 * @param {string} name
 * @returns {string}
 */
export function credentialRef(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('credentialRef: a credential reference needs a non-empty name')
  }
  return name
}

/**
 * 从一个引用里取回名字。引用本身就是名字，所以这几乎是恒等函数；
 * 保留它是因为 pack 里有单独的 `credentialRefName(...)` 调用点。
 *
 * @param {string} ref
 * @returns {string}
 */
export function credentialRefName(ref) {
  if (typeof ref !== 'string') throw new TypeError('credentialRefName: expected a credential reference')
  return ref
}

/**
 * 品牌化的引用类型。作为「类型」用时 `CredentialRef('x')` 与 `credentialRef('x')` 等价。
 * @param {string} value
 */
export const CredentialRef = credentialRef

/** 品牌化的名字类型。 */
export const CredentialRefName = credentialRefName

/**
 * 一批引用。pack 用它表达「这一组凭据」，实际只做数组校验与去重。
 * @param {Iterable<string>} values
 * @returns {string[]}
 */
export function CredentialRefs(values) {
  const out = []
  for (const value of values ?? []) {
    const ref = credentialRef(value)
    if (!out.includes(ref)) out.push(ref)
  }
  return out
}

/**
 * 一批名字。
 * @param {Iterable<string>} values
 * @returns {string[]}
 */
export function CredentialRefNames(values) {
  const out = []
  for (const value of values ?? []) {
    const name = credentialRefName(value)
    if (!out.includes(name)) out.push(name)
  }
  return out
}

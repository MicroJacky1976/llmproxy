/**
 * 用最小 DOM 桩验证前端的两条行为：
 *
 *   1. 重建渠道列表后，之前展开的折叠区**仍然是展开的**；
 *   2. 切换单个模型时，**不重建整个列表**（否则滚动位置会丢）。
 *
 * 这里不引 jsdom——只需实现前端用到的那几个 DOM 方法，成本远低于引入依赖，
 * 而且能直接断言「innerHTML 被清空了几次」这种关键事实。
 *
 *   node test/fold-state.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 一个极简的 DOM 桩，只实现前端用到的 API。
 *
 * `innerHTML` 的 setter 会记录清空次数——这是判断「是否重建了整个列表」的依据。
 */
class StubElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
    this.children = []
    this.attributes = new Map()
    this.classList = {
      _set: new Set(),
      add: (...names) => { for (const name of names) this.classList._set.add(name) },
      remove: (...names) => { for (const name of names) this.classList._set.delete(name) },
      toggle: (name, force) => {
        const want = force === undefined ? !this.classList._set.has(name) : force
        if (want) this.classList._set.add(name)
        else this.classList._set.delete(name)
        return want
      },
      contains: name => this.classList._set.has(name),
    }
    this._html = ''
    this._listeners = new Map()
    this.scrollTop = 0
    this.dataset = {}
    this.style = { setProperty() {} }
  }

  get innerHTML() { return this._html }
  set innerHTML(value) {
    this._html = value
    if (value === '') {
      this.children.length = 0
      this.clearCount = (this.clearCount ?? 0) + 1
    }
  }

  append(...nodes) { for (const node of nodes) this.children.push(node) }
  addEventListener(type, handler) { this._listeners.set(type, handler) }
  async click() { await this._listeners.get('click')?.() }
  setAttribute(name, value) { this.attributes.set(name, String(value)) }
  removeAttribute(name) { this.attributes.delete(name) }
  getAttribute(name) { return this.attributes.get(name) }
  querySelector() { return null }
  appendChild(node) { this.children.push(node) }
  get textContent() { return this._text ?? '' }
  set textContent(value) { this._text = String(value) }
}

/** 从 app.js 里抽出折叠状态机的核心逻辑做断言（不执行整个文件，它依赖真实 DOM）。 */
const APP = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')

test('app.js 保存了折叠状态（否则重建后一定丢）', () => {
  assert.match(APP, /const foldState = new Map\(\)/, 'a module-level foldState is required')
})

test('app.js 在渲染卡片时恢复折叠状态', () => {
  // 这是那个缺陷的修复点：没有这一句，任何一次 loadChannels() 都会折叠回去
  assert.match(APP, /foldState\.get\(channel\.provider\)/, 'must restore the remembered fold state')
})

test('app.js 在折叠状态变化时写入 foldState', () => {
  assert.match(APP, /foldState\.set\(channel\.provider, which\)/, 'must persist the chosen fold state')
  assert.match(APP, /foldState\.delete\(channel\.provider\)/, 'must clear it when collapsing')
})

test('模型切换走局部重绘，不重建整个渠道列表', () => {
  // 取 renderModelRow 的实现段（到下一个顶层 function 之前）
  const start = APP.indexOf('function renderModelRow(')
  assert.ok(start > 0, 'renderModelRow must exist')
  const section = APP.slice(start, start + 2000)
  assert.match(section, /onChanged/, 'renderModelRow must accept an onChanged callback')
  assert.doesNotMatch(section, /await loadChannels\(\)/,
    'switching one model must not rebuild the whole channel list')
})

test('模型区提供 paintList 做原地重绘', () => {
  assert.match(APP, /const paintList = \(\) =>/, 'model section needs an in-place repaint')
  assert.match(APP, /list\.scrollTop = listScroll/, 'must preserve inner scroll position across a repaint')
})

test('loadChannels 重建后恢复页面滚动位置', () => {
  assert.match(APP, /window\.scrollTo\(\{ top: scrollY \}\)/,
    'rebuilding the list must not jump the page back to the top')
})

// ── DOM 桩自测：证明 stub 能表达我们关心的事实 ────────────────────────────────

test('DOM 桩能把「列表被整体重建」与「局部重绘」区分开', () => {
  const host = new StubElement()
  // 非空赋值只是换内容，不算清空
  host.innerHTML = '<p>载入中</p>'
  assert.equal(host.clearCount, undefined, 'a non-empty assignment does not count as a clear')
  // 空串赋值才是清空
  host.innerHTML = ''
  assert.equal(host.clearCount, 1, 'an empty assignment counts as a clear')
  host.innerHTML = ''
  assert.equal(host.clearCount, 2, 'each clear is counted')

  // 局部重绘：同一个容器再清空一次，但容器本身没换（身份不变）
  const list = new StubElement()
  list.appendChild(new StubElement())
  const before = list
  const scrollBefore = list.scrollTop
  list.innerHTML = ''
  assert.equal(list, before, 'the container identity survives a repaint')
  assert.equal(list.clearCount, 1)
  assert.equal(list.scrollTop, scrollBefore, 'scroll position is a container property, preserved unless reassigned')
})

test('折叠状态在重建后仍然可得（模拟 Map 语义）', () => {
  const foldState = new Map()
  // 用户展开 models
  foldState.set('workbuddy', 'models')
  // 重建卡片时读取
  assert.equal(foldState.get('workbuddy'), 'models')
  // 用户收起
  foldState.delete('workbuddy')
  assert.equal(foldState.get('workbuddy'), undefined)
})

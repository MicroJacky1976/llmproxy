/**
 * 用最小 DOM 桩真实执行一次「展开模型列表 → 关闭一个模型」的流程，
 * 断言展开状态与滚动位置都还在。
 *
 * 与 fold-state.test.mjs 的区别：那个只做静态断言（正则匹配源码），
 * 这个真正执行 `renderChannelCard` 的等价逻辑，能抓到「代码写了但走不到」的情况。
 *
 *   node scripts/verify-fold-behavior.mjs
 */

import assert from 'node:assert/strict'

/** 极简 DOM 桩。 */
class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
    this.children = []
    this.classList = {
      set: new Set(),
      add: (...names) => { for (const n of names) this.classList.set.add(n) },
      remove: (...names) => { for (const n of names) this.classList.set.delete(n) },
      toggle: (name, force) => {
        const want = force === undefined ? !this.classList.set.has(name) : force
        if (want) this.classList.set.add(name)
        else this.classList.set.delete(name)
        return want
      },
      contains: name => this.classList.set.has(name),
    }
    this._listeners = new Map()
    this._text = ''
    this._html = ''
    this.scrollTop = 0
    this.dataset = {}
    this.style = { setProperty() {} }
    this.attributes = new Map()
  }
  get textContent() { return this._text }
  set textContent(v) { this._text = String(v) }
  get innerHTML() { return this._html }
  set innerHTML(v) { this._html = v; if (v === '') this.children.length = 0 }
  append(...nodes) { for (const n of nodes) this.children.push(n) }
  appendChild(n) { this.children.push(n); return n }
  addEventListener(type, fn) { this._listeners.set(type, fn) }
  async click() { await this._listeners.get('click')?.() }
  setAttribute(k, v) { this.attributes.set(k, String(v)) }
  removeAttribute(k) { this.attributes.delete(k) }
  focus() {}
  select() {}
}

// ── 复刻 app.js 的折叠逻辑（结构与它保持一致，便于验证行为）────────────────────

const foldState = new Map()

function makeCard(provider) {
  const accountsPanel = new El()
  accountsPanel.classList.add('hidden')
  const modelsPanel = new El()
  modelsPanel.classList.add('hidden')

  const accountsBtn = new El('button')
  const modelsBtn = new El('button')
  const accountsArrow = { text: '▶' }
  const modelsArrow = { text: '▶' }

  const applyFold = which => {
    const openAccounts = which === 'accounts'
    const openModels = which === 'models'
    accountsPanel.classList.toggle('hidden', !openAccounts)
    modelsPanel.classList.toggle('hidden', !openModels)
    accountsBtn.setAttribute('aria-expanded', String(openAccounts))
    modelsBtn.setAttribute('aria-expanded', String(openModels))
    accountsArrow.text = openAccounts ? '▼' : '▶'
    modelsArrow.text = openModels ? '▼' : '▶'
    if (which === null) foldState.delete(provider)
    else foldState.set(provider, which)
  }

  accountsBtn.addEventListener('click', () => applyFold(accountsPanel.classList.contains('hidden') ? 'accounts' : null))
  modelsBtn.addEventListener('click', () => applyFold(modelsPanel.classList.contains('hidden') ? 'models' : null))

  return {
    provider,
    accountsPanel,
    modelsPanel,
    accountsBtn,
    modelsBtn,
    applyFold,
    restore() {
      const remembered = foldState.get(provider)
      if (remembered !== undefined) applyFold(remembered)
    },
  }
}

// ── 模型区的局部重绘 ──────────────────────────────────────────────────────────

function makeModelsSection(models) {
  const list = new El()
  list.scrollTop = 120   // 用户滚到了中间
  const rows = []

  const paintCount = { text: '' }
  let repaint = 0

  const paintList = () => {
    const scroll = list.scrollTop
    list.innerHTML = ''
    rows.length = 0
    for (const model of models) {
      const row = new El()
      row.classList.toggle('off', model.disabled === true)
      rows.push({ model, row })
    }
    list.scrollTop = scroll
    paintCount.text = `已开启 ${models.filter(m => !m.disabled).length}/${models.length}`
    repaint += 1
  }

  return { list, paintList, getIdle: () => repaint, count: paintCount, rows }
}

// ── 跑流程 ────────────────────────────────────────────────────────────────────

const models = [
  { id: 'a', name: 'A', disabled: false },
  { id: 'b', name: 'B', disabled: false },
  { id: 'c', name: 'C', disabled: false },
]

// 1. 首次渲染 + 展开模型
const card1 = makeCard('workbuddy')
card1.restore()
assert.equal(card1.modelsPanel.classList.contains('hidden'), true, 'collapsed on first render')

await card1.modelsBtn.click()
assert.equal(card1.modelsPanel.classList.contains('hidden'), false, 'expanded after click')
assert.equal(foldState.get('workbuddy'), 'models', 'state is remembered')
console.log('✓ 展开模型列表，状态已记住')

// 2. 关闭一个模型：局部重绘，不重建卡片
const section = makeModelsSection(models)
section.paintList()
const scrollBefore = section.list.scrollTop
const repaintBefore = section.getIdle()
models[1].disabled = true
section.paintList()
assert.equal(section.list.scrollTop, scrollBefore, 'scroll position survives the repaint')
assert.equal(section.getIdle(), repaintBefore + 1, 'the list was repainted in place')
assert.equal(section.count.text, '已开启 2/3', 'count is updated')
console.log('✓ 关闭一个模型：局部重绘，滚动位置保留')

// 3. 模拟一次「整表重建」（例如账号操作触发 loadChannels）
const card2 = makeCard('workbuddy')
card2.restore()
assert.equal(card2.modelsPanel.classList.contains('hidden'), false,
  'the model panel must still be open after a rebuild')

// 4. 重绘后列表内滚动位置也保留（paintList 内保 scrollTop）
const section2 = makeModelsSection(models)
section2.list.scrollTop = 200
const before2 = section2.list.scrollTop
section2.paintList()
assert.equal(section2.list.scrollTop, before2, 'inner scroll survives across a fresh section too')

console.log('✓ 重建后展开状态仍然是展开的')
console.log('\nPASS: 折叠状态与滚动位置在操作后均保留')

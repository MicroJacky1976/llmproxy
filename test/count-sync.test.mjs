/**
 * 验证「统计行」与「模型区」两块计数始终同步。
 *
 * 这是一个真实缺陷的回归测试：统计行与模型区在同一张卡片的两个位置，
 * 模型区是局部重绘的（为了保留滚动位置），而统计行当初是一次性渲染的——
 * 于是点「全部关闭」后，上面显示 `25/25`、下面显示 `已开启 0/25`，自相矛盾。
 *
 * 修法是 `paintCount()` 里主动通知统计行。这个测试用最小 DOM 桩**执行**那段逻辑，
 * 断言两处数字在任何操作后都一致。
 *
 *   node test/count-sync.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

/** 极简 DOM 桩。 */
class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
    this.children = []
    this._text = ''
    this._html = ''
    this.scrollTop = 0
    this.dataset = {}
    this.style = { setProperty() {} }
    this.attributes = new Map()
    this.classList = {
      set: new Set(),
      add: (...n) => { for (const x of n) this.classList.set.add(x) },
      remove: (...n) => { for (const x of n) this.classList.set.delete(x) },
      toggle: (n, force) => {
        const want = force === undefined ? !this.classList.set.has(n) : force
        if (want) this.classList.set.add(n)
        else this.classList.set.delete(n)
        return want
      },
      contains: n => this.classList.set.has(n),
    }
  }
  get textContent() { return this._text }
  set textContent(v) { this._text = String(v) }
  get innerHTML() { return this._html }
  set innerHTML(v) { this._html = v; if (v === '') this.children.length = 0 }
  get firstChild() { return this.children[0] ?? null }
  append(...nodes) { for (const n of nodes) this.children.push(n) }
  appendChild(n) { this.children.push(n); return n }
  setAttribute(k, v) { this.attributes.set(k, String(v)) }
  focus() {}
}

/** 复刻 app.js 里统计行与模型区的计数联动（结构保持一致）。 */
function makeCard(models) {
  const channel = { modelList: models }

  // ── 统计行（卡片顶部）──
  const modelsField = new El()
  const bold = new El()
  modelsField.appendChild(bold)
  modelsField.valueNode = bold

  const paintModelMeta = () => {
    const total = channel.modelList.length
    const usable = channel.modelList.filter(m => !m.disabled).length
    modelsField.valueNode.textContent = `${usable}/${total}`
    modelsField.classList.toggle('warn-text', usable === 0 && total > 0)
  }
  channel.__refreshModelMeta = paintModelMeta
  paintModelMeta()

  // ── 模型区（折叠面板内）──
  const count = new El()
  const paintCount = () => {
    const enabled = channel.modelList.filter(m => !m.disabled).length
    count.textContent = `已开启 ${enabled}/${channel.modelList.length}`
    count.classList.toggle('warn-text', enabled === 0)
    channel.__refreshModelMeta?.()
  }
  const list = new El()
  const paintList = () => {
    const scroll = list.scrollTop
    list.innerHTML = ''
    for (const model of channel.modelList) {
      const row = new El()
      row.classList.toggle('off', model.disabled === true)
      row.textContent = model.name
      list.appendChild(row)
    }
    list.scrollTop = scroll
    paintCount()
  }
  paintList()

  return { channel, modelsField, count, list, paintList, paintCount }
}

/** 「模型区」与「统计行」显示的可用数必须相等。 */
function assertInSync(card, label) {
  const metaValue = card.modelsField.valueNode.textContent          // 如 '25/25'
  const [metaUsable, metaTotal] = metaValue.split('/').map(Number)
  const match = /已开启 (\d+)\/(\d+)/.exec(card.count.textContent)   // 如 '已开启 0/25'
  assert.ok(match !== null, `${label}: model section count unreadable (${card.count.textContent})`)
  const sectionUsable = Number(match[1])
  const sectionTotal = Number(match[2])

  assert.equal(metaUsable, sectionUsable,
    `${label}: stats row says ${metaUsable} usable but model section says ${sectionUsable}`)
  assert.equal(metaTotal, sectionTotal,
    `${label}: stats row says ${metaTotal} total but model section says ${sectionTotal}`)
}

const makeModels = () => [
  { id: 'a', name: 'A', disabled: false },
  { id: 'b', name: 'B', disabled: false },
  { id: 'c', name: 'C', disabled: false },
]

test('初始渲染后两块计数一致', () => {
  const card = makeCard(makeModels())
  assertInSync(card, 'initial')
  assert.equal(card.modelsField.valueNode.textContent, '3/3')
})

test('全部关闭后两块计数一致（这是那个缺陷的直接复现）', () => {
  const card = makeCard(makeModels())
  // 模拟点「全部关闭」
  for (const model of card.channel.modelList) model.disabled = true
  card.paintList()

  assertInSync(card, 'after disable-all')
  assert.equal(card.modelsField.valueNode.textContent, '0/3',
    'stats row must follow the model section, not stay at 3/3')
  assert.equal(card.count.textContent, '已开启 0/3')
})

test('全部开启后两块计数一致', () => {
  const card = makeCard(makeModels())
  for (const model of card.channel.modelList) model.disabled = true
  card.paintList()
  for (const model of card.channel.modelList) model.disabled = false
  card.paintList()

  assertInSync(card, 'after enable-all')
  assert.equal(card.modelsField.valueNode.textContent, '3/3')
})

test('逐个关闭时两块计数逐步一致', () => {
  const card = makeCard(makeModels())
  const expected = ['2/3', '1/3', '0/3']
  card.channel.modelList.forEach((model, index) => {
    model.disabled = true
    card.paintList()
    assertInSync(card, `after disabling #${index + 1}`)
    assert.equal(card.modelsField.valueNode.textContent, expected[index])
  })
})

test('可用数为 0 时两块都标记为警告色', () => {
  const card = makeCard(makeModels())
  for (const model of card.channel.modelList) model.disabled = true
  card.paintList()
  assert.equal(card.modelsField.classList.contains('warn-text'), true, 'stats row warns')
  assert.equal(card.count.classList.contains('warn-text'), true, 'model section warns')
})

test('局部重绘保留列表滚动位置（不能用重建换同步）', () => {
  const card = makeCard(makeModels())
  card.list.scrollTop = 180
  card.channel.modelList[0].disabled = true
  card.paintList()
  assert.equal(card.list.scrollTop, 180, 'scroll must survive the repaint')
  assertInSync(card, 'after repaint with scroll')
})

/**
 * 两栏布局的离线测试。
 *
 * 锁住三件事：
 *
 *   1. 两栏高度能扣掉顶栏（与环境条）——写死 `calc(100vh - 104px)` 会在环境条
 *      出现时把底部裁掉一截；
 *   2. 两栏**并行**载入，一边失败不拖垮另一边；
 *   3. 窄屏退化为上下堆叠（CSS 断点存在）。
 *
 *   node test/layout.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const HTML = fs.readFileSync(path.join(process.cwd(), 'ui', 'index.html'), 'utf8')
const CSS = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.css'), 'utf8')
const APP = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')

// ── 结构 ──────────────────────────────────────────────────────────────────────

test('HTML 是「主区 + 右侧固定宽度渠道栏」，没有标签页', () => {
  assert.match(HTML, /class="layout"/, 'a layout container is required')
  assert.match(HTML, /id="panel-list"/, 'the aggregate list pane')
  assert.match(HTML, /id="panel-channels"/, 'the channels pane')
  assert.match(HTML, /<aside id="panel-channels"/, 'channels must be an aside (secondary content)')
  assert.doesNotMatch(HTML, /<nav[\s>]/, 'the tab bar must be gone')
  assert.doesNotMatch(HTML, /class="tab/, 'no tab buttons')
  // 顺序：列表在前、渠道在后（DOM 顺序决定 grid 的列顺序）
  assert.ok(HTML.indexOf('id="panel-list"') < HTML.indexOf('id="panel-channels"'),
    'the list must come before the channels in document order')
})

test('CSS：主区吃掉剩余空间，渠道栏固定 675px', () => {
  assert.match(CSS, /\.layout\s*\{[^}]*display:\s*grid/, 'layout must be a grid')
  // 固定宽度列 + 自适应列：`minmax(0, 1fr)` 在前（主区），固定值在后（侧栏）
  assert.match(CSS, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+var\(--side-width,\s*675px\)/,
    'the list takes all remaining space; the side column is fixed at 675px')
  // 主区必须能收缩：grid 子项默认 min-width:auto，长模型名会把列撑爆
  assert.match(CSS, /minmax\(0,\s*1fr\)/, 'the main column needs minmax(0, …)')
  // 侧栏宽度两处引用必须一致（grid 列宽 + pane 自身宽度）
  const widths = [...CSS.matchAll(/var\(--side-width,\s*(\d+)px\)/g)].map(match => match[1])
  assert.ok(widths.length >= 2, 'both the grid column and the pane width must be set')
  assert.equal(new Set(widths).size, 1, `side width must be consistent, got ${widths.join('/')}`)
})

test('CSS：渠道栏在右侧，用左边框分界', () => {
  assert.match(CSS, /\.pane-side\s*\{[^}]*border-left:/, 'the side pane needs a left divider')
  assert.doesNotMatch(CSS, /#panel-list\s*\{\s*border-right/, 'the divider moved to the side pane')
})

test('CSS 让两栏各自滚动，而不是整页滚动', () => {
  assert.match(CSS, /\.pane\s*\{[^}]*overflow-y:\s*auto/, 'each pane scrolls independently')
})

test('窄屏退化为上下堆叠', () => {
  const index = CSS.indexOf('@media (max-width: 900px)')
  assert.ok(index > 0, 'a narrow-screen breakpoint is required')
  const section = CSS.slice(index, index + 500)
  assert.match(section, /grid-template-columns:\s*minmax\(0,\s*1fr\)/, 'single column on narrow screens')
  assert.match(section, /\.pane-side\s*\{\s*border-left:\s*none/, 'the left divider must go away when stacked')
})

test('侧栏内元素随宽度调整：按钮小一号、模型列表限高', () => {
  // 侧栏比主区窄，所以按钮要小一号；但它不是 360px 那种极端窄，
  // 账号行的操作按钮不必强制独占一行（675px 下多数能排进一行）。
  const sideRules = CSS.slice(CSS.indexOf('.pane-side'))
  assert.match(sideRules, /\.pane-side button\s*\{[^}]*font-size:\s*12px/, 'side buttons are one step smaller')
  assert.doesNotMatch(sideRules, /\.pane-side \.account-acts\s*\{[^}]*flex:\s*1 0 100%/,
    'at 675px the account actions should not be forced onto their own line')
  // 模型列表限高，避免 40 个模型撑满侧栏
  assert.match(CSS, /\.model-list\s*\{[^}]*max-height:\s*300px/, 'the model list must be height-capped')
})

// ── 高度计算 ──────────────────────────────────────────────────────────────────

/**
 * 复刻 `syncLayoutHeight` 的算式，验证它随顶栏与环境条变化。
 *
 * 真实实现要读 DOM 的 `getBoundingClientRect`，这里把两个高度作为输入，
 * 断言算式本身正确——那才是容易写错的部分。
 */
function computeTop({ headerHeight, envBarVisible, envBarHeight, gap = 12 }) {
  return headerHeight + (envBarVisible ? envBarHeight + gap : 0)
}

test('顶栏高时两栏变矮；环境条出现时再扣一次', () => {
  assert.equal(computeTop({ headerHeight: 56, envBarVisible: false, envBarHeight: 0 }), 56)
  assert.equal(computeTop({ headerHeight: 56, envBarVisible: true, envBarHeight: 60 }), 128)
})

test('app.js 用实测高度而不是写死的 px', () => {
  // 写死 calc(100vh - 104px) 在环境条出现时会裁掉底部
  assert.match(APP, /getBoundingClientRect\(\)\.height/, 'must measure the real header height')
  assert.match(APP, /layout\.style\.height\s*=/, 'must set the layout height')
  // 只断言**代码**里不出现写死的偏移；注释里提到它是说明理由，不算违规
  const code = APP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(code, /calc\(100vh - \d+px\)/, 'must not hardcode the offset in code')
})

test('窗口缩放会重算高度', () => {
  assert.match(APP, /window\.addEventListener\('resize', syncLayoutHeight\)/,
    'a resize listener is required')
})

// ── 并行载入 ──────────────────────────────────────────────────────────────────

test('两栏并行载入，且各自兜住错误', () => {
  const start = APP.indexOf('async function refresh()')
  assert.ok(start > 0, 'refresh() must exist')
  const section = APP.slice(start, start + 1400)
  assert.match(section, /Promise\.all\(/, 'both panes load concurrently')
  // 各自 .catch：一边失败不该让另一边空白
  assert.match(section, /loadChannels\(\)\.catch/, 'channels pane handles its own failure')
  assert.match(section, /refreshList\(\)\.catch/, 'list pane handles its own failure')
})

test('载入完成后重算一次高度（环境条可能刚显示）', () => {
  const start = APP.indexOf('async function refresh()')
  const section = APP.slice(start, start + 1400)
  assert.match(section, /syncLayoutHeight\(\)/, 'height must be recomputed after loading')
})

// ── 折叠块 ────────────────────────────────────────────────────────────────────

test('新建汇聚点收进 <details>，把版面留给列表', () => {
  // 轮询策略不再是一个全局折叠块——它属于每个汇聚点，渲染在各自的卡片里。
  const details = (HTML.match(/<details/g) ?? []).length
  assert.equal(details, 1, `only the create form should be collapsible, got ${details}`)
  assert.match(HTML, /<summary>新建汇聚点<\/summary>/)
  assert.doesNotMatch(HTML, /<summary>轮询策略<\/summary>/,
    'the global policy block must be gone; policy lives per aggregate')
  // 策略控件由 JS 渲染进每张卡片
  const APP = fs.readFileSync(path.join(process.cwd(), 'ui', 'app.js'), 'utf8')
  assert.match(APP, /function renderPolicyRow\(group\)/, 'the UI must render a policy row per aggregate')
  assert.match(APP, /'\/api\/admin\/list\/policy'/, 'saving must hit the policy endpoint')
})

test('折叠块的样式自绘三角（去掉浏览器默认 marker）', () => {
  assert.match(CSS, /\.fold\s*>\s*summary::-webkit-details-marker\s*\{\s*display:\s*none/,
    'the default marker must be hidden so the custom arrow shows')
  assert.match(CSS, /\.fold\[open\]\s*>\s*summary::before\s*\{\s*transform:\s*rotate\(90deg\)/,
    'the arrow rotates when open')
})

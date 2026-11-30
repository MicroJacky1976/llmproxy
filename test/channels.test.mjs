/**
 * 渠道元信息与视觉映射的离线测试。
 *
 * 这一套锁住的是「界面上看起来不对但功能正常」的部分：渠道名、主色、logo 字母。
 * 这类问题不会报错，只会让用户分不清 `qoder` 和 `qodercn`。
 *
 *   node test/channels.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { CHANNEL_PROVIDERS, channelMeta, initialsOf, withChannelMeta } from '../lib/channels.js'

test('CHANNEL_PROVIDERS: 覆盖 pack 的全部 13 个渠道', () => {
  const expected = [
    'codearts', 'buddy', 'workbuddy', 'lobsterai', 'qoder', 'qodercn',
    'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini',
  ]
  assert.equal(CHANNEL_PROVIDERS.length, expected.length)
  assert.deepEqual(CHANNEL_PROVIDERS.map(entry => entry.id).sort(), [...expected].sort())
})

test('CHANNEL_PROVIDERS: 每项都有名字、厂商与合法主色', () => {
  for (const entry of CHANNEL_PROVIDERS) {
    assert.ok(entry.name.length > 0, `${entry.id} has no name`)
    assert.match(entry.accent, /^#[0-9A-Fa-f]{6}$/, `${entry.id} accent is not a hex colour`)
    assert.ok(['browser', 'browser+sms'].includes(entry.login), `${entry.id} has an unknown login kind`)
  }
})

test('channelMeta: 未知渠道回退而不消失', () => {
  // pack 升级后新增渠道时，界面应当显示它（哪怕丑），而不是静默隐藏一个能用的渠道
  const meta = channelMeta('brand-new-channel')
  assert.equal(meta.id, 'brand-new-channel')
  assert.equal(meta.name, 'brand-new-channel')
  assert.match(meta.accent, /^#[0-9A-Fa-f]{6}$/)
  assert.equal(meta.login, 'browser')
})

test('initialsOf: logo 字母在 13 个渠道之间唯一', () => {
  // 重复的 logo 字母会让「两张卡看起来一样」，这在实际使用里就是分不清渠道
  const seen = new Map()
  for (const entry of CHANNEL_PROVIDERS) {
    const initials = initialsOf(entry.name)
    const previous = seen.get(initials)
    assert.equal(previous, undefined, `"${initials}" collides between ${previous} and ${entry.id}`)
    seen.set(initials, entry.id)
  }
  assert.equal(seen.size, CHANNEL_PROVIDERS.length)
})

test('initialsOf: 同族渠道靠中文后缀区分（Qoder vs Qoder 中国版）', () => {
  assert.equal(initialsOf('Qoder'), 'QO')
  assert.equal(initialsOf('Qoder 中国版'), 'Q中')
})

test('initialsOf: 驼峰词取大写首字母（CodeArts → CA，不是 CO）', () => {
  assert.equal(initialsOf('CodeArts'), 'CA')
  assert.equal(initialsOf('MiniMax Code'), 'MC')   // 两个词，各取首字母
  assert.equal(initialsOf('ZCode'), 'ZC')
})

test('initialsOf: 全大写短词取前两字母', () => {
  assert.equal(initialsOf('TRAE'), 'TR')
})

test('initialsOf: 空值与纯中文', () => {
  assert.equal(initialsOf(''), '?')
  assert.equal(initialsOf('   '), '?')
  assert.equal(initialsOf('华为云'), '华')
})

test('withChannelMeta: 把展示字段合并进状态行', () => {
  const merged = withChannelMeta({ provider: 'trae', accounts: { total: 0 } })
  assert.equal(merged.provider, 'trae')
  assert.equal(merged.name, 'TRAE')
  assert.equal(merged.org, '字节')
  assert.equal(merged.accent, '#00BFA6')
  assert.equal(merged.initials, 'TR')
  // 原字段必须保留
  assert.equal(merged.accounts.total, 0)
})

test('登录方式：loomy 标注了短信备用', () => {
  // pack 里 loomy 走 browser+sms，界面据此给一句「授权页可能要验证码」的提示
  assert.equal(channelMeta('loomy').login, 'browser+sms')
  assert.equal(channelMeta('trae').login, 'browser')
})

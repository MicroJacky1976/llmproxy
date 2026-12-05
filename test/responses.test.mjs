/**
 * Responses API（`POST /v1/responses`）的单元测试。
 *
 * 只测纯函数与渲染器：`parseResponsesRequest`、`ResponsesWriter`。
 * 端到端的 HTTP 行为由 contract 测试里的路由断言覆盖。
 *
 *   node test/responses.test.mjs
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseResponsesRequest, ResponsesWriter } from '../lib/server.js'

// ── 工具 ──────────────────────────────────────────────────────────────────────

/** 把一串 chunk 喂给 writer，返回累计输出。 */
function feed(writer, chunks) {
  let out = ''
  for (const chunk of chunks) out += writer.push(chunk)
  return out
}

/** 把 SSE 文本拆成 [{event, data}]。`data: [DONE]` 之类会被跳过。 */
function events(sse) {
  const out = []
  for (const block of sse.split('\n\n')) {
    if (block.trim() === '') continue
    const line = block.split('\n').find(l => l.startsWith('event: '))
    const dataLine = block.split('\n').find(l => l.startsWith('data: '))
    if (line === undefined || dataLine === undefined) continue
    out.push({ event: line.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) })
  }
  return out
}

/** 一段标准的「先文字、再一个工具调用」的 chunk 序列。 */
const TEXT_THEN_TOOL = [
  { type: 'text-delta', text: '好的，' },
  { type: 'text-delta', text: '我来查。' },
  { type: 'tool-call-delta', index: 0, id: 'call_abc', name: 'read_file', argumentsDelta: '{"pa' },
  { type: 'tool-call-delta', index: 0, argumentsDelta: 'th":"a.txt"}' },
  { type: 'usage', usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

// ── parseResponsesRequest ────────────────────────────────────────────────────

test('parseResponsesRequest：请求体必须是对象', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    const result = parseResponsesRequest(bad)
    assert.equal(result.ok, false, `${String(bad)} 应被拒绝`)
  }
})

test('parseResponsesRequest：必须有 model', () => {
  const result = parseResponsesRequest({ input: 'hi' })
  assert.equal(result.ok, false)
  assert.match(result.message, /model/)
})

test('parseResponsesRequest：必须给 input', () => {
  for (const input of [undefined, '', [], null]) {
    const result = parseResponsesRequest({ model: 'fast', input })
    assert.equal(result.ok, false, `input=${JSON.stringify(input)} 应被拒绝`)
  }
})

test('parseResponsesRequest：明确拒绝 previous_response_id', () => {
  // 我们无状态，接了也接不上上下文。宁可 400，也不要假装成功。
  const result = parseResponsesRequest({
    model: 'fast',
    input: 'hi',
    previous_response_id: 'resp_123',
  })
  assert.equal(result.ok, false)
  assert.match(result.message, /previous_response_id/)
  assert.match(result.message, /stateless/)
})

test('parseResponsesRequest：字符串 input 变成一条 user 消息', () => {
  const result = parseResponsesRequest({ model: 'fast', input: '你好' })
  assert.equal(result.ok, true)
  assert.equal(result.request.model, 'fast')
  assert.equal(result.request.stream, false)
  assert.deepEqual(result.request.messages, [
    { role: 'user', content: [{ type: 'text', text: '你好' }] },
  ])
})

test('parseResponsesRequest：instructions 变成 system 消息', () => {
  const result = parseResponsesRequest({
    model: 'fast',
    instructions: '你是助手',
    input: '你好',
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.messages[0].role, 'system')
  assert.deepEqual(result.request.messages[0].content, [{ type: 'text', text: '你是助手' }])
  assert.equal(result.request.messages[1].role, 'user')
})

test('parseResponsesRequest：message 条目的 input_text 块会被拼接', () => {
  const result = parseResponsesRequest({
    model: 'fast',
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '第一段' },
          { type: 'input_text', text: '第二段' },
        ],
      },
    ],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.request.messages[0].content, [{ type: 'text', text: '第一段第二段' }])
})

test('parseResponsesRequest：developer 角色映射成 system', () => {
  const result = parseResponsesRequest({
    model: 'fast',
    input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: '规则' }] }],
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.messages[0].role, 'system')
})

test('parseResponsesRequest：function_call + function_call_output 变成 tool_calls 与 tool 消息', () => {
  const result = parseResponsesRequest({
    model: 'fast',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '读一下 a.txt' }] },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '文件内容' },
    ],
  })
  assert.equal(result.ok, true)

  const messages = result.request.messages
  assert.equal(messages.length, 3)

  // assistant 消息必须带 tool_calls，且排在 tool 结果之前
  assert.equal(messages[1].role, 'assistant')
  assert.equal(messages[1].content[0].type, 'tool-call')
  assert.equal(messages[1].content[0].id, 'call_1')
  assert.equal(messages[1].content[0].name, 'read_file')
  assert.equal(messages[1].content[0].arguments, '{"path":"a.txt"}')

  assert.equal(messages[2].role, 'tool')
  assert.equal(messages[2].toolCallId, 'call_1')
  assert.deepEqual(messages[2].content, [{ type: 'text', text: '文件内容' }])
})

test('parseResponsesRequest：functions 工具用扁平结构也认', () => {
  const result = parseResponsesRequest({
    model: 'fast',
    input: 'hi',
    tools: [{
      type: 'function',
      name: 'read_file',
      description: '读文件',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    }],
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.tools.length, 1)
  assert.equal(result.request.tools[0].name, 'read_file')
  assert.equal(result.request.tools[0].description, '读文件')
  assert.deepEqual(result.request.tools[0].parameters, {
    type: 'object',
    properties: { path: { type: 'string' } },
  })
})

test('parseResponsesRequest：非 function 工具被过滤掉', () => {
  // web_search / file_search / computer_use / custom 都是我们转发不了的能力。
  // 直接塞给模型会变成「一个没有参数的工具」，只会让它乱调。
  const result = parseResponsesRequest({
    model: 'fast',
    input: 'hi',
    tools: [
      { type: 'web_search' },
      { type: 'custom', name: 'shell' },
      { type: 'function', name: 'ok_tool', parameters: { type: 'object', properties: {} } },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.tools.length, 1)
  assert.equal(result.request.tools[0].name, 'ok_tool')
})

test('parseResponsesRequest：max_output_tokens 与 reasoning.effort', () => {
  const result = parseResponsesRequest({
    model: 'fast',
    input: 'hi',
    max_output_tokens: 512,
    reasoning: { effort: 'high' },
    stream: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.maxTokens, 512)
  assert.equal(result.request.reasoningEffort, 'high')
  assert.equal(result.request.stream, true)
})

// ── ResponsesWriter：非流式 ──────────────────────────────────────────────────

test('非流式：文本产出 message 类型的 output item', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  feed(writer, TEXT_THEN_TOOL)

  const response = writer.response()
  assert.notEqual(response, null)
  assert.equal(response.object, 'response')
  assert.equal(response.status, 'completed')
  assert.equal(response.model, 'fast')
  assert.match(response.id, /^resp_/)

  const message = response.output.find(item => item.type === 'message')
  assert.notEqual(message, undefined)
  assert.equal(message.role, 'assistant')
  assert.equal(message.status, 'completed')
  assert.deepEqual(message.content, [{ type: 'output_text', text: '好的，我来查。', annotations: [] }])
})

test('非流式：工具调用各自是一个 function_call item', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  feed(writer, TEXT_THEN_TOOL)

  const call = writer.response().output.find(item => item.type === 'function_call')
  assert.notEqual(call, undefined)
  assert.equal(call.call_id, 'call_abc')
  assert.equal(call.name, 'read_file')
  assert.equal(call.arguments, '{"path":"a.txt"}')
  assert.equal(call.status, 'completed')
})

test('非流式：usage 用 Responses 的字段名', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  feed(writer, TEXT_THEN_TOOL)

  const usage = writer.response().usage
  assert.equal(usage.input_tokens, 11)
  assert.equal(usage.output_tokens, 7)
  assert.equal(usage.total_tokens, 18)
  assert.deepEqual(usage.input_tokens_details, { cached_tokens: 0 })
  assert.deepEqual(usage.output_tokens_details, { reasoning_tokens: 0 })
})

test('非流式：失败时返回 null（交给调用方转 HTTP 错误）', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  feed(writer, [{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }])
  assert.equal(writer.response(), null)
})

// ── ResponsesWriter：流式 ───────────────────────────────────────────────────

test('流式：开场必须是 response.created 与 response.in_progress', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  const list = events(feed(writer, [{ type: 'text-delta', text: 'hi' }]))

  assert.equal(list[0].event, 'response.created')
  assert.equal(list[1].event, 'response.in_progress')
  assert.equal(list[0].data.response.status, 'in_progress')
  assert.deepEqual(list[0].data.response.output, [])
})

test('流式：文本增量的事件序列', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  const sse = feed(writer, [{ type: 'text-delta', text: '你好' }, { type: 'finish', reason: { kind: 'stop' } }])
  sse.endsWith('')
  const list = events(sse + writer.end())
  const names = list.map(item => item.event)

  // 顺序：开场 → 开 item → 开 content part → 增量 → 收尾
  assert.deepEqual(names.slice(0, 5), [
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
  ])
  assert.ok(names.includes('response.output_text.done'))
  assert.ok(names.includes('response.content_part.done'))
  assert.ok(names.includes('response.output_item.done'))
  assert.equal(names[names.length - 1], 'response.completed')

  const delta = list.find(item => item.event === 'response.output_text.delta')
  assert.equal(delta.data.delta, '你好')
  assert.equal(delta.data.content_index, 0)

  const completed = list[list.length - 1].data.response
  assert.equal(completed.status, 'completed')
  assert.equal(completed.output[0].content[0].text, '你好')
})

test('流式：sequence_number 严格递增', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  // push 阶段就已经发出事件，必须和 end() 的输出拼在一起看
  const sse = feed(writer, TEXT_THEN_TOOL) + writer.end()
  const numbers = events(sse).map(item => item.data.sequence_number)
  for (let i = 1; i < numbers.length; i += 1) {
    assert.ok(numbers[i] > numbers[i - 1], `第 ${i} 个事件的 sequence_number 没有递增`)
  }
  assert.equal(numbers[0], 0, '第一个事件应从 0 开始')
})

test('流式：工具调用有 arguments 的 delta 与 done', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  const sse = feed(writer, TEXT_THEN_TOOL) + writer.end()
  const list = events(sse)
  const names = list.map(item => item.event)

  assert.ok(names.includes('response.output_item.added'))
  const deltas = list.filter(item => item.event === 'response.function_call_arguments.delta')
  assert.equal(deltas.length, 2, '两个增量应各发一个事件')
  assert.equal(deltas.map(d => d.data.delta).join(''), '{"path":"a.txt"}')

  const done = list.find(item => item.event === 'response.function_call_arguments.done')
  assert.equal(done.data.arguments, '{"path":"a.txt"}')

  // function_call item 必须在文本之后单独 done
  const doneItems = list.filter(item => item.event === 'response.output_item.done')
  const call = doneItems.map(item => item.data.item).find(item => item.type === 'function_call')
  assert.equal(call.call_id, 'call_abc')
  assert.equal(call.name, 'read_file')
})

test('流式：文本与工具切换时会先把前一个 item 收尾', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  const sse = feed(writer, TEXT_THEN_TOOL) + writer.end()
  const list = events(sse)

  // 找到 message 的 done 与 function_call 的 added，前者必须在前
  const messageDone = list.findIndex(
    item => item.event === 'response.output_item.done' && item.data.item.type === 'message',
  )
  const callAdded = list.findIndex(
    item => item.event === 'response.output_item.added' && item.data.item.type === 'function_call',
  )
  assert.ok(messageDone >= 0 && callAdded >= 0)
  assert.ok(messageDone < callAdded, 'message 应先 done，再开 function_call')
})

test('流式：失败时发 response.failed 而不是 completed', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  feed(writer, [{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'ALL_FAILED' } } }])
  const list = events(writer.end())
  const names = list.map(item => item.event)

  assert.ok(names.includes('response.failed'))
  assert.ok(!names.includes('response.completed'))

  const failed = list[list.length - 1].data.response
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.message, 'boom')
  assert.equal(failed.error.code, 'ALL_FAILED')
})

test('流式：没有任何输出也能正常收尾', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  writer.push({ type: 'finish', reason: { kind: 'stop' } })
  const list = events(writer.end())
  assert.equal(list[list.length - 1].event, 'response.completed')
  assert.deepEqual(list[list.length - 1].data.response.output, [])
})

test('流式：事件同时带 event: 行与 type 字段', () => {
  // 有的客户端读 SSE 的 event 名，有的只读 data.type。两个都给才稳妥。
  const writer = new ResponsesWriter({ model: 'fast' })
  writer.push({ type: 'text-delta', text: 'hi' })
  for (const item of events(writer.end())) {
    assert.equal(item.data.type, item.event, `${item.event} 的 data.type 与 event 名不一致`)
  }
})

test('usage：上游没给 total_tokens 时用 input+output 补上', () => {
  // 实测某渠道只回 input/output，total 是 0。客户端用 total 算成本，
  // 0 会让它以为这次调用免费。
  const writer = new ResponsesWriter({ model: 'fast' })
  writer.push({ type: 'text-delta', text: 'hi' })
  writer.push({ type: 'usage', usage: { inputTokens: 35, outputTokens: 17 } })
  writer.push({ type: 'finish', reason: { kind: 'stop' } })

  const usage = writer.response().usage
  assert.equal(usage.input_tokens, 35)
  assert.equal(usage.output_tokens, 17)
  assert.equal(usage.total_tokens, 52, 'total 应回退成 input+output')
})

test('usage：上游给了 total 就以它为准', () => {
  const writer = new ResponsesWriter({ model: 'fast' })
  writer.push({ type: 'text-delta', text: 'hi' })
  writer.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 99 } })
  writer.push({ type: 'finish', reason: { kind: 'stop' } })
  assert.equal(writer.response().usage.total_tokens, 99)
})

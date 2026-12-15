/**
 * smoke.mjs — 用本地 mock Gateway 验证插件：工具定义与调用、自动召回、自动捕获、
 * 画像注入、错误路径、纯函数边界。不依赖真实 Gateway 或网络。
 *
 *   node test/smoke.mjs
 */

import http from 'node:http'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

import { GatewayClient, GatewayError } from '../lib/client.js'
import {
  clampLimit,
  capturePairFrom,
  formatPersonaBlock,
  formatRecallBlock,
  itemsFrom,
  memorySessionId,
  recallQueryFrom,
  textOfContent,
} from '../lib/turns.js'

// ------------------------------------------------------------ mock Gateway
const requests = []
let failPath = null
let envelopeFailPath = null

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => {
    raw += chunk
  })
  req.on('end', () => {
    let body
    try {
      body = raw ? JSON.parse(raw) : undefined
    } catch {
      body = raw
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body })
    const json = (payload, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (failPath && req.url === failPath) return json({ code: 500, message: 'boom' }, 500)
    if (envelopeFailPath && req.url === envelopeFailPath) return json({ code: 4001, message: 'bad query' })
    if (req.method === 'GET' && req.url === '/health') return json({ status: 'ok' })
    const send = (data) => json({ code: 0, data })
    if (req.url === '/v2/atomic/search') {
      return send({
        items: [
          { id: 'm1', content: '用户偏好 TypeScript', score: 0.9 },
          { id: 'm2', content: '项目使用 pnpm 管理依赖', score: 0.8 },
        ],
      })
    }
    if (req.url === '/v2/conversation/search') return send({ items: [{ id: 'c1', content: '之前聊过 DSH 插件' }] })
    if (req.url === '/v2/conversation/add') return send({ accepted_ids: ['a1', 'a2'] })
    if (req.url === '/v2/core/read') return send({ content: '# 用户画像\n- 喜欢简洁回答' })
    json({ code: 404, message: 'not found' }, 404)
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const endpoint = `http://127.0.0.1:${port}`

// ------------------------------------------------------------ fake DSH ctx
function makeContext() {
  const records = { tools: [], listeners: new Map() }
  const ctx = {
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    tools: {
      register: (definition) => {
        records.tools.push(definition)
        return () => {}
      },
    },
    on: (name, listener) => {
      const list = records.listeners.get(name) ?? []
      list.push(listener)
      records.listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
  }
  return { ctx, records }
}

const { apply, resolveSettings, DEFAULT_SETTINGS } = await import('../index.js')
const { ctx, records } = makeContext()
const cleanup = apply(ctx, { endpoint, apiKey: 'test-key', serviceId: 'test-svc' })
const signal = new AbortController().signal
let checks = 0
const check = (condition, message) => {
  assert.ok(condition, message)
  checks += 1
}

// ------------------------------------------------------------ tools
check(records.tools.length === 4, '4 tools registered')
const byName = Object.fromEntries(records.tools.map((tool) => [tool.name, tool]))
for (const name of [
  'tencentdb_memory_search',
  'tencentdb_conversation_search',
  'tencentdb_memory_save',
  'tencentdb_persona',
]) {
  check(typeof byName[name] === 'object', `tool ${name} registered`)
}
check(byName.tencentdb_memory_search.parameters.required.includes('query'), 'query is required')
check(
  byName.tencentdb_memory_search.output.render({ query: 'x' }, { ok: true, items: [] })[0].type === 'text',
  'output.render returns text block',
)

requests.length = 0
{
  const value = await byName.tencentdb_memory_search.execute({ query: '偏好', limit: 3 }, { signal })
  check(value.ok === true && value.count === 2 && value.items.length === 2, 'memory_search returns items')
  const req = requests.find((r) => r.url === '/v2/atomic/search')
  check(!!req && req.body.query === '偏好' && req.body.limit === 3, 'memory_search request body')
  check(req.headers.authorization === 'Bearer test-key', 'Authorization header')
  check(req.headers['x-tdai-service-id'] === 'test-svc', 'x-tdai-service-id header')
}
{
  requests.length = 0
  const value = await byName.tencentdb_memory_search.execute({ query: '   ' }, { signal })
  check(value.ok === false && /query/.test(value.error), 'blank query rejected')
  check(requests.length === 0, 'no request for blank query')
}
requests.length = 0
{
  const value = await byName.tencentdb_conversation_search.execute({ query: '插件' }, { signal })
  check(value.ok === true && value.count === 1, 'conversation_search ok')
  const req = requests.find((r) => r.url === '/v2/conversation/search')
  check(!!req && req.body.query === '插件' && req.body.limit === 5, 'conversation_search default limit')
}
requests.length = 0
{
  const value = await byName.tencentdb_memory_save.execute(
    { content: '记住我喜欢深色模式' },
    { signal, agent: { session: { id: 'sess-xyz' } } },
  )
  check(value.ok === true && value.session_id === 'dsh-sess-xyz', 'memory_save defaults to current session')
  const req = requests.find((r) => r.url === '/v2/conversation/add')
  check(
    JSON.stringify(req.body.messages) === JSON.stringify([{ role: 'user', content: '记住我喜欢深色模式' }]),
    'memory_save message payload',
  )
  const explicit = await byName.tencentdb_memory_save.execute(
    { content: '手动记录', role: 'assistant', session_id: 'custom-session' },
    { signal },
  )
  check(explicit.ok === true && explicit.session_id === 'custom-session', 'memory_save explicit session')
  const lastReq = requests.filter((r) => r.url === '/v2/conversation/add').at(-1)
  check(lastReq.body.messages[0].role === 'assistant', 'memory_save role')
}
{
  const value = await byName.tencentdb_persona.execute({}, { signal })
  check(value.ok === true && value.content.includes('用户画像'), 'persona ok')
  check(byName.tencentdb_persona.output.render({}, value)[0].text === value.content, 'persona render')
}

// ------------------------------------------------------------ auto recall
const preStep = records.listeners.get('agent/pre-step')?.[0]
check(typeof preStep === 'function', 'pre-step listener registered')
requests.length = 0
{
  const userMessage = {
    id: 'u-1',
    role: 'user',
    content: [{ type: 'text', text: '我之前说过我偏好什么？' }],
    source: { kind: 'user' },
  }
  const decision = { kind: 'enter', messages: [userMessage] }
  const out = await preStep({ agent: {}, messages: [userMessage], turn: 1, step: 1, signal }, async () => decision)
  check(out.kind === 'enter' && out.messages.length === 2, 'recall prepends one message')
  check(
    out.messages[0].source.kind === 'memory-tencentdb' && out.messages[0].source.form === 'recall',
    'recall source kind/form',
  )
  check(/TypeScript/.test(out.messages[0].content[0].text), 'recall content injected')
  check(out.messages[1] === userMessage, 'original message preserved')
  check(typeof out.messages[0].id === 'string' && out.messages[0].id !== 'u-1', 'recall message has a fresh id')
  const req = requests.find((r) => r.url === '/v2/atomic/search')
  check(!!req && req.body.query === '我之前说过我偏好什么？' && req.body.limit === 5, 'recall query body')
}
{
  const noUser = await preStep({ signal }, async () => ({ kind: 'enter', messages: [] }))
  check(noUser.kind === 'enter' && noUser.messages.length === 0, 'recall skips without user message')
  const rejected = { kind: 'reject' }
  check((await preStep({ signal }, async () => rejected)) === rejected, 'recall respects reject')
}
failPath = '/v2/atomic/search'
{
  const userMessage = { id: 'u-2', role: 'user', content: [{ type: 'text', text: '失败测试' }], source: { kind: 'user' } }
  const decision = { kind: 'enter', messages: [userMessage] }
  check((await preStep({ signal }, async () => decision)) === decision, 'recall failure returns decision unchanged')
}
failPath = null

// ------------------------------------------------------------ auto capture
const turnStopping = records.listeners.get('agent/turn-stopping')?.[0]
check(typeof turnStopping === 'function', 'turn-stopping listener registered')
const makeHistory = () => [
  { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '以后回答都用中文' }] },
  {
    id: 'x1',
    role: 'user',
    source: { kind: 'memory-tencentdb', form: 'recall' },
    content: [{ type: 'text', text: '<memory-recall>old recall</memory-recall>' }],
  },
  {
    id: 'a1',
    role: 'assistant',
    source: { kind: 'model', provider: 'p', model: 'm' },
    content: [
      { type: 'reasoning', text: '思考' },
      { type: 'text', text: '好的，我会用中文回答。' },
    ],
  },
]
const history = makeHistory()
requests.length = 0
{
  check(
    turnStopping({ agent: { session: { id: 'sess-abc', deriveMessages: () => history } }, turn: 2, signal }) ===
      undefined,
    'turn-stopping listener returns immediately',
  )
  await sleep(150)
  const req = requests.find((r) => r.url === '/v2/conversation/add')
  check(!!req, 'capture request sent')
  check(req.body.session_id === 'dsh-sess-abc', 'capture session id')
  check(
    JSON.stringify(req.body.messages) ===
      JSON.stringify([
        { role: 'user', content: '以后回答都用中文' },
        { role: 'assistant', content: '好的，我会用中文回答。' },
      ]),
    'capture messages skip injected context and reasoning',
  )
}
requests.length = 0
{
  turnStopping({ agent: { session: { id: 'sess-abc', deriveMessages: () => history } }, turn: 2, signal })
  await sleep(150)
  check(requests.length === 0, 'capture dedupes the same pair')
}
requests.length = 0
{
  const history2 = [
    ...history,
    { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮问题' }] },
    {
      id: 'a2',
      role: 'assistant',
      source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'text', text: '第二轮回复' }],
    },
  ]
  turnStopping({ agent: { session: { id: 'sess-abc', deriveMessages: () => history2 } }, turn: 3, signal })
  await sleep(150)
  const adds = requests.filter((r) => r.url === '/v2/conversation/add')
  check(adds.length === 1 && adds[0].body.messages[0].content === '第二轮问题', 'capture sends the new turn')
}

// ------------------------------------------------------------ persona injection
const created = records.listeners.get('agent/created')?.[0]
check(typeof created === 'function', 'created listener registered')
{
  const injected = []
  const result = created({
    agent: { session: { id: 'sess-abc' }, inject: (message) => injected.push(message) },
    source: 'startup',
  })
  check(result === undefined, 'created listener does not block agent creation')
  await sleep(150)
  check(injected.length === 1, 'persona injected once')
  check(injected[0].source.kind === 'memory-tencentdb', 'persona source kind')
  check(/用户画像/.test(injected[0].content[0].text), 'persona text injected')
  check(typeof injected[0].id === 'string' && injected[0].id.length > 0, 'persona message has id')
}

// ------------------------------------------------------------ error paths
{
  const { ctx: badCtx, records: badRecords } = makeContext()
  const badCleanup = apply(badCtx, { endpoint: 'http://127.0.0.1:1', apiKey: 'x', serviceId: 'x', requestTimeoutMs: 500 })
  const search = badRecords.tools.find((tool) => tool.name === 'tencentdb_memory_search')
  const value = await search.execute({ query: 'x' }, { signal })
  check(value.ok === false && /Gateway|连接/.test(value.error), 'unreachable gateway returns ok:false')
  badCleanup()
}
{
  const client = new GatewayClient({ endpoint, apiKey: 'k', serviceId: 's', timeoutMs: 2000 })
  const health = await client.health()
  check(health.status === 'ok', 'health endpoint')
  const notFound = await client.post('/v2/unknown', {}).then(
    () => null,
    (error) => error,
  )
  check(notFound instanceof GatewayError && notFound.status === 404, 'non-ok HTTP becomes GatewayError')
  envelopeFailPath = '/v2/atomic/search'
  const envelopeError = await client.post('/v2/atomic/search', {}).then(
    () => null,
    (error) => error,
  )
  envelopeFailPath = null
  check(
    envelopeError instanceof GatewayError && envelopeError.code === 4001 && /bad query/.test(envelopeError.message),
    'code != 0 envelope becomes GatewayError',
  )
}

// ------------------------------------------------------------ pure helpers
{
  check(
    textOfContent([{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }]) ===
      'a\nb',
    'textOfContent joins text blocks',
  )
  const pair = capturePairFrom(makeHistory())
  check(
    pair && pair.user.text === '以后回答都用中文' && pair.assistant.text === '好的，我会用中文回答。',
    'capturePairFrom skips injected context and reasoning',
  )
  check(
    recallQueryFrom([
      { role: 'user', source: { kind: 'memory-tencentdb' }, content: [{ type: 'text', text: 'inject' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'real' }] },
    ]) === 'real',
    'recallQueryFrom picks the real prompt',
  )
  check(memorySessionId('dsh', 'a:b/c d') === 'dsh-a-b-c-d', 'memorySessionId sanitizes')
  check(clampLimit('50', 5) === 20 && clampLimit(undefined, 5) === 5 && clampLimit(-3, 5) === 1, 'clampLimit bounds')
  check(
    itemsFrom({ items: [1] }).length === 1 &&
      itemsFrom([2]).length === 1 &&
      itemsFrom({ data: { items: [3] } }).length === 1,
    'itemsFrom variants',
  )
  check(formatRecallBlock([]) === '', 'formatRecallBlock empty')
  check(formatPersonaBlock('x'.repeat(500), 200).includes('<memory-persona>'), 'formatPersonaBlock')
  const defaults = resolveSettings({})
  check(defaults.endpoint === DEFAULT_SETTINGS.endpoint && defaults.autoCapture === true, 'resolveSettings defaults')
  const clamped = resolveSettings({ recallLimit: 999, autoRecall: 'yes', endpoint: '   ' })
  check(
    clamped.recallLimit === 20 && clamped.autoRecall === true && clamped.endpoint === DEFAULT_SETTINGS.endpoint,
    'resolveSettings clamps and falls back on invalid input',
  )
}

// ------------------------------------------------------------ supervisor
{
  const { ensureGateway, resolveGatewayEntry } = await import('../lib/supervisor.js')
  // 已运行的实例被复用，不 spawn
  let spawned = 0
  const result = await ensureGateway({
    settings: { endpoint, gatewayStartTimeoutMs: 1000, gatewayEntry: '' },
    client: { health: async () => ({ status: 'ok' }) },
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    spawnImpl: () => {
      spawned += 1
      throw new Error('should not spawn')
    },
  })
  check(result.mode === 'external' && spawned === 0, 'ensureGateway reuses a running gateway')
  // 显式 gatewayEntry 指向不存在的文件 → 解析失败，ensureGateway 降级
  check(
    resolveGatewayEntry({ gatewayEntry: 'Z:/nonexistent/server.ts' }) === null,
    'invalid gatewayEntry resolves to null',
  )
  const failResult = await ensureGateway({
    settings: { endpoint, gatewayStartTimeoutMs: 1000, gatewayEntry: 'Z:/nonexistent/server.ts' },
    client: { health: async () => { throw new Error('down') } },
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    spawnImpl: () => { throw new Error('no spawn') },
  })
  check(failResult.mode === 'unavailable' && /源码|gatewayEntry|入口/.test(failResult.reason), 'ensureGateway degrades without entry')
}

// ------------------------------------------------------------ cleanup
cleanup()
check((records.listeners.get('agent/pre-step') ?? []).length === 0, 'cleanup removes pre-step listener')
check((records.listeners.get('agent/turn-stopping') ?? []).length === 0, 'cleanup removes capture listener')
check((records.listeners.get('agent/created') ?? []).length === 0, 'cleanup removes created listener')

await new Promise((resolve) => server.close(resolve))
console.log(`smoke: ${checks} checks passed`)

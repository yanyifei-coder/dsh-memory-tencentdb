/**
 * 注册给模型的 4 个记忆工具。直接构造 ToolDefinition（不 import 任何 DSH 包）：
 * 宿主以 profile link 依赖加载插件，官方 defineTool 从插件目录解析不到，
 * 而 ctx.tools.register() 只要求 name/description/parameters/output/execute。
 */

import { clampLimit, itemsFrom, memorySessionId } from './turns.js'

const MAX_RENDER_CHARS = 12000

const searchOutputSchema = envelope({
  query: { type: 'string' },
  count: { type: 'number' },
  items: { type: 'array', items: { type: 'object', additionalProperties: true } },
})

/**
 * @param {Record<string, any>} properties
 */
function envelope(properties) {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      error: { type: 'string' },
      ...properties,
    },
  }
}

function renderJson(_args, value) {
  return [{ type: 'text', text: boundedJsonText(value) }]
}

function boundedJsonText(value) {
  if (typeof value === 'string') return clip(value, MAX_RENDER_CHARS)
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = String(value)
  return clip(text, MAX_RENDER_CHARS)
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…\n(truncated ${text.length - max} chars)` : text
}

function fail(error) {
  return { ok: false, error: error instanceof Error ? error.message : String(error) }
}

/**
 * @param {{ client: import('./client.js').GatewayClient, settings: Record<string, any> }} deps
 */
export function buildTools({ client, settings }) {
  const timeoutMs = settings.requestTimeoutMs
  return [
    {
      name: 'tencentdb_memory_search',
      description:
        'Search TencentDB Agent Memory L1 long-term memories: extracted facts, user preferences, decisions and project knowledge from past conversations. Use it before answering anything that depends on earlier sessions or on what the user asked you to remember.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural-language search query (Chinese or English).' },
          limit: { type: 'integer', description: 'Maximum number of memories to return, 1-20 (default 5).', default: 5 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: { schema: searchOutputSchema, render: renderJson },
      timeoutMs: timeoutMs + 2000,
      async execute(args, exec) {
        const query = String(args?.query ?? '').trim()
        if (query === '') return { ok: false, error: 'query must not be empty' }
        try {
          const data = await client.post(
            '/v2/atomic/search',
            { query, limit: clampLimit(args?.limit, 5) },
            exec?.signal,
          )
          const items = itemsFrom(data)
          return { ok: true, query, count: items.length, items }
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      name: 'tencentdb_conversation_search',
      description:
        'Search TencentDB Agent Memory L0 raw conversations from earlier sessions. Use it to recover exact wording, dates or details that the extracted L1 memories do not cover.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural-language search query.' },
          limit: { type: 'integer', description: 'Maximum number of conversations to return, 1-20 (default 5).', default: 5 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: { schema: searchOutputSchema, render: renderJson },
      timeoutMs: timeoutMs + 2000,
      async execute(args, exec) {
        const query = String(args?.query ?? '').trim()
        if (query === '') return { ok: false, error: 'query must not be empty' }
        try {
          const data = await client.post(
            '/v2/conversation/search',
            { query, limit: clampLimit(args?.limit, 5) },
            exec?.signal,
          )
          const items = itemsFrom(data)
          return { ok: true, query, count: items.length, items }
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      name: 'tencentdb_memory_save',
      description:
        'Store one durable fact, preference or decision in TencentDB Agent Memory so later sessions can recall it. Use it when the user explicitly asks you to remember something, or when a stable fact about the user or the project will matter later. Do not store ephemeral task progress, tool output or secrets.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'The self-contained note to remember.' },
          role: {
            type: 'string',
            enum: ['user', 'assistant'],
            description: "Which side the note is attributed to (default 'user').",
          },
          session_id: {
            type: 'string',
            description: 'Memory session id to attach the note to. Defaults to the current DSH session.',
          },
        },
        required: ['content'],
        additionalProperties: false,
      },
      output: {
        schema: envelope({
          session_id: { type: 'string' },
          acceptedIds: { type: 'array', items: { type: 'string' } },
        }),
        render: renderJson,
      },
      timeoutMs: timeoutMs + 2000,
      async execute(args, exec) {
        const content = String(args?.content ?? '').trim()
        if (content === '') return { ok: false, error: 'content must not be empty' }
        const role = args?.role === 'assistant' ? 'assistant' : 'user'
        const nestedId = exec?.agent?.session?.id
        const sessionId =
          typeof args?.session_id === 'string' && args.session_id.trim() !== ''
            ? args.session_id.trim()
            : memorySessionId(settings.sessionPrefix, nestedId === undefined ? 'manual' : String(nestedId))
        try {
          const data = await client.post(
            '/v2/conversation/add',
            { session_id: sessionId, messages: [{ role, content }] },
            exec?.signal,
          )
          const rawIds = data?.accepted_ids ?? data?.acceptedIds
          return {
            ok: true,
            session_id: sessionId,
            acceptedIds: Array.isArray(rawIds) ? rawIds.map(String) : [],
          }
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      name: 'tencentdb_persona',
      description:
        'Read the TencentDB Agent Memory L3 persona: the long-term user profile (preferences, goals, working style) synthesized from earlier sessions. Use it when you need durable background about the user.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: envelope({ content: { type: 'string' } }),
        render: (_args, value) => [
          {
            type: 'text',
            text: value?.ok ? (typeof value.content === 'string' && value.content !== '' ? value.content : '(empty persona)') : boundedJsonText(value),
          },
        ],
      },
      timeoutMs: timeoutMs + 2000,
      async execute(_args, exec) {
        try {
          const data = await client.post('/v2/core/read', {}, exec?.signal)
          return { ok: true, content: typeof data?.content === 'string' ? data.content : '' }
        } catch (error) {
          return fail(error)
        }
      },
    },
  ]
}

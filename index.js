/**
 * dsh-memory-tencentdb — 腾讯云 TencentDB Agent Memory（L0→L3 四层长期记忆）的 DSH 插件。
 *
 * 上游 @tencentdb-agent-memory/memory-tencentdb 是 OpenClaw 插件；本包按 DSH 插件机制
 * 重写宿主适配层，复用同一套记忆引擎（Memory Gateway 的 v2 数据面 API）：
 *
 *   自动捕获  agent/turn-stopping → 最近一轮 user/assistant 文本 → POST /v2/conversation/add (L0)
 *   自动召回  agent/pre-step      → 本轮用户输入 → POST /v2/atomic/search (L1) → 注入 <memory-recall>
 *   画像注入  agent/created       → POST /v2/core/read (L3) → agent.inject()
 *   4 个工具  tencentdb_memory_search / tencentdb_conversation_search /
 *             tencentdb_memory_save / tencentdb_persona
 *
 * Gateway 负责重活（SQLite + 向量检索 + L1–L3 抽取），本插件是薄 HTTP 客户端，
 * 不加载任何原生模块，Gateway 不可用时自动行为静默跳过、工具返回 ok:false。
 */

import { randomUUID } from 'node:crypto'

import { GatewayClient } from './lib/client.js'
import { buildTools } from './lib/tools.js'
import { ensureGateway } from './lib/supervisor.js'
import {
  MEMORY_SOURCE_KIND,
  capturePairFrom,
  formatPersonaBlock,
  formatRecallBlock,
  itemsFrom,
  memorySessionId,
  recallQueryFrom,
  truncateText,
} from './lib/turns.js'

export const name = 'memory-tencentdb'
export const inject = ['tools']

export const DEFAULT_SETTINGS = {
  endpoint: 'http://127.0.0.1:8420',
  apiKey: 'local',
  serviceId: 'default',
  autoCapture: true,
  autoRecall: true,
  injectPersona: true,
  recallLimit: 5,
  recallMaxChars: 2000,
  recallTimeoutMs: 2500,
  requestTimeoutMs: 8000,
  captureMaxChars: 4000,
  sessionPrefix: 'dsh',
  autoStartGateway: true,
  gatewayStartTimeoutMs: 20000,
  gatewayEntry: '',
  nodePath: '',
  dataDir: '',
  llmApiKey: '',
  llmBaseUrl: '',
  llmModel: '',
}

/**
 * 把 patch config 归一化成完整设置；非法值回退默认值，越界整数钳制到安全范围。
 * @param {unknown} config
 */
export function resolveSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const str = (key) => (typeof raw[key] === 'string' && raw[key].trim() !== '' ? raw[key].trim() : undefined)
  const bool = (key) => (typeof raw[key] === 'boolean' ? raw[key] : undefined)
  const int = (key, min, max) => {
    const number = Number(raw[key])
    if (!Number.isFinite(number)) return undefined
    return Math.min(Math.max(Math.trunc(number), min), max)
  }
  return {
    endpoint: str('endpoint') ?? DEFAULT_SETTINGS.endpoint,
    apiKey: str('apiKey') ?? DEFAULT_SETTINGS.apiKey,
    serviceId: str('serviceId') ?? DEFAULT_SETTINGS.serviceId,
    autoCapture: bool('autoCapture') ?? DEFAULT_SETTINGS.autoCapture,
    autoRecall: bool('autoRecall') ?? DEFAULT_SETTINGS.autoRecall,
    injectPersona: bool('injectPersona') ?? DEFAULT_SETTINGS.injectPersona,
    recallLimit: int('recallLimit', 1, 20) ?? DEFAULT_SETTINGS.recallLimit,
    recallMaxChars: int('recallMaxChars', 200, 20000) ?? DEFAULT_SETTINGS.recallMaxChars,
    recallTimeoutMs: int('recallTimeoutMs', 100, 30000) ?? DEFAULT_SETTINGS.recallTimeoutMs,
    requestTimeoutMs: int('requestTimeoutMs', 500, 120000) ?? DEFAULT_SETTINGS.requestTimeoutMs,
    captureMaxChars: int('captureMaxChars', 100, 50000) ?? DEFAULT_SETTINGS.captureMaxChars,
    sessionPrefix: str('sessionPrefix') ?? DEFAULT_SETTINGS.sessionPrefix,
    autoStartGateway: bool('autoStartGateway') ?? DEFAULT_SETTINGS.autoStartGateway,
    gatewayStartTimeoutMs: int('gatewayStartTimeoutMs', 2000, 120000) ?? DEFAULT_SETTINGS.gatewayStartTimeoutMs,
    gatewayEntry: str('gatewayEntry') ?? DEFAULT_SETTINGS.gatewayEntry,
    nodePath: str('nodePath') ?? DEFAULT_SETTINGS.nodePath,
    dataDir: str('dataDir') ?? DEFAULT_SETTINGS.dataDir,
    llmApiKey: str('llmApiKey') ?? DEFAULT_SETTINGS.llmApiKey,
    llmBaseUrl: str('llmBaseUrl') ?? DEFAULT_SETTINGS.llmBaseUrl,
    llmModel: str('llmModel') ?? DEFAULT_SETTINGS.llmModel,
  }
}

/**
 * @param {any} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  const log = createLogger(ctx)
  const client = new GatewayClient({
    endpoint: settings.endpoint,
    apiKey: settings.apiKey,
    serviceId: settings.serviceId,
    timeoutMs: settings.requestTimeoutMs,
  })

  /** @type {Array<() => void>} */
  const disposers = []
  const own = (register) => {
    try {
      const dispose = register()
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log.warn(`[memory-tencentdb] 注册失败：${errorMessage(error)}`)
    }
  }

  // ---- Gateway 自动拉起：复用已运行实例，否则 spawn 上游包的 gateway 子进程 ----
  /** @type {import('node:child_process').ChildProcess | null} */
  let gatewayChild = null
  if (settings.autoStartGateway) {
    void ensureGateway({ settings, client, log })
      .then((result) => {
        if (result.mode === 'spawned') {
          gatewayChild = result.child
          log.info('[memory-tencentdb] Gateway 子进程已拉起并就绪')
        } else if (result.mode === 'external') {
          log.debug('[memory-tencentdb] 复用已运行的 Memory Gateway')
        } else {
          log.warn(`[memory-tencentdb] Gateway 自动拉起未成功：${result.reason}（工具与自动功能将静默降级）`)
        }
      })
      .catch((error) => {
        log.debug(`[memory-tencentdb] Gateway 拉起异常：${errorMessage(error)}`)
      })
  }

  // ---- 工具 ----
  for (const definition of buildTools({ client, settings })) {
    own(() => ctx.tools.register(definition))
  }

  // ---- 自动召回：在进入步骤前把 L1 检索结果作为独立的用户上下文消息插到本轮输入之前 ----
  if (settings.autoRecall) {
    own(() =>
      ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (!decision || decision.kind !== 'enter') return decision
        const query = recallQueryFrom(decision.messages)
        if (query === '') return decision

        let block = ''
        try {
          const data = await client.post(
            '/v2/atomic/search',
            { query: truncateText(query, 1000), limit: settings.recallLimit },
            withBudget(payload?.signal, settings.recallTimeoutMs),
          )
          block = formatRecallBlock(itemsFrom(data), {
            limit: settings.recallLimit,
            maxChars: settings.recallMaxChars,
          })
        } catch (error) {
          log.debug(`[memory-tencentdb] 自动召回跳过：${errorMessage(error)}`)
          return decision
        }
        if (block === '') return decision

        return {
          ...decision,
          messages: [
            {
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: block }],
              source: { kind: MEMORY_SOURCE_KIND, form: 'recall' },
            },
            ...decision.messages,
          ],
        }
      }),
    )
  }

  // ---- 自动捕获：轮结束时把最近一组 user/assistant 文本写入 L0（fire-and-forget） ----
  if (settings.autoCapture) {
    /** @type {Map<string, string>} */
    const lastCaptured = new Map()
    own(() =>
      ctx.on('agent/turn-stopping', (payload) => {
        try {
          const agent = payload?.agent
          const session = agent?.session
          if (!session) return
          const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
          const pair = capturePairFrom(messages)
          if (!pair) return
          const sid = String(session.id ?? 'session')
          if (lastCaptured.get(sid) === pair.key) return
          lastCaptured.set(sid, pair.key)

          const sessionId = memorySessionId(settings.sessionPrefix, sid)
          const body = {
            session_id: sessionId,
            messages: [
              { role: 'user', content: truncateText(pair.user.text, settings.captureMaxChars) },
              { role: 'assistant', content: truncateText(pair.assistant.text, settings.captureMaxChars) },
            ],
          }
          client.post('/v2/conversation/add', body).then(
            () => log.debug(`[memory-tencentdb] 已捕获 ${sessionId} 的一轮对话`),
            (error) => {
              // 失败后允许下一轮重试同一组消息
              lastCaptured.delete(sid)
              log.debug(`[memory-tencentdb] 捕获失败（稍后重试）：${errorMessage(error)}`)
            },
          )
        } catch (error) {
          log.warn(`[memory-tencentdb] 自动捕获异常：${errorMessage(error)}`)
        }
      }),
    )
    own(() =>
      ctx.on('agent/disposed', (payload) => {
        const sid = payload?.agent?.session?.id
        if (sid !== undefined) lastCaptured.delete(String(sid))
      }),
    )
  }

  // ---- 会话建立时注入 L3 画像（不阻塞 agent 创建） ----
  if (settings.injectPersona) {
    own(() =>
      ctx.on('agent/created', (payload) => {
        const agent = payload?.agent
        const signal = payload?.signal
        if (!agent || typeof agent.inject !== 'function') return
        void (async () => {
          try {
            const data = await client.post('/v2/core/read', {}, withBudget(signal, settings.recallTimeoutMs))
            const content = typeof data?.content === 'string' ? data.content.trim() : ''
            if (content === '' || signal?.aborted) return
            agent.inject({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: formatPersonaBlock(content, settings.recallMaxChars * 2) }],
              source: { kind: MEMORY_SOURCE_KIND },
            })
          } catch (error) {
            log.debug(`[memory-tencentdb] 画像注入跳过：${errorMessage(error)}`)
          }
        })()
      }),
    )
  }

  log.info(
    `[memory-tencentdb] 已注册 4 个记忆工具；autoCapture=${settings.autoCapture} autoRecall=${settings.autoRecall} injectPersona=${settings.injectPersona} autoStartGateway=${settings.autoStartGateway} endpoint=${settings.endpoint}`,
  )

  return () => {
    if (gatewayChild) {
      try {
        gatewayChild.kill()
        log.info('[memory-tencentdb] 已停止插件拉起的 Gateway 子进程')
      } catch (error) {
        log.warn(`[memory-tencentdb] 停止 Gateway 子进程失败：${errorMessage(error)}`)
      }
      gatewayChild = null
    }
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch (error) {
        log.warn(`[memory-tencentdb] 卸载失败：${errorMessage(error)}`)
      }
    }
  }
}

/** 组合外部取消信号与超时预算；环境不支持 AbortSignal.any 时退化为仅超时。 */
function withBudget(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return timeout
}

function createLogger(ctx) {
  const logger = ctx?.logger
  const call = (level, args) => {
    try {
      if (typeof logger?.[level] === 'function') logger[level](...args)
    } catch {
      /* 日志失败不影响记忆流程 */
    }
  }
  return {
    info: (...args) => call('info', args),
    warn: (...args) => call('warn', args),
    debug: (...args) => call('debug', args),
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

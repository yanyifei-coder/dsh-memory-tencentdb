/**
 * 与 DSH 会话/消息结构相关的纯函数：从 deriveMessages() 的结果里提取
 * 「本轮用户输入 + 助手回复」，以及把 L1 记忆格式化成注入块。
 */

/** 本插件注入上下文时使用的 source.kind，用于在后续轮次里识别并跳过它们。 */
export const MEMORY_SOURCE_KIND = 'memory-tencentdb'

/**
 * 只取 text 块（忽略 reasoning / tool-call / image 等）。
 * @param {unknown} content
 * @returns {string}
 */
export function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * 从一批即将进入步骤的 UserMessage 中取本轮的真实用户输入（用于召回查询）。
 * 跳过本插件注入的 <memory-recall> 等上下文。
 * @param {readonly any[]} messages
 * @returns {string}
 */
export function recallQueryFrom(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.role !== 'user') continue
    if (message.source?.kind === MEMORY_SOURCE_KIND) continue
    const text = textOfContent(message.content)
    if (text !== '') return text
  }
  return ''
}

/**
 * 从 deriveMessages() 的完整历史中取最近一组「真实用户输入 → 助手文本回复」。
 * 只接受 source.kind === 'user' 的用户消息（跳过注入上下文）与
 * source.kind === 'model' 的助手消息（跳过工具结果/系统消息）。
 * @param {readonly any[]} messages
 * @returns {{ user: { id: string, text: string }, assistant: { id: string, text: string }, key: string } | null}
 */
export function capturePairFrom(messages) {
  if (!Array.isArray(messages)) return null
  const usable = []
  for (const message of messages) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue
    if (message.role === 'user' && message.source?.kind !== 'user') continue
    if (message.role === 'assistant' && message.source?.kind !== 'model') continue
    const text = textOfContent(message.content)
    if (text === '') continue
    usable.push({ role: message.role, text, id: String(message.id ?? '') })
  }
  let assistantIndex = -1
  for (let i = usable.length - 1; i >= 0; i -= 1) {
    if (usable[i].role === 'assistant') {
      assistantIndex = i
      break
    }
  }
  if (assistantIndex < 0) return null
  let userIndex = -1
  for (let i = assistantIndex - 1; i >= 0; i -= 1) {
    if (usable[i].role === 'user') {
      userIndex = i
      break
    }
  }
  if (userIndex < 0) return null
  const user = usable[userIndex]
  const assistant = usable[assistantIndex]
  return { user, assistant, key: `${user.id}:${assistant.id}` }
}

/**
 * 从 Gateway 的响应里取出条目数组，兼容几种可能的字段名。
 * @param {unknown} data
 * @returns {any[]}
 */
export function itemsFrom(data) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object') return []
  for (const key of ['items', 'results', 'memories', 'atomics', 'conversations', 'list']) {
    const value = data[key]
    if (Array.isArray(value)) return value
  }
  if (data.data && typeof data.data === 'object') return itemsFrom(data.data)
  return []
}

/**
 * 取一条记忆的可读文本。
 * @param {unknown} item
 * @returns {string}
 */
function memoryText(item) {
  if (typeof item === 'string') return item
  if (!item || typeof item !== 'object') return ''
  for (const key of ['content', 'text', 'memory', 'summary']) {
    if (typeof item[key] === 'string' && item[key].trim() !== '') return item[key]
  }
  try {
    return JSON.stringify(item)
  } catch {
    return ''
  }
}

/**
 * 把 L1 检索结果格式化为注入到用户消息之前的 <memory-recall> 块。
 * @param {readonly any[]} items
 * @param {{ limit?: number, maxChars?: number }} [options]
 * @returns {string} 空字符串表示没有可注入内容
 */
export function formatRecallBlock(items, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.trunc(options.limit)) : 5
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(200, Math.trunc(options.maxChars)) : 2000
  const lines = []
  let used = 0
  for (const item of Array.isArray(items) ? items : []) {
    if (lines.length >= limit) break
    const text = memoryText(item).replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const clipped = truncateText(text, 500)
    if (lines.length > 0 && used + clipped.length > maxChars) break
    lines.push(`- ${clipped}`)
    used += clipped.length
  }
  if (lines.length === 0) return ''
  return [
    '<memory-recall>',
    'TencentDB Agent Memory 检索到的相关长期记忆（可能不完整或已过时，仅作参考）：',
    ...lines,
    '</memory-recall>',
  ].join('\n')
}

/**
 * 把 L3 Persona 格式化为注入块。
 * @param {string} content
 * @param {number} [maxChars]
 * @returns {string}
 */
export function formatPersonaBlock(content, maxChars = 4000) {
  const clipped = truncateText(String(content ?? '').trim(), Math.max(200, Math.trunc(maxChars)))
  return [
    '<memory-persona>',
    '以下是 TencentDB Agent Memory 沉淀的长期用户画像，仅作背景参考：',
    clipped,
    '</memory-persona>',
  ].join('\n')
}

/**
 * 把 DSH session id 转成安全的 Gateway 会话 id（Windows 文件名安全）。
 * @param {string} prefix
 * @param {string} id
 * @returns {string}
 */
export function memorySessionId(prefix, id) {
  const safePrefix = sanitizePart(prefix, 'dsh')
  const safeId = sanitizePart(id, 'manual')
  const combined = `${safePrefix}-${safeId}`
  return combined.length > 120 ? combined.slice(0, 120) : combined
}

function sanitizePart(value, fallback) {
  const cleaned = String(value ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned === '' ? fallback : cleaned
}

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncateText(text, max) {
  const value = String(text ?? '')
  const limit = Number.isFinite(max) && max > 0 ? Math.trunc(max) : 2000
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function clampLimit(value, fallback = 5) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(Math.trunc(number), 1), 20)
}

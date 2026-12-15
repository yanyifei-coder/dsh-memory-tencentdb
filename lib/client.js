/**
 * TencentDB Agent Memory v2 数据面的最小 HTTP 客户端。
 *
 * 协议与 @tencentdb-agent-memory/memory-sdk-ts 保持一致：
 *   - 请求头：Authorization: Bearer <apiKey> + x-tdai-service-id: <serviceId>
 *   - 响应信封：{ code, message, data }；code === 0 时返回 data，否则抛错
 * 不依赖任何 npm 包（只用 Node 自带的 fetch），避免 profile link 安装时的依赖解析问题。
 */

export class GatewayError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: unknown, status?: number, path?: string }} [info]
   */
  constructor(message, info = {}) {
    super(message)
    this.name = 'GatewayError'
    this.code = info.code
    this.status = info.status
    this.path = info.path
  }
}

export class GatewayClient {
  /**
   * @param {{ endpoint?: string, apiKey?: string, serviceId?: string, timeoutMs?: number }} options
   */
  constructor(options = {}) {
    this.endpoint = String(options.endpoint ?? 'http://127.0.0.1:8420').replace(/\/+$/, '')
    this.apiKey = String(options.apiKey ?? 'local')
    this.serviceId = String(options.serviceId ?? 'default')
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8000
  }

  headers() {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'x-tdai-service-id': this.serviceId,
      'Content-Type': 'application/json',
    }
  }

  health(signal) {
    return this.request('GET', '/health', undefined, signal)
  }

  post(path, body, signal) {
    return this.request('POST', path, body, signal)
  }

  /**
   * @param {'GET' | 'POST'} method
   * @param {string} path
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   */
  async request(method, path, body, signal) {
    const url = `${this.endpoint}${path}`
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    const forwardAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }

    let response
    try {
      response = await fetch(url, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      if (signal?.aborted && !timedOut) {
        const aborted = new Error('TencentDB memory request aborted')
        aborted.name = 'AbortError'
        throw aborted
      }
      if (timedOut) {
        throw new GatewayError(
          `TencentDB Agent Memory Gateway 请求超时（${this.timeoutMs}ms）：${path}`,
          { path },
        )
      }
      throw new GatewayError(
        `无法连接 TencentDB Agent Memory Gateway（${this.endpoint}）：${errorMessage(error)}。` +
          '请确认 Gateway 已启动（见插件 README），或检查插件配置 endpoint。',
        { path },
      )
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forwardAbort)
    }

    const text = await response.text().catch(() => '')
    if (!response.ok) {
      throw new GatewayError(`Gateway HTTP ${response.status}: ${clip(text, 300)}`, {
        status: response.status,
        path,
      })
    }

    let payload
    try {
      payload = text ? JSON.parse(text) : {}
    } catch {
      // /health 之类的端点可能返回非 JSON 文本
      return { raw: clip(text, 300) }
    }

    if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'code' in payload) {
      if (payload.code !== 0) {
        throw new GatewayError(
          `${typeof payload.message === 'string' && payload.message ? payload.message : `Gateway code ${String(payload.code)}`}（code=${String(payload.code)}，path=${path}）`,
          { code: payload.code, path },
        )
      }
      return payload.data ?? {}
    }
    return payload
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function clip(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

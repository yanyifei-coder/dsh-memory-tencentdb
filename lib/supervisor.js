/**
 * Gateway 自动拉起（supervisor）。
 *
 * 插件运行在 DSH Host 进程内（非 agent 工具沙箱），可以直接 spawn 子进程 ——
 * 与数据源 stdio MCP 插件同机制。流程：
 *   1. 先探测 endpoint 的 /health，已有 Gateway 在跑则直接复用（外部模式）；
 *   2. 没有则从 profile 的 node_modules 里定位上游包的 gateway 入口
 *      （插件 ESM 解析不到 profile 依赖，所以用 DSH_PROFILE_DIR 显式定位），
 *      spawn `node --experimental-transform-types server.ts`
 *      （Node 24 原生 TS 类型剥离，无 esbuild/tsx 子进程）；
 *   3. 轮询健康直到就绪或超时；失败静默降级，不影响插件其余功能。
 *
 * 上游包以 dependencies 声明、由 install_bundle 的 pnpm 安装到 profile，
 * ESM 依赖解析走 pnpm 的 .pnpm 链接结构，server.ts 的 bare import 全部可达。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, rm, writeFile, mkdir, copyFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

const UPSTREAM_PACKAGE_REL = join('@tencentdb-agent-memory', 'memory-tencentdb', 'src', 'gateway', 'server.ts')

/** Node ESM 的 node_modules 解析链：从 fromDir 逐级向上。 */
function* ancestorNodeModules(fromDir) {
  let dir = fromDir
  for (;;) {
    yield join(dir, 'node_modules')
    const parent = dirname(dir)
    if (parent === dir) return
    dir = parent
  }
}

/**
 * 定位 gateway 入口。查找链（命中即返回）：
 *   1. config.gatewayEntry 显式路径；
 *   2. profile 的 node_modules（install_bundle / pnpm 安装）；
 *   3. 插件目录逐级向上的 node_modules（含仓库自带的 vendor 引擎代码所需的依赖安装位）；
 *   4. 用户目录约定位置（与 Hermes 适配器相同的 auto-discovery 路径）。
 * @param {{ gatewayEntry?: string }} settings
 * @returns {{ entry: string, packageDir: string } | null}
 */
export function resolveGatewayEntry(settings) {
  if (settings.gatewayEntry) {
    const entry = settings.gatewayEntry
    if (!existsSync(entry)) return null
    return { entry, packageDir: '' }
  }

  const pluginRoot = join(import.meta.dirname, '..')
  const candidates = []
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir) candidates.push(join(profileDir, 'node_modules', '@tencentdb-agent-memory', 'memory-tencentdb'))
  for (const nm of ancestorNodeModules(pluginRoot)) {
    candidates.push(join(nm, '@tencentdb-agent-memory', 'memory-tencentdb'))
  }
  candidates.push(
    join(homedir(), '.memory-tencentdb', 'tdai-memory-openclaw-plugin'),
    join(homedir(), 'tdai-memory-openclaw-plugin'),
    join(homedir(), '.hermes', 'plugins', 'tdai-memory-openclaw-plugin'),
  )

  for (const packageDir of candidates) {
    const entry = join(packageDir, 'src', 'gateway', 'server.ts')
    if (existsSync(entry)) return { entry, packageDir }
  }
  return null
}

/**
 * 确保 Gateway 可用：复用已运行实例，或拉起新子进程。
 * @param {{
 *   settings: Record<string, any>,
 *   client: { health: (signal?: AbortSignal) => Promise<unknown> },
 *   log: { info: Function, warn: Function, debug: Function },
 *   spawnImpl?: typeof spawn,
 * }} deps
 * @returns {Promise<{ mode: 'external' | 'spawned' | 'unavailable', child?: import('node:child_process').ChildProcess, reason?: string }>}
 */
export async function ensureGateway({ settings, client, log, spawnImpl = spawn }) {
  // 1. 已有实例直接复用（包括用户手动启动的和上一次拉起仍存活的）
  try {
    await client.health()
    return { mode: 'external' }
  } catch {
    /* 未运行，继续拉起 */
  }

  const resolved = resolveGatewayEntry(settings)
  if (!resolved) {
    return {
      mode: 'unavailable',
      reason:
        '未找到上游 Gateway 引擎源码。请任选其一：npm install @tencentdb-agent-memory/memory-tencentdb@1.0.3 ' +
        '（装到插件目录的任一上级 node_modules）、在 config.gatewayEntry 指向 server.ts、或用 start-gateway.ps1 手动启动',
    }
  }

  // 2. 准备可运行的源码副本（Node 拒绝剥离 node_modules 下 .ts 的类型，
  //    须复制到运行时目录并把相对导入的 .js 后缀改写为 .ts）
  let runtimeDir
  try {
    runtimeDir = await prepareGatewaySources(resolved.packageDir, settings)
  } catch (error) {
    return { mode: 'unavailable', reason: `准备 Gateway 源码副本失败：${error instanceof Error ? error.message : String(error)}` }
  }

  // 2. 解析 endpoint 的 host/port
  let host = '127.0.0.1'
  let port = '8420'
  try {
    const url = new URL(settings.endpoint)
    if (url.hostname) host = url.hostname
    if (url.port) port = url.port
  } catch {
    /* endpoint 非法时让 Gateway 起来后由 client 报错 */
  }

  // 3. 组装子进程环境：继承宿主环境（用户可能已设 TDAI_LLM_*），config 显式值覆盖
  const env = { ...process.env, TDAI_GATEWAY_HOST: host, TDAI_GATEWAY_PORT: port }
  if (settings.dataDir) env.TDAI_DATA_DIR = settings.dataDir
  if (settings.llmApiKey) env.TDAI_LLM_API_KEY = settings.llmApiKey
  if (settings.llmBaseUrl) env.TDAI_LLM_BASE_URL = settings.llmBaseUrl
  if (settings.llmModel) env.TDAI_LLM_MODEL = settings.llmModel

  const command = settings.nodePath || 'node'
  let child
  try {
    child = spawnImpl(command, ['--experimental-transform-types', join(runtimeDir, 'gateway', 'server.ts')], {
      cwd: runtimeDir,
      env,
      stdio: 'ignore',
      windowsHide: true,
    })
  } catch (error) {
    return { mode: 'unavailable', reason: `无法启动 node 子进程：${error instanceof Error ? error.message : String(error)}` }
  }
  child.on('error', () => {
    /* spawn 异步失败（如 node 不在 PATH）：由健康轮询超时收尾 */
  })

  // 4. 轮询健康
  const timeoutMs = settings.gatewayStartTimeoutMs
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { mode: 'unavailable', reason: `Gateway 子进程启动后立即退出（code=${child.exitCode}）` }
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
    try {
      await client.health()
      return { mode: 'spawned', child }
    } catch {
      /* 继续等待 */
    }
  }
  try {
    child.kill()
  } catch {
    /* 忽略 */
  }
  return { mode: 'unavailable', reason: `Gateway 在 ${timeoutMs}ms 内未就绪，已终止子进程` }
}

const SKIP_SOURCE = [/[/\\]__tests__[/\\]/, /[/\\]tests[/\\]/, /\.test\.ts$/, /\.spec\.ts$/]
const REWRITE_RULES = [
  [/from\s*(['"])(\.\.?\/[^'"]+)\.js\1/g, "from $1$2.ts$1"],
  [/import\s*\(\s*(['"])(\.\.?\/[^'"]+)\.js\s*\1\s*\)/g, "import($1$2.ts$1)"],
]

/**
 * 把引擎源码准备到运行时目录：复制（跳过测试）→ 相对导入 .js → .ts →
 * 写入 ESM package.json；源包版本变化时自动重建。
 * @param {string} packageDir 上游包目录（含 package.json 与 src/）
 * @param {{ dataDir?: string }} settings
 * @returns {Promise<string>} 运行时目录（含 gateway/server.ts）
 */
export async function prepareGatewaySources(packageDir, settings) {
  const version = await readFile(join(packageDir, 'package.json'), 'utf8').then(
    (text) => String(JSON.parse(text).version ?? 'unknown'),
    () => 'unknown',
  )
  const runtimeDir = settings.dataDir
    ? join(settings.dataDir, 'gateway-src')
    : join(homedir(), '.memory-tencentdb', 'dsh-gateway-src')

  const stampPath = join(runtimeDir, '.tdai-src-version')
  const stamped = existsSync(stampPath) ? (await readFile(stampPath, 'utf8')).trim() : ''
  if (stamped === version && existsSync(join(runtimeDir, 'gateway', 'server.ts'))) {
    return runtimeDir
  }

  await rm(runtimeDir, { recursive: true, force: true })
  const srcDir = join(packageDir, 'src')
  let rewritten = 0
  for await (const rel of walk(srcDir)) {
    const target = join(runtimeDir, rel)
    await mkdir(dirname(target), { recursive: true })
    if (SKIP_SOURCE.some((re) => re.test(rel)) || !rel.endsWith('.ts')) {
      await copyFile(join(srcDir, rel), target)
      continue
    }
    let source = await readFile(join(srcDir, rel), 'utf8')
    for (const [pattern, replacement] of REWRITE_RULES) source = source.replace(pattern, replacement)
    await writeFile(target, source, 'utf8')
    rewritten += 1
  }
  await writeFile(
    join(runtimeDir, 'package.json'),
    JSON.stringify({ name: 'tdai-gateway-src', private: true, type: 'module' }),
    'utf8',
  )
  await writeFile(stampPath, version, 'utf8')
  return runtimeDir
}

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = entry.name
    if (entry.isDirectory()) {
      for await (const nested of walk(join(dir, rel))) yield join(rel, nested)
    } else if (entry.isFile()) {
      yield rel
    }
  }
}

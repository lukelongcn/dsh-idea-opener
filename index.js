/**
 * dsh-idea-opener — Host 半。
 *
 * 注册两条 webServer 路由：
 *  - POST /idea-opener/open   用 JetBrains IDEA 打开一个文件（可带行号）。
 *  - GET  /idea-opener/status 报告探测到的 IDEA 可执行文件，便于排查。
 *
 * 路由复用 DSH 组合里的 `connection` 信任栅栏（Host/Origin 校验 + 浏览器认证），
 * 请求体限制 64 KiB，只接受 application/json，只打开已存在的普通文件。
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir, platform as osPlatform } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** Cordis 插件名。 */
export const name = 'dsh-idea-opener'

/** 路由载体与信任栅栏。 */
export const inject = ['webServer', 'connection']

/** 打开文件的路由。 */
const OPEN_PATH = '/idea-opener/open'
/** 探测状态的路由。 */
const STATUS_PATH = '/idea-opener/status'
/** 请求体上限。 */
const MAX_BODY_BYTES = 64 * 1024
/** 单条路径的长度上限。 */
const MAX_PATH_LENGTH = 4096
/** 显式指定 IDEA 可执行文件的环境变量。 */
const EXE_ENV = 'DSH_IDEA_EXE'

/** 统一 JSON 响应。 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 405，并声明该路由唯一支持的方法。 */
function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/** 读取有上限的请求体；超限返回 null。 */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** 列出目录下的子目录名；不可读时返回空数组。 */
function listDirectories(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/**
 * 从目录名提取版本号，用于同来源内挑选最新安装。
 * @param {string} value - 目录名或路径。
 * @returns {number[]} 长度固定为 4 的版本段。
 */
function versionParts(value) {
  const match = /(\d+(?:\.\d+){1,3})/.exec(String(value))
  if (match === null) return [0, 0, 0, 0]
  const parts = match[1].split('.').map((part) => Number.parseInt(part, 10) || 0)
  while (parts.length < 4) parts.push(0)
  return parts.slice(0, 4)
}

/** 比较两个版本段（降序排序用）。 */
function compareVersions(left, right) {
  for (let index = 0; index < 4; index += 1) {
    const delta = (right[index] ?? 0) - (left[index] ?? 0)
    if (delta !== 0) return delta
  }
  return 0
}

/**
 * 收集候选可执行文件。
 * `group` 越小越优先：1 = Toolbox，2 = 独立安装器，3 = PATH。
 * @param {string} platform - process.platform。
 * @param {Record<string, string | undefined>} env - 进程环境变量。
 * @returns {{ path: string, group: number, version: number[] }[]}
 */
function collectCandidates(platform, env) {
  const found = []
  /**
   * @param {string} executable - 候选路径。
   * @param {number} group - 来源优先级。
   * @param {string} hint - 用于提取版本号的目录名。
   */
  const push = (executable, group, hint) => {
    if (executable && existsSync(executable)) {
      found.push({ path: executable, group, version: versionParts(hint) })
    }
  }

  if (platform === 'win32') {
    const programRoots = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
    for (const root of programRoots) {
      for (const directory of listDirectories(join(root, 'JetBrains'))) {
        if (!/^IntelliJ IDEA/i.test(directory)) continue
        push(join(root, 'JetBrains', directory, 'bin', 'idea64.exe'), 2, directory)
      }
    }

    const localPrograms = join(env.LOCALAPPDATA ?? '', 'Programs')
    for (const directory of listDirectories(localPrograms)) {
      if (!/^IntelliJ IDEA/i.test(directory)) continue
      push(join(localPrograms, directory, 'bin', 'idea64.exe'), 2, directory)
    }

    const toolbox = join(env.LOCALAPPDATA ?? '', 'JetBrains', 'Toolbox', 'apps')
    for (const application of listDirectories(toolbox)) {
      if (!/^IDEA-[UC]$/.test(application)) continue
      for (const channel of listDirectories(join(toolbox, application))) {
        for (const build of listDirectories(join(toolbox, application, channel))) {
          push(join(toolbox, application, channel, build, 'bin', 'idea64.exe'), 1, build)
        }
      }
    }

    for (const directory of String(env.PATH ?? '').split(';')) {
      if (!directory) continue
      push(join(directory, 'idea64.exe'), 3, '')
    }
  } else if (platform === 'darwin') {
    for (const root of ['/Applications', join(homedir(), 'Applications')]) {
      for (const directory of listDirectories(root)) {
        if (!/^IntelliJ IDEA.*\.app$/.test(directory)) continue
        push(join(root, directory, 'Contents', 'MacOS', 'idea'), 2, directory)
      }
    }
    for (const directory of String(env.PATH ?? '').split(':')) {
      if (!directory) continue
      push(join(directory, 'idea'), 3, '')
    }
  } else {
    for (const directory of String(env.PATH ?? '').split(':')) {
      if (!directory) continue
      push(join(directory, 'idea'), 3, '')
      push(join(directory, 'idea.sh'), 3, '')
    }
    for (const root of ['/opt', join(homedir(), '.local', 'share', 'JetBrains', 'Toolbox', 'apps')]) {
      for (const directory of listDirectories(root)) {
        if (!/^(?:IntelliJ IDEA|idea)/i.test(directory)) continue
        push(join(root, directory, 'bin', 'idea.sh'), 2, directory)
      }
    }
  }

  return found
}

/**
 * 解析要用的 IDEA 可执行文件。
 * 顺序：插件配置 executable → 环境变量 DSH_IDEA_EXE → 自动探测。
 * @param {Record<string, unknown> | undefined} config - 插件行配置。
 * @param {Record<string, string | undefined>} [env] - 进程环境变量。
 * @returns {{ path: string, source: 'configured' | 'detected' } | null}
 */
export function resolveIdeaExecutable(config, env = process.env) {
  const configured = typeof config?.executable === 'string' ? config.executable.trim() : ''
  const fromEnv = String(env[EXE_ENV] ?? '').trim()
  for (const candidate of [configured, fromEnv]) {
    if (!candidate) continue
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return { path: candidate, source: 'configured' }
      }
    } catch {
      // 忽略不可读的候选，继续探测。
    }
  }

  const candidates = collectCandidates(osPlatform(), env)
  candidates.sort((left, right) => left.group - right.group || compareVersions(left.version, right.version))
  const first = candidates[0]
  return first === undefined ? null : { path: first.path, source: 'detected' }
}

/**
 * 分离式启动 IDEA；启动事件到达即视为成功，不等待 IDE 进程。
 * @param {string} executable - IDEA 可执行文件。
 * @param {string[]} args - 参数列表。
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
function launchDetached(executable, args) {
  return new Promise((resolveResult) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolveResult(result)
    }

    let child
    try {
      child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false })
    } catch (error) {
      finish({ ok: false, message: error instanceof Error ? error.message : String(error) })
      return
    }

    child.once('error', (error) => finish({ ok: false, message: error.message }))
    child.once('spawn', () => {
      child.unref()
      finish({ ok: true })
    })
    setTimeout(() => finish({ ok: true }), 1500).unref()
  })
}

/** Host 插件入口。 */
export function apply(ctx, config = {}) {
  const log = (message) => {
    try {
      if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') {
        ctx.logger.info(`[dsh-idea-opener] ${message}`)
        return
      }
    } catch {
      // 落到 console。
    }
    console.log(`[dsh-idea-opener] ${message}`)
  }

  const webServer = ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (webServer === undefined || typeof webServer.register !== 'function') {
    log('webServer 不可用，未注册路由')
    return
  }

  const connection = ctx.connection ?? (typeof ctx.get === 'function' ? ctx.get('connection') : undefined)
  /** 复用组合的 Host/Origin 栅栏与浏览器认证；无 connection 时放行。 */
  const rejectUntrusted = (req, res) => {
    if (connection === undefined || typeof connection.requestRejection !== 'function') return false
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  /** 解析并校验请求体；返回目标路径与行号，或返回失败描述。 */
  const parseOpenRequest = (text) => {
    let body
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, status: 400, message: '请求体不是合法 JSON' }
    }
    if (typeof body !== 'object' || body === null) {
      return { ok: false, status: 400, message: '请求体必须是 JSON 对象' }
    }

    const rawPath = typeof body.path === 'string' ? body.path.trim() : ''
    if (rawPath === '' || rawPath.length > MAX_PATH_LENGTH) {
      return { ok: false, status: 400, message: 'path 必须是非空文件路径' }
    }

    let target = rawPath
    if (!isAbsolute(target)) {
      const rawCwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
      if (rawCwd === '' || !isAbsolute(rawCwd)) {
        return { ok: false, status: 400, message: '相对路径需要提供绝对 cwd' }
      }
      target = resolve(rawCwd, rawPath)
    } else {
      target = resolve(target)
    }

    const rawLine = body.line
    const line = Number.isInteger(rawLine) && rawLine > 0 && rawLine <= 10_000_000 ? rawLine : undefined

    let stats
    try {
      stats = statSync(target)
    } catch {
      return { ok: false, status: 404, message: `文件不存在：${target}` }
    }
    if (!stats.isFile()) {
      return { ok: false, status: 400, message: `不是普通文件：${target}` }
    }

    return { ok: true, target, line }
  }

  const handleOpen = async (req, res) => {
    if (rejectUntrusted(req, res)) return
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }

    const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      sendJson(res, 415, { ok: false, message: 'content-type 必须是 application/json' })
      return
    }

    const text = await readBoundedBody(req).catch(() => undefined)
    if (text === undefined) {
      sendJson(res, 400, { ok: false, message: '请求体读取失败' })
      return
    }
    if (text === null) {
      sendJson(res, 413, { ok: false, message: '请求体超过上限' })
      return
    }

    const parsed = parseOpenRequest(text)
    if (!parsed.ok) {
      sendJson(res, parsed.status, { ok: false, message: parsed.message })
      return
    }

    const executable = resolveIdeaExecutable(config)
    if (executable === null) {
      sendJson(res, 503, {
        ok: false,
        message: '没有找到 IntelliJ IDEA；安装 IDEA，或设置环境变量 DSH_IDEA_EXE 指向 idea64.exe',
      })
      return
    }

    const args = []
    if (parsed.line !== undefined) args.push('--line', String(parsed.line))
    args.push(parsed.target)

    const launched = await launchDetached(executable.path, args)
    if (!launched.ok) {
      sendJson(res, 503, { ok: false, message: `启动 IDEA 失败：${launched.message}` })
      return
    }

    log(`已用 IDEA 打开 ${parsed.target}${parsed.line === undefined ? '' : `:${parsed.line}`}`)
    sendJson(res, 200, {
      ok: true,
      path: parsed.target,
      line: parsed.line,
      executable: executable.path,
      source: executable.source,
    })
  }

  const handleStatus = (req, res) => {
    if (rejectUntrusted(req, res)) return
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const executable = resolveIdeaExecutable(config)
    sendJson(res, 200, {
      ok: true,
      platform: osPlatform(),
      executable: executable?.path ?? null,
      source: executable?.source ?? null,
    })
  }

  ctx.effect(() => {
    const disposers = []
    try {
      disposers.push(webServer.register({ kind: 'exact', path: OPEN_PATH, handler: handleOpen }))
      disposers.push(webServer.register({ kind: 'exact', path: STATUS_PATH, handler: handleStatus }))
      log(`路由已注册：POST ${OPEN_PATH}、GET ${STATUS_PATH}`)
    } catch (error) {
      // 路由注册失败时保持静默降级，不让插件激活失败阻断宿主启动。
      log(`路由注册失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          // 忽略注销失败。
        }
      }
    }
  }, 'dsh-idea-opener: routes')
}

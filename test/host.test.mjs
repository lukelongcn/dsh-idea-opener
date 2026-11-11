/**
 * Host 半的行为测试：直接装载 apply，用 mock ctx 捕获路由，再以 mock
 * 请求/响应驱动处理函数。默认不真正启动 IDEA；设置 DIO_REAL_LAUNCH=1
 * 才执行打开真实文件的用例。
 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { apply, resolveIdeaExecutable } from '../index.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = dirname(here)

/** 创建最小可用的 ctx 与路由表。 */
function createHarness() {
  const routes = new Map()
  const ctx = {
    logger: { info() {} },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    effect(fn) {
      fn()
    },
  }
  apply(ctx, {})
  return routes
}

/** 创建可被 for-await 消费的请求。 */
function createRequest({ method, contentType = 'application/json', body = '' }) {
  const request = Readable.from([Buffer.from(body)])
  request.method = method
  request.headers = { 'content-type': contentType }
  return request
}

/** 创建记录状态的响应。 */
function createResponse() {
  return {
    statusCode: 0,
    headers: new Map(),
    payload: '',
    setHeader(name, value) {
      this.headers.set(String(name).toLowerCase(), String(value))
    },
    end(chunk) {
      if (chunk !== undefined) this.payload += String(chunk)
    },
    resume() {},
  }
}

async function call(handler, request) {
  const response = createResponse()
  await handler(request, response)
  return {
    status: response.statusCode,
    body: response.payload === '' ? null : JSON.parse(response.payload),
  }
}

const routes = createHarness()
const open = routes.get('/idea-opener/open')
const status = routes.get('/idea-opener/status')
assert.ok(typeof open === 'function', 'open route must be registered')
assert.ok(typeof status === 'function', 'status route must be registered')

// status：GET 返回探测结果。
{
  const result = await call(status, createRequest({ method: 'GET' }))
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(typeof result.body.platform, 'string')
  console.log('status ->', JSON.stringify(result.body))
}

// open：错误方法。
{
  const result = await call(open, createRequest({ method: 'GET' }))
  assert.equal(result.status, 405)
}

// open：错误的 content-type。
{
  const result = await call(open, createRequest({ method: 'POST', contentType: 'text/plain', body: '{}' }))
  assert.equal(result.status, 415)
}

// open：非法 JSON。
{
  const result = await call(open, createRequest({ method: 'POST', body: '{oops' }))
  assert.equal(result.status, 400)
}

// open：相对路径缺少 cwd。
{
  const body = JSON.stringify({ path: 'index.js' })
  const result = await call(open, createRequest({ method: 'POST', body }))
  assert.equal(result.status, 400)
}

// open：文件不存在。
{
  const body = JSON.stringify({ path: join(packageRoot, 'nope-does-not-exist.ts') })
  const result = await call(open, createRequest({ method: 'POST', body }))
  assert.equal(result.status, 404)
}

// open：目录不是普通文件。
{
  const body = JSON.stringify({ path: packageRoot })
  const result = await call(open, createRequest({ method: 'POST', body }))
  assert.equal(result.status, 400)
}

// 可执行文件探测：当前机器应找到 JetBrains 安装。
{
  const executable = resolveIdeaExecutable({})
  assert.ok(executable !== null, 'expected a detected IntelliJ IDEA executable')
  console.log('detected ->', executable.path)
}

// 真实打开（可选）：会启动 IDEA。
if (process.env.DIO_REAL_LAUNCH === '1') {
  const body = JSON.stringify({ path: join(packageRoot, 'README.md'), line: 1 })
  const result = await call(open, createRequest({ method: 'POST', body }))
  assert.equal(result.status, 200)
  console.log('launch ->', JSON.stringify(result.body))
}

console.log('ok')

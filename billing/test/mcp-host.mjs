// Run after sh crates/gateway/build-release.sh. Only the container port is simulated.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const build = fileURLToPath(new URL('../../crates/gateway/build/', import.meta.url))
const testImageRef = 'registry.cloudflare.com/test/mcp@sha256:' + '1'.repeat(64)
const worker = `
  import { McpContainerDO as Host } from './index.js'
  export class McpContainerDO extends Host {
    constructor(ctx, env) {
      const expectedImage = ${JSON.stringify(testImageRef)}
      const container = {
        running: false,
        images: { base: expectedImage },
        start(options) {
          if (options?.image !== expectedImage) throw new Error('unexpected MCP image: ' + options?.image)
          if (options?.instance !== (env.EXPECTED_INSTANCE || 'lite')) throw new Error('unexpected MCP instance: ' + options?.instance)
          if (options?.enableInternet !== true) throw new Error('expected outbound internet access')
          this.running = true
        },
        destroy() { this.running = false },
        getTcpPort(port) {
          if (port !== 8080) throw new Error('unexpected MCP port')
          return env.PORT
        }
      }
      super(new Proxy(ctx, { get(target, key) {
        if (key === 'container') return container
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      } }), env)
    }
  }
  export default { fetch(req, env) {
    return env.MCP_HOST.getByName('shared').fetch(req)
  } }
`

function gateway(t, port, extraBindings = {}) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: '2026-10-01', modulesRoot: build,
    modules: [
      { type: 'ESModule', path: build + 'mcp-host-test.js', contents: worker },
      { type: 'ESModule', path: build + 'index.js' },
      { type: 'CompiledWasm', path: build + 'index_bg.wasm' },
    ],
    durableObjects: { MCP_HOST: { className: 'McpContainerDO', useSQLite: true } },
    serviceBindings: { PORT: port },
    bindings: { TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_WEBHOOK_SECRET: 'test', SESSION_TOKEN_SECRET: 'local-test-session-key', ...extraBindings },
  }))
  t.after(() => mf.dispose())
  return mf
}

const ack = () => new Response(null, { status: 202 })
const result = (id, value, headers) => Response.json({ jsonrpc: '2.0', id, result: value }, { headers })
const init = (capabilities = {}) => ({ protocolVersion: '2025-06-18', capabilities, serverInfo: { name: 'test', version: '1' } })
const warm = mf => mf.dispatchFetch('http://localhost:8080/__warm')
const call = mf => mf.dispatchFetch('http://localhost:8080/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json', 'mcp-session-id': 'customer', 'x-agent-session': 'tg:42' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 73, method: 'tools/call', params: { name: 'send_message' } }),
})

test('cold MCP discovery gates callers, releases probe sessions and handles a later outage', { timeout: 45_000 }, async t => {
  let attempts = 0, calls = 0, lists = 0, forwardedStatus = 200
  const deleted = [], notified = [], listed = Promise.withResolvers(), finish = Promise.withResolvers()
  const mf = gateway(t, async req => {
    assert.equal(new URL(req.url).pathname, '/mcp')
    const session = req.headers.get('mcp-session-id')
    if (req.method === 'DELETE') {
      deleted.push(session)
      return new Response(null, { status: 204 })
    }
    const { id, method } = await req.json()
    if (method === 'tools/call') {
      assert.equal(session, 'customer')
      assert.equal(req.headers.get('x-agent-session'), 'tg:42')
      calls++
      return new Response('original tool response', { status: forwardedStatus })
    }
    assert.equal(req.headers.get('x-agent-session'), null)
    assert.match(req.headers.get('accept'), /application\/json/)
    assert.match(req.headers.get('accept'), /text\/event-stream/)
    if (method === 'initialize') {
      assert.equal(session, null)
      switch (++attempts) {
        case 1: return new Response(null, { status: 503 })
        case 2: return new Response(null, { status: 502 })
        case 3: return new Response('starting')
        case 4: return result(id + 9, init(), { 'mcp-session-id': 'wrong-reply' })
        case 5: return result(id, init({ tools: {} }), { 'mcp-session-id': 'bad-catalog' })
        case 6: return result(id, init({ tools: {} }), { 'mcp-session-id': 'ready' })
        default: return result(id, init()) // Stateless server without a tool catalog.
      }
    }
    assert.equal(req.headers.get('mcp-protocol-version'), '2025-06-18')
    if (method === 'notifications/initialized') {
      notified.push(session)
      return ack()
    }
    assert.equal(method, 'tools/list')
    lists++
    if (session === 'bad-catalog') return result(id, { tools: [null] })
    assert.equal(session, 'ready')
    listed.resolve()
    await finish.promise
    const message = JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } })
    const events = [': priming', 'event: keepalive\r\ndata: ping', 'data: {"jsonrpc":"2.0","method":"notifications/progress"}', 'event: message\r\ndata: ' + message]
    return new Response(events.join('\r\n\r\n') + '\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const cold = Promise.all([warm(mf), warm(mf), call(mf)])
  await listed.promise
  assert.equal(calls, 0)
  finish.resolve()
  assert.deepEqual((await cold).map(r => r.status), [200, 200, 200])
  assert.equal(attempts, 6)
  assert.equal(lists, 2)
  assert.equal(calls, 1)
  assert.deepEqual(notified, ['bad-catalog', 'ready'])
  for (let i = 0; i < 50 && deleted.length < 3; i++) await delay(20)
  assert.deepEqual(deleted.toSorted(), ['bad-catalog', 'ready', 'wrong-reply'])

  forwardedStatus = 404
  assert.equal((await call(mf)).status, 404)
  assert.equal((await warm(mf)).status, 200)
  assert.equal(attempts, 6)
  forwardedStatus = 503
  assert.equal((await call(mf)).status, 503)
  assert.equal(calls, 3)
  assert.deepEqual((await Promise.all([warm(mf), warm(mf)])).map(r => r.status), [200, 200])
  assert.equal(attempts, 7)
  assert.equal(lists, 2)
  assert.deepEqual(notified, ['bad-catalog', 'ready', null])
  assert.equal(deleted.length, 3)
})

test('a cold MCP host returns 503 by its startup deadline and can recover on the next request', { timeout: 45_000 }, async t => {
  let healthy = false, attempts = 0, calls = 0
  const encoder = new TextEncoder(), released = Promise.withResolvers()
  let closeStream = () => {}
  t.after(() => closeStream())
  const mf = gateway(t, async req => {
    if (req.method === 'DELETE') {
      assert.equal(req.headers.get('mcp-session-id'), 'stalled')
      released.resolve()
      return new Response(null, { status: 204 })
    }
    const { id, method } = await req.json()
    if (method === 'initialize') {
      attempts++
      if (healthy) return result(id, init())
      if (attempts === 1) return new Response(null, { status: 503 })
      const stream = new ReadableStream({
        start(controller) {
          closeStream = () => controller.close()
          controller.enqueue(encoder.encode(': awaiting reply\n\n'))
        },
        cancel() { closeStream = () => {} },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'stalled' } })
    }
    if (method === 'notifications/initialized') return ack()
    calls++
    return new Response('recovered')
  })
  await mf.ready
  const started = Date.now()
  const failed = await Promise.all([warm(mf), call(mf)])
  assert.deepEqual(failed.map(r => r.status), [503, 503])
  assert.ok(Date.now() - started < 35_000)
  assert.equal(attempts, 2)
  assert.equal(calls, 0)
  await released.promise
  healthy = true
  assert.equal(await (await call(mf)).text(), 'recovered')
  assert.equal(calls, 1)
})

test('MCP_INSTANCE_TYPE selects the hardware tier passed to container.start', { timeout: 15_000 }, async t => {
  const mf = gateway(t, async req => {
    const { id, method } = await req.json()
    if (method === 'initialize') return result(id, init())
    if (method === 'notifications/initialized') return ack()
    return new Response('ok')
  }, { MCP_INSTANCE_TYPE: 'standard-1', EXPECTED_INSTANCE: 'standard-1' })
  assert.equal((await warm(mf)).status, 200)
})

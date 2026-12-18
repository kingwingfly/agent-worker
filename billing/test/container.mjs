// AGENT_TEST_IMAGE=<built image ID> node --test billing/test/container.mjs
// Run after worker-build. Podman supplies the container lifecycle in local workerd.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { billingModules } from './worker-modules.mjs'

const exec = promisify(execFile)
const build = fileURLToPath(new URL('../../crates/gateway/build/', import.meta.url))
const image = process.env.AGENT_TEST_IMAGE
const post = (body, headers = {}) => ({method:'POST', headers:{'content-type':'application/json', ...headers}, body:JSON.stringify(body)})

// Bind each runner listener to an unused host loopback port. The packaged agent calls
// the same local gateway URL Telegram used, with the token minted by the real AgentSessionDO.
async function localPort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

const testImageRef = 'registry.cloudflare.com/test/agent@sha256:' + '0'.repeat(64)
const bridge = `
  import Gateway, {AgentSessionDO as Session} from './index.js'
  export default Gateway
  export class AgentSessionDO extends Session {
    constructor(ctx, env) {
      let launch
      const container = {
        running: false,
        images: { base: ${JSON.stringify(testImageRef)} },
        start(options) {
          this.running = true
          launch = env.ENGINE.fetch('http://engine/start', {method:'POST', body:JSON.stringify(options)})
            .then(reply => { if (!reply.ok) throw new Error('Local image could not start') })
          ctx.waitUntil(launch)
        },
        async destroy() {
          await env.ENGINE.fetch('http://engine/stop', {method:'POST'})
          this.running = false
        },
        getTcpPort() { return { async fetch(url, init) {
          await launch
          return fetch(env.RUNNER + new URL(url).pathname, init)
        } } },
        async setInactivityTimeout() {}
      }
      super(new Proxy(ctx, {get(target, key) {
        if (key === 'container') return container
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      }}), env)
    }
  }`

test('the deployed runner launches Pi and completes Telegram chats through its authenticated gateway', {
  skip: !image && 'set AGENT_TEST_IMAGE to a locally built agent image', timeout:90_000
}, async t => {
  const runnerPort = await localPort(), approvalPort = await localPort()
  const name = 'agent-worker-pi-test-' + crypto.randomUUID()
  const stop = () => exec('podman', ['rm','-f','--ignore',name])
  const starts = [], calls = [], messages = [], mcp = []
  const engine = async req => {
    if (new URL(req.url).pathname === '/stop') await stop()
    else {
      const {image: startImage, instance, env, enableInternet} = await req.json()
      assert.equal(startImage, testImageRef)
      assert.equal(instance, 'basic')
      assert.equal(enableInternet, true)
      assert.equal(env.AGENT_MODEL_FROM_GATEWAY, 'true')
      assert.ok(env.AGENT_SESSION_TOKEN)
      assert.equal(env.LLM_API_KEY, undefined)
      starts.push(env.AGENT_WORKER_ORIGIN)
      const vars = {...env, RUNNER_LISTEN:'127.0.0.1:'+runnerPort, RUNNER_APPROVER_LISTEN:'127.0.0.1:'+approvalPort}
      await exec('podman', ['run','-d','--pull=never','--network=host','--name',name,
        ...Object.entries(vars).flatMap(([key,value]) => ['-e', key+'='+value]), image])
    }
    return new Response('ok')
  }
  async function fixture(req) {
    const {hostname,pathname} = new URL(req.url)
    const body = await req.json()
    if (hostname === 'telegram.test') {
      messages.push({method:pathname.split('/').at(-1), text:body.text})
      return Response.json({ok:true,result:{message_id:messages.length}})
    }
    if (hostname === 'mcp.test') {
      mcp.push(body.method)
      if (!('id' in body)) return new Response(null,{status:202})
      const result = body.method === 'initialize'
        ? {protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}
        : {tools:[]}
      return Response.json({jsonrpc:'2.0',id:body.id,result})
    }
    assert.equal(hostname, 'model.test')
    assert.equal(pathname, '/v1/chat/completions')
    assert.equal(req.headers.get('authorization'), 'Bearer mock-provider-key')
    assert.equal(body.model, 'container-test-model')
    calls.push(body)
    const text = 'Pi container reply ' + calls.length
    const data = [{choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]},
      {choices:[{index:0,delta:{},finish_reason:'stop'}]},
      {choices:[],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}}]
    return new Response(data.map(chunk => 'data: '+JSON.stringify({id:'test',model:body.model,created:1,...chunk})+'\n\n').join('')+'data: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}})
  }
  const mf = new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',workers:[
    {name:'gateway',compatibilityDate:'2026-10-01',modulesRoot:build,
      modules:[{type:'ESModule',path:build+'container-test.js',contents:bridge},{type:'ESModule',path:build+'index.js'},
        {type:'CompiledWasm',path:build+'index_bg.wasm'}],
      durableObjects:{SESSION:{className:'AgentSessionDO',useSQLite:true}},r2Buckets:['STATE'],outboundService:'outbound',
      serviceBindings:{BILLING:{name:'merchant',entrypoint:'GatewayBilling'},ENGINE:engine},
      bindings:{BILLING_ENABLED:'true',SESSION_TOKEN_SECRET:'local-container-test-signing-key',TELEGRAM_WEBHOOK_SECRET:'local-hook',
        TELEGRAM_API_BASE:'https://telegram.test',TELEGRAM_BOT_TOKEN:'mock',DEV_MCP_URL:'https://mcp.test',
        MODEL:'container-test-model',LLM_API_FORMAT:'openai-completions',LLM_BASE_URL:'https://model.test/v1',LLM_API_KEY:'mock-provider-key',
        RUNNER:'http://127.0.0.1:'+runnerPort}},
    {name:'merchant',...billingModules,compatibilityDate:'2026-10-01',routes:['billing.test/*'],access:{aud:'test'},
      durableObjects:{LEDGER:{className:'BillingLedger',useSQLite:true}},r2Buckets:['STATE']},
    {name:'outbound',modules:true,compatibilityDate:'2026-10-01',serviceBindings:{FIXTURE:fixture},
      script:`export default {fetch(req,env){return new URL(req.url).hostname === '127.0.0.1' ? fetch(req) : env.FIXTURE.fetch(req)}}`}
  ]}))
  t.after(async () => { try { await mf.dispose() } finally { await stop() } })
  const origin = (await mf.ready).origin
  assert.equal((await mf.dispatchFetch('https://billing.test/admin/api/settings',
    post({service_enabled:true,admission_mode:'open',billing_mode:'free'}))).status,200)
  const webhook = (url, text, secret) => mf.dispatchFetch(url+'/tg/webhook', post({
    message:{message_id:1,chat:{id:42,type:'private'},from:{id:42},text}
  },{'x-telegram-bot-api-secret-token':secret, 'x-forwarded-host':'unused.invalid', 'x-session-webhook-origin':'https://unused.invalid'}))
  assert.equal((await webhook(origin, 'ignored', 'wrong')).status,403)
  assert.equal(starts.length,0)
  const moved = new URL(origin)
  moved.hostname = 'localhost'
  for (const [index, [gateway, prompt]] of [
    [origin, 'first packaged turn'], [origin, 'second packaged turn'], [moved.origin, 'turn on the new address'],
  ].entries()) {
    assert.equal((await webhook(gateway, prompt, 'local-hook')).status,200)
    const answered = () => messages.some(m => ['sendMessage','editMessageText'].includes(m.method) && m.text?.includes('Pi container reply '+(index+1)))
    for (let retry=0; retry<300 && !answered(); retry++) await delay(100)
    assert.ok(answered(), 'Telegram did not receive the Pi reply for turn '+(index+1))
  }
  assert.deepEqual(starts,[origin,moved.origin])
  assert.equal(calls.length,3)
  assert.match(JSON.stringify(calls[1].messages), /first packaged turn/)
  assert.match(JSON.stringify(calls[2].messages), /second packaged turn/)
  assert.ok(mcp.includes('tools/list'))
  await exec('podman',['exec',name,'sh','-c','test "$(readlink -f /usr/local/bin/agent-pi)" = /opt/agent-pi/main.mjs && ! command -v claude'])
  const inspect = `
    const fs = require('node:fs')
    const live = fs.readdirSync('/proc').filter(id => /^\\d+$/.test(id)).some(id => {
      try {
        const [exe, script] = fs.readFileSync('/proc/' + id + '/cmdline', 'utf8').split('\\0')
        return exe?.endsWith('node') && script?.endsWith('/agent-pi')
      } catch { return false }
    })
    process.exit(live ? 0 : 1)`
  await exec('podman',['exec',name,'node','-e',inspect])
})

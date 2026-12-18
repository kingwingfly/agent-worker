// Run after worker-build. Exercise the compiled Rust gateway, AgentSessionDO and real billing binding together.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { billingModules } from './worker-modules.mjs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const build = fileURLToPath(new URL('../../crates/gateway/build/', import.meta.url))
const secret = 'session-test-key-for-local-runtime'
const post = (body, headers={}) => ({ method:'POST', headers:{'content-type':'application/json',...headers}, body:JSON.stringify(body) })
const person = 12345, group = -44
const message = (text, chat=person) => ({ message:{message_id:18,chat:{id:chat,type:chat===person?'private':'group'},from:{id:person},text} })
function token(session) {
  const payload = 'v1.' + Buffer.from(session).toString('base64url') + '.' + (Math.floor(Date.now()/1000)+3600)
  return payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url')
}

test('compiled gateway enforces cross-chat quota, pays out Stars receipts and preserves unbilled deployments',async t=>{
  const sent=[], models=[], tools=[]
  const registration = {url:'https://agent.test/tg/webhook',has_custom_certificate:false,max_connections:23,
    allowed_updates:['message','callback_query','guest_message','stopped_message_generation','poll']}
  let unavailableInfo = false
  let rotateAfterCount
  const gateway = enabled => ({
    name:enabled?'paid':'free', compatibilityDate:'2026-10-01', modulesRoot:build,
    modules:[{type:'ESModule',path:build+'index.js'},{type:'CompiledWasm',path:build+'index_bg.wasm'}],
    durableObjects:{SESSION:{className:'AgentSessionDO',useSQLite:true}},r2Buckets:{STATE:'gateway-state'},
    serviceBindings:enabled?{BILLING:{name:'merchant',entrypoint:'GatewayBilling'}}:{},outboundService:'upstreams',
    bindings:{BILLING_ENABLED:String(enabled),ALLOWED_TG_USERS:enabled?'999':'*',PUBLIC_ORIGIN:'https://agent.test',LLM_BASE_URL:'https://model.test',
      MODEL:'large',SMALL_MODEL:'small',LLM_API_KEY:'test-model-key',TELEGRAM_API_BASE:'https://tg.test',TELEGRAM_BOT_TOKEN:'test-bot',
      TELEGRAM_WEBHOOK_SECRET:'test-webhook',SESSION_TOKEN_SECRET:secret,DEV_RUNNER_URL:'https://runner.test',DEV_MCP_URL:'https://mcp.test'}
  })
  const chatGateway = gateway(true)
  delete chatGateway.bindings.PUBLIC_ORIGIN
  chatGateway.name = 'chat'
  chatGateway.bindings.LLM_API_FORMAT = 'openai-completions'
  chatGateway.bindings.LLM_BASE_URL = 'https://model.test/v1'
  const responsesGateway = {...chatGateway, name:'responses',bindings:{...chatGateway.bindings,LLM_API_FORMAT:'openai-responses'}}
  delete responsesGateway.bindings.LLM_BASE_URL
  delete responsesGateway.bindings.LLM_API_KEY
  responsesGateway.bindings.LLM_AUTH_STYLE = 'x-api-key'
  const mf=new Miniflare(convertV4MiniflareOptions({workers:[gateway(true),gateway(false),chatGateway,responsesGateway,{
    name:'merchant', ...billingModules, compatibilityDate:'2026-10-01',
    routes:['bill.test/*'], access:{ aud:'local-billing-admin' },
    durableObjects:{LEDGER:{className:'BillingLedger',useSQLite:true}},r2Buckets:{STATE:'gateway-state'}
  },{
    name:'upstreams', compatibilityDate:'2026-10-01',modules:true,
    script:`export default {fetch(req,env) {
      if(new URL(req.url).hostname==='runner.test') {
        if(req.headers.get('upgrade')==='websocket') {
          const [client,server]=Object.values(new WebSocketPair()); server.accept();
          server.addEventListener('message', event => {
            const frame=JSON.parse(event.data)
            if(frame.type==='user_message' && frame.text==='build a report') {
              server.send(JSON.stringify({type:'turn_done',seq:1,turn_id:frame.turn_id,
                result:{is_error:false,subtype:'success',text:'The report is ready.',artifacts:[{path:'report.txt',size:11}]}}))
            }
          })
          return new Response(null,{status:101,webSocket:client})
        }
        if(new URL(req.url).pathname==='/files/out/report.txt') return new Response('test report')
        if(req.method==='GET'&&new URL(req.url).pathname==='/state') return new Response('state',{headers:{'content-length':'5'}})
        return new Response(null,{status:201})
      }
      return env.FIXTURE.fetch(req)
    }}`,
    serviceBindings:{FIXTURE:async req=>{
      const url=new URL(req.url)
      if(url.hostname==='mcp.test') {
        tools.push(url.pathname)
        return Response.json({ok:true})
      }
      if(url.hostname==='tg.test'&&url.pathname.endsWith('/sendDocument')) return Response.json({ok:true,result:{message_id:50}})
      const body=await req.json()
      if(url.hostname==='tg.test'){
        const method=url.pathname.split('/').at(-1)
        sent.push({method,body})
        if (method === 'getWebhookInfo' && unavailableInfo) return Response.json({ok:false,description:'Management API temporarily unavailable'})
        if (method === 'getWebhookInfo') return Response.json({ok:true,result:registration})
        if (method === 'setWebhook') {
          assert.equal(body.url,registration.url)
          assert.equal(body.secret_token,'test-webhook')
          assert.equal(body.drop_pending_updates,false)
          assert.equal(body.max_connections,23)
          assert.deepEqual(body.allowed_updates,[...registration.allowed_updates,'pre_checkout_query'])
          registration.allowed_updates=body.allowed_updates
          return Response.json({ok:true,result:true})
        }
        return Response.json({ok:true,result:{message_id:sent.length}})
      }
      assert.ok(['model.test','dashboard-model.test'].includes(url.hostname))
      models.push({host:url.hostname,path:url.pathname,query:url.search,body,auth:req.headers.get('authorization'),apiKey:req.headers.get('x-api-key')})
      if (url.pathname.startsWith('/switch/') && !url.pathname.endsWith('/count_tokens')) {
        return Response.json({usage:{input_tokens:4,output_tokens:3}})
      }
      if (url.pathname.startsWith('/redirect/')) return Response.redirect('https://model.test/v1/responses', 307)
      if (url.pathname === '/v1/responses') {
        assert.equal(url.hostname, 'dashboard-model.test')
        assert.equal(req.headers.get('x-api-key'), 'fixture-responses')
        assert.equal(req.headers.get('authorization'), null)
        assert.equal(body.store, false)
        assert.equal(body.reasoning, undefined)
        const usage={input_tokens:12,output_tokens:3,input_tokens_details:{cached_tokens:4}}
        return new Response('event: response.completed\ndata: '+JSON.stringify({type:'response.completed',response:{usage}})+'\n\n',
          {headers:{'content-type':'text/event-stream'}})
      }
      if (url.pathname === '/v1/chat/completions') {
        assert.equal(req.headers.get('authorization'), 'Bearer test-model-key')
        assert.equal(body.stream_options.include_usage, true)
        const usage={prompt_tokens:12,completion_tokens:3,prompt_tokens_details:{cached_tokens:4}}
        return new Response('data: '+JSON.stringify({choices:[],usage})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
      }
      if(url.pathname.endsWith('/count_tokens')) {
        if (rotateAfterCount) {
          const rotate = rotateAfterCount
          rotateAfterCount = null
          await rotate()
        }
        return Response.json({input_tokens:4})
      }
      if(body.stream) return new Response('event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n',
        {headers:{'content-type':'text/event-stream'}})
      return Response.json({type:'message',content:[],usage:{input_tokens:4,output_tokens:6}})
    }}
  }]}))
  t.after(()=>mf.dispose())
  const paid=await mf.getWorker('paid'), free=await mf.getWorker('free')
  const webhook=(target,update)=>target.fetch('https://agent.test/tg/webhook',post(update,{'x-telegram-bot-api-secret-token':'test-webhook'}))
  const ask=(target,options={})=>target.fetch('https://agent.test/llm/v1/messages?beta=true',post({model:'large',messages:[{role:'user',content:'hi'}],max_tokens:50,...options},
    {authorization:'Bearer '+token('tg:'+group)}))
  const tool=path=>paid.fetch('https://agent.test'+path,{headers:{authorization:'Bearer '+token('tg:'+group)}})
  async function setProvider(fields) {
    const url = 'https://bill.test/admin/api/provider'
    const {revision} = await (await mf.dispatchFetch(url)).json()
    assert.equal((await mf.dispatchFetch(url,post({...fields,revision}))).status, 200)
  }
  const config=await (await mf.dispatchFetch('https://bill.test/admin/api/settings')).json()
  assert.equal(config.mode,'closed')
  await webhook(paid,message('/account'))
  assert.match(sent.at(-1).body.text,/access is closed/)
  await webhook(paid,message('/topup 1'))
  assert.equal(sent.at(-1).method,'sendMessage')
  assert.match(sent.at(-1).body.text,/access is closed/)
  const application=message('/apply Please approve my research account')
  application.message.from.first_name='Ada'
  application.message.from.username='ada_test'
  await webhook(paid,application)
  assert.match(sent.at(-1).body.text,/waiting for admin review/)
  const queue=await (await mf.dispatchFetch('https://bill.test/admin/api/applications')).json()
  assert.deepEqual([queue.applications[0].user,queue.applications[0].username,queue.applications[0].note],[String(person),'ada_test','Please approve my research account'])
  const change=await mf.dispatchFetch('https://bill.test/admin/api/settings',post({service_enabled:true,billing_mode:'paid',allow_stars_only:true,include_free_allowance:true,free_weekly_tokens:16}))
  assert.equal(change.status,200)
  const beforeGroup=sent.length
  await webhook(paid,message('hello',group))
  assert.equal(sent.length,beforeGroup)
  await webhook(paid,message('/new'))
  assert.match(sent.at(-1).body.text,/waiting for admin review/)
  await webhook(paid,{callback_query:{id:'cb',from:{id:person},message:message('').message,data:'resume'}})
  assert.equal(sent.at(-1).method,'answerCallbackQuery')
  assert.match(sent.at(-1).body.text,/waiting for admin review/)
  await mf.dispatchFetch('https://bill.test/admin/api/users/'+person+'/access',post({status:'approved',expected:'pending'}))
  assert.equal((await ask(paid)).status,403)
  assert.equal((await webhook(paid,message('/account'))).status,200)
  assert.match(sent.at(-1).body.text,/Available tokens: 16/)
  const code = sent.at(-1).body.reply_markup.inline_keyboard[0][0].copy_text.text
  assert.match(code,/^[0-9a-f-]{36}$/)
  assert.ok(sent.at(-1).body.text.includes('<code>'+code+'</code>'))
  await webhook(paid,message('/account',group))
  assert.match(sent.at(-1).body.text,/private chat/)
  await webhook(paid,message('hello',group))
  assert.equal((await tool('/mcp')).status,200)
  const readAccount=async ()=>(await mf.dispatchFetch('https://bill.test/admin/api/users/'+person)).json()
  const base_url = 'https://dashboard-model.test/tenant/v1'
  await setProvider({base_url, api_key:'fixture-first'})
  rotateAfterCount = () => setProvider({base_url, api_key:'fixture-rotated'})
  const beforeRotation = models.length
  const earlyError=await ask(paid,{stream:true})
  assert.match(await earlyError.text(),/event: error/)
  assert.deepEqual(models.slice(beforeRotation).map(m=>[m.host,m.path,m.auth]), [
    ['dashboard-model.test','/tenant/v1/messages/count_tokens','Bearer fixture-first'],
    ['dashboard-model.test','/tenant/v1/messages','Bearer fixture-first']
  ])
  for(let i=0;i<30 && (await readAccount()).available_tokens!==16;i++) {
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.equal((await readAccount()).available_tokens,16,'a failed stream must release the reservation')
  const beforeAnswer=models.length
  const context={edits:[{type:'clear_tool_uses_20250919'}]}
  const answer=await ask(paid,{context_management:context})
  assert.equal(answer.status,200,await answer.text())
  assert.deepEqual(models.slice(beforeAnswer).map(m=>m.path),['/tenant/v1/messages/count_tokens','/tenant/v1/messages'])
  for(const request of models.slice(beforeAnswer)) {
    assert.equal(request.host,'dashboard-model.test')
    assert.equal(request.auth,'Bearer fixture-rotated')
    assert.equal(request.query,'?beta=true')
    assert.deepEqual(request.body.context_management,context)
  }
  assert.equal(models.at(-1).body.max_tokens,6)
  await setProvider({use_wrangler:true})
  for(let i=0;i<25;i++){
    const detail=await (await mf.dispatchFetch('https://bill.test/admin/api/users/'+person)).json()
    if(detail.billable_tokens===10) break
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  const refused=await ask(paid)
  assert.equal(refused.status,402)
  await webhook(paid,message('hello in private'))
  assert.match(sent.at(-1).body.text,/\/topup/)
  registration.has_custom_certificate=true
  await webhook(paid,message('/topup 3.25'))
  assert.equal(sent.at(-1).method,'sendMessage')
  assert.match(sent.at(-1).body.text,/paysupport/)
  assert.equal(sent.some(call=>call.method==='setWebhook'),false)
  // Container origin and the authenticated registration may use different domains.
  delete registration.has_custom_certificate
  registration.url = 'https://telegram-alias.test/tg/webhook'
  await paid.fetch(registration.url, post(message('/topup 3.25'),{'x-telegram-bot-api-secret-token':'test-webhook'}))
  const invoice=sent.at(-1)
  assert.equal(invoice.method,'sendInvoice')
  assert.equal(invoice.body.prices[0].amount,Math.ceil(3.25*config.stars_per_usd))
  const purchase={invoice_payload:invoice.body.payload,currency:'XTR',total_amount:invoice.body.prices[0].amount}
  await webhook(paid,{pre_checkout_query:{id:'q1',from:{id:person},...purchase}})
  assert.equal(sent.at(-1).body.ok,true)
  const receipt={message:{...message('').message,successful_payment:{...purchase,telegram_payment_charge_id:'test-stars-charge'}}}
  for(let i=0;i<2;i++) assert.equal((await webhook(paid,receipt)).status,200)
  assert.equal((await readAccount()).wallet_tokens,3_250_000)
  await webhook(paid,message('/subscribe'))
  const confirmation=sent.at(-1).body.text.match(/\/subscribe [a-f0-9-]{36}/)[0]
  assert.equal((await readAccount()).subscriptions.length,0)
  await webhook(paid,message(confirmation))
  await webhook(paid,message(confirmation))
  const detail=await readAccount()
  assert.equal(detail.wallet_tokens,1_250_000)
  assert.equal(detail.subscriptions.length,1)
  assert.equal(detail.available_tokens,detail.wallet_tokens + detail.allowance_tokens - 16)
  assert.equal(detail.allowance_tokens,320)
  assert.equal((await ask(paid)).status,200)
  await webhook(paid,message('/unsubscribe'))
  assert.equal((await readAccount()).subscriptions[0].auto_renew,false)

  // The compiled AgentSessionDO reports this completed turn and writes the runner's file to the shared R2 bucket.
  assert.equal((await webhook(paid,message('build a report'))).status,200)
  const admin=path=>mf.dispatchFetch('https://bill.test'+path)
  let turn
  for(let attempt=0;attempt<80&&!turn;attempt++){
    const history=await (await admin('/admin/api/users/'+person+'/history')).json()
    turn=history.turns.find(entry=>entry.prompt==='build a report')
    if(!turn) await new Promise(resolve=>setTimeout(resolve,50))
  }
  assert.equal(turn?.answer,'The report is ready.')
  const files=await (await admin('/admin/api/users/'+person+'/files?turn='+turn.id)).json()
  assert.equal(files.files[0].name,'report.txt')
  assert.deepEqual(await (await admin(files.files[0].preview_url)).json(),{text:'test report',truncated:false})
  assert.equal(await (await admin(files.files[0].url)).text(),'test report')

  await mf.dispatchFetch('https://bill.test/admin/api/settings',post({allow_stars_only:false}))
  const startingWallet=(await readAccount()).wallet_tokens
  const unconfigured=models.length
  assert.equal((await ask(paid)).status,403)
  assert.equal(models.length,unconfigured)
  assert.equal((await tool('/file')).status,403)
  const freeAccess=await mf.dispatchFetch('https://bill.test/admin/api/settings',post({access_mode:'free'}))
  assert.equal(freeAccess.status,200)
  assert.equal((await ask(paid)).status,200)
  assert.equal(models.length,unconfigured+1)
  assert.equal(models.at(-1).body.max_tokens,50)
  const unlimited=await readAccount()
  assert.equal(unlimited.available_tokens,null)
  assert.equal(unlimited.wallet_tokens,startingWallet)
  assert.equal((await tool('/file')).status,200)
  await mf.dispatchFetch('https://bill.test/admin/api/users/'+person+'/access',post({status:'revoked'}))
  assert.equal((await ask(paid)).status,403)
  assert.equal(models.length,unconfigured+1)
  assert.equal((await tool('/mcp')).status,403)
  assert.deepEqual(tools,['/mcp','/file'])

  await mf.dispatchFetch('https://bill.test/admin/api/settings',post({admission_mode:'open'}))
  assert.equal((await ask(paid)).status,200)
  assert.equal((await tool('/file')).status,200)
  const newcomer = person + 1
  const privateUpdate = text => ({message:{message_id:15,chat:{id:newcomer,type:'private'},from:{id:newcomer},text}})
  await webhook(paid,privateUpdate('/apply'))
  assert.match(sent.at(-1).body.text,/No application is needed/)
  await mf.dispatchFetch('https://bill.test/admin/api/settings',post({billing_mode:'paid',allow_stars_only:true,include_free_allowance:false}))
  await webhook(paid,privateUpdate('hello'))
  assert.match(sent.at(-1).body.text,/topup/)
  unavailableInfo = true
  await webhook(paid,privateUpdate('/topup 1'))
  unavailableInfo = false
  assert.equal(sent.at(-1).method,'sendInvoice')
  const newInvoice=sent.at(-1).body
  await webhook(paid,{pre_checkout_query:{id:'open-precheck',from:{id:newcomer},invoice_payload:newInvoice.payload,currency:'XTR',total_amount:newInvoice.prices[0].amount}})
  assert.equal(sent.at(-1).body.ok,true)

  // A metered Chat Completions provider needs no Anthropic count endpoint. Its
  // streamed final usage includes cached input in prompt_tokens.
  await mf.dispatchFetch('https://bill.test/admin/api/settings',post({include_free_allowance:true,free_weekly_tokens:3000}))
  const chat=await mf.getWorker('chat')
  await webhook(chat,privateUpdate('hello again'))
  const balance=async()=>(await (await mf.dispatchFetch('https://bill.test/admin/api/users/'+newcomer)).json()).available_tokens
  const beforeChat=await balance()
  const request={model:'large',stream:true,max_completion_tokens:10000,messages:[{role:'user',content:'hello'}]}
  const headers={authorization:'Bearer '+token('tg:'+newcomer)}
  const generate=body=>chat.fetch('https://agent.test/llm/v1/chat/completions',post(body,headers))
  assert.equal((await generate({...request,model:'unlisted'})).status,403)
  assert.equal((await generate({...request,n:2})).status,400)
  const beforeCalls=models.length
  const completion=await generate(request)
  assert.equal(completion.status,200,await completion.text())
  assert.equal(models.length,beforeCalls+1)
  assert.ok(models.at(-1).body.max_completion_tokens < 10000)
  for(let i=0;i<50 && await balance()!==beforeChat-18;i++) await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(await balance(),beforeChat-18)

  const responses=await mf.getWorker('responses')
  await webhook(responses,privateUpdate('use responses'))
  const respond=body=>responses.fetch('https://agent.test/llm/v1/responses',post(body,headers))
  const input={model:'large',reasoning:{effort:'none'},input:[{role:'user',content:[{type:'input_text',text:'hello'}]}],stream:true,max_output_tokens:10000}
  assert.equal((await respond({...input,previous_response_id:'external'})).status,400)
  const beforeSetup = models.length
  assert.equal((await respond(input)).status,503)
  assert.equal(models.length,beforeSetup)
  assert.equal(await balance(),beforeChat-18)
  await setProvider({base_url:'https://dashboard-model.test/redirect', api_key:'fixture-redirect'})
  const redirected = await respond(input)
  assert.equal(redirected.status,502)
  assert.equal(redirected.headers.get('location'),null)
  assert.deepEqual(models.slice(beforeSetup).map(m=>m.host),['dashboard-model.test'])
  for(let i=0;i<50 && await balance()!==beforeChat-18;i++) await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(await balance(),beforeChat-18)
  await setProvider({base_url:'https://dashboard-model.test/v1', api_key:'fixture-responses'})
  const response=await respond(input)
  assert.equal(response.status,200,await response.text())
  assert.ok(models.at(-1).body.max_output_tokens<10000)
  for(let i=0;i<50 && await balance()!==beforeChat-36;i++) await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(await balance(),beforeChat-36)

  // One warm chat uses the dashboard's choice for both discovery and model admission.
  const discovery = 'https://agent.test/llm/config'
  const selection = () => chat.fetch(discovery,{headers})
  assert.equal((await chat.fetch(discovery)).status,401)
  await setProvider({use_wrangler:true})
  const inherited = {provider:'custom',api_format:'anthropic-messages',auth_style:'x-api-key',model:'custom/large',small_model:''}
  await setProvider({profile:inherited})
  assert.deepEqual(await (await selection()).json(),{api_format:'anthropic-messages',model:'custom/large'})
  const call = (path,body) => chat.fetch('https://agent.test/llm/v1/'+path,post(body,headers))
  const messages = {messages:[{role:'user',content:'switch test'}],max_tokens:12}
  let switched = await call('messages',{...messages,model:'custom/large'})
  assert.equal(switched.status,200,await switched.text())
  assert.equal(models.at(-1).host,'model.test')
  assert.equal(models.at(-1).apiKey,'test-model-key')
  for (const [provider, api_format, auth_style, path] of [
    ['openai','openai-responses','bearer','responses'], ['anthropic','anthropic-messages','x-api-key','messages'],
    ['xai','openai-responses','bearer','responses'], ['deepseek','openai-completions','bearer','chat/completions'],
    ['custom','openai-completions','x-api-key','chat/completions']
  ]) {
    const model = provider+'/fixture', api_key = 'test-'+provider
    const prefix = provider==='deepseek' ? '/switch' : provider==='custom' ? '/switch/v1beta/openai' : '/switch/v1'
    await setProvider({base_url:'https://dashboard-model.test'+prefix,api_key,profile:{provider,api_format,auth_style,model,small_model:''}})
    const meta = await selection()
    assert.match(meta.headers.get('cache-control'),/no-store/)
    const expected = {api_format,model}
    if (provider === 'deepseek') expected.chat_compat = {thinkingFormat:'deepseek',requiresReasoningContentOnAssistantMessages:true}
    assert.deepEqual(await meta.json(),expected)
    const before = models.length
    const body = path === 'responses' ? {model,input:'switch test',max_output_tokens:32} : {model,...messages}
    assert.equal((await call(path,{...body,model:'large'})).status,403)
    assert.equal((await call(path==='responses'?'messages':'responses',body)).status,404)
    assert.equal(models.length,before)
    switched = await call(path,body)
    assert.equal(switched.status,200,await switched.text())
    assert.equal(models.at(-1).path,prefix+'/'+path)
    assert.equal(models.at(-1).body.model,model)
    for (const sent of models.slice(before)) {
      assert.equal(sent.auth,auth_style==='bearer'?'Bearer '+api_key:null)
      assert.equal(sent.apiKey,auth_style==='x-api-key'?api_key:null)
    }
    assert.equal(models.length-before,path==='messages'?2:1)
  }
  // With no billing binding, the original proxy never issues a pre-count or reduces max_tokens.
  const before=models.length
  assert.equal((await ask(free)).status,200)
  assert.equal(models.length,before+1)
  assert.equal(models.at(-1).body.max_tokens,50)
  assert.equal(models.at(-1).host,'model.test')
  assert.equal(models.at(-1).auth,'Bearer test-model-key')
  await setProvider({use_wrangler:true})
  assert.equal((await respond(input)).status,503)
})

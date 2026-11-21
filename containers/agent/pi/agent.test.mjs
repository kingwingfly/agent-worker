import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('main.mjs', import.meta.url))
const id = '12345678-1234-4234-8234-123456789abc'
function chatStream(res, tool) {
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_read',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"note.txt"}' },
          },
        ],
      }
    : { role: 'assistant', content: 'Pi answered.' }
  for (const chunk of [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
    { choices: [], usage: { prompt_tokens: 14, completion_tokens: 3, total_tokens: 17 } },
  ])
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'test',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test-model',
          ...chunk,
        }) +
        '\n\n',
    )
  res.end('data: [DONE]\n\n')
}
function messagesStream(res) {
  for (const event of [
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'test-model',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 14, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Pi answered.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ])
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
}
function responsesStream(res) {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', content: [] }
  const response = {
    id: 'resp_1',
    model: 'test-model',
    status: 'completed',
    output: [message],
    usage: { input_tokens: 14, output_tokens: 3, total_tokens: 17 },
  }
  const part = { type: 'output_text', text: 'Pi answered.', annotations: [] }
  for (const event of [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: message },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: part.text },
    { type: 'response.output_item.done', output_index: 0, item: { ...message, content: [part] } },
    { type: 'response.completed', response },
  ])
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
}
test('a warm agent switches dashboard protocols and resumes the same transcript', {timeout:45000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-provider-switch-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  await mkdir(join(dir,'projects'))
  await writeFile(join(dir,'managed-settings.json'),JSON.stringify({permissions:{allow:[]}}))
  let selection, unavailable = false
  const calls = []
  const server = createServer(async (req,res) => {
    if (req.url === '/llm/config') {
      assert.equal(req.headers.authorization,'Bearer session-fixture')
      res.writeHead(unavailable ? 503 : 200,{'content-type':'application/json'})
      return res.end(JSON.stringify(selection))
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({path:req.url.split('?')[0],body:JSON.parse(raw)})
    res.writeHead(200,{'content-type':'text/event-stream'})
    if (selection.api_format === 'anthropic-messages') messagesStream(res)
    else if (selection.api_format === 'openai-responses') responsesStream(res)
    else chatStream(res,false)
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => server.close())
  const child = spawn(process.execPath,[entry,'--session-id',id,'--mcp-config','{"mcpServers":{"approver":{"url":"http://127.0.0.1:1/mcp"}}}','--tools','Read'],{
    cwd:dir, env:{...process.env,AGENT_CONFIG_DIR:dir,AGENT_STATE_DIR:dir,AGENT_MODEL:'stale-model',
      AGENT_WORKER_ORIGIN:'http://127.0.0.1:'+server.address().port,AGENT_SESSION_TOKEN:'session-fixture',AGENT_MODEL_FROM_GATEWAY:'true'}
  })
  t.after(() => child.kill())
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  async function turn(text) {
    child.stdin.write(JSON.stringify({type:'user',uuid:text,message:{content:[{type:'text',text}]}})+'\n')
    for (;;) {
      const frame = await lines.next()
      assert.equal(frame.done,false,'agent exited before returning a result')
      const event = JSON.parse(frame.value)
      if (event.type === 'result') return event
    }
  }
  for (const [provider,api_format,path] of [['anthropic','anthropic-messages','messages'],
    ['openai','openai-responses','responses'],['deepseek','openai-completions','chat/completions'],['openai','openai-completions','chat/completions']]) {
    selection = {api_format,model:provider+'-test'}
    if (provider === 'deepseek') selection.chat_compat = {thinkingFormat:'deepseek',requiresReasoningContentOnAssistantMessages:true}
    if (provider === 'openai' && api_format === 'openai-completions') selection.chat_compat = {maxTokensField:'max_completion_tokens'}
    const result = await turn('turn for '+provider+' '+api_format)
    assert.equal(result.is_error,false,result.result)
    assert.equal(calls.at(-1).path,'/llm/v1/'+path)
    assert.equal(calls.at(-1).body.model,selection.model)
    assert.match(JSON.stringify(calls.at(-1).body),/turn for anthropic/)
    if (provider === 'deepseek') assert.deepEqual(calls.at(-1).body.thinking,{type:'disabled'})
    if (provider === 'openai' && api_format === 'openai-completions') assert.ok(calls.at(-1).body.max_completion_tokens > 0)
  }
  const before = calls.length
  unavailable = true
  assert.equal((await turn('lookup unavailable')).is_error,true)
  assert.equal(calls.length,before)
  unavailable = false
  assert.equal((await turn('recovered')).is_error,false)
  child.stdin.end()
})

for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages'])
  test(api + ' answers, streams and resumes a restored chat', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-agent-test-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await writeFile(
      join(dir, 'managed-settings.json'),
      JSON.stringify({ permissions: { allow: ['Read(//**)'] } }),
    )
    await writeFile(join(dir, 'note.txt'), 'A local file.')
    const old = join(dir, 'projects', 'legacy')
    await mkdir(old, { recursive: true })
    await writeFile(
      join(old, id + '.jsonl'),
      JSON.stringify({ uuid: 'old', type: 'user', message: { role: 'user', content: 'old saved chat' } }),
    )
    const requests = []
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const msg = JSON.parse(raw)
      requests.push({ url: req.url, headers: req.headers, msg })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (api === 'openai-completions')
        chatStream(res, requests.length === 1 || JSON.stringify(msg.messages).includes('limit test'))
      else if (api === 'openai-responses') responsesStream(res)
      else messagesStream(res)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    async function turn(prompt, limited = false) {
      const child = spawn(
        process.execPath,
        [
          entry,
          '--session-id',
          id,
          '--mcp-config',
          JSON.stringify({ mcpServers: { approver: { url: 'http://127.0.0.1:1/mcp' } } }),
          '--model',
          'test-model',
          '--tools',
          'Read',
          '--max-turns',
          limited ? '1' : '4',
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            AGENT_STATE_DIR: dir,
            AGENT_CONFIG_DIR: dir,
            AGENT_WORKER_ORIGIN: 'http://127.0.0.1:' + server.address().port,
            AGENT_SESSION_TOKEN: 'only-this-session',
            AGENT_MODEL_API: api,
          },
        },
      )
      let out = '',
        err = ''
      child.stdout.on('data', (b) => (out += b))
      child.stderr.on('data', (b) => (err += b))
      const end = once(child, 'exit')
      child.stdin.end(
        JSON.stringify({ type: 'user', uuid: 'u', message: { content: [{ type: 'text', text: prompt }] } }) +
          '\n',
      )
      const [status] = await end
      assert.equal(status, 0, err)
      const events = out
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      if (limited) {
        assert.equal(events.at(-1).subtype, 'error_max_turns')
        return
      }
      assert.equal(events.at(-1).result, 'Pi answered.', JSON.stringify(events))
      assert.equal(
        events.at(-1).usage.output_tokens,
        api === 'openai-completions' && prompt === 'first turn' ? 6 : 3,
      )
      assert.ok(events.some((e) => e.event?.delta?.text === 'Pi answered.'))
    }
    await turn('first turn')
    const first = requests[0]
    assert.match(JSON.stringify(first.msg.messages ?? first.msg.input), /old saved chat/)
    assert.equal(
      first.url.split('?')[0],
      {
        'openai-completions': '/llm/v1/chat/completions',
        'openai-responses': '/llm/v1/responses',
        'anthropic-messages': '/llm/v1/messages',
      }[api],
    )
    assert.ok(
      [first.headers.authorization, first.headers['x-api-key']].some((h) => h?.endsWith('only-this-session')),
    )
    if (api === 'openai-completions') assert.match(JSON.stringify(requests[1].msg.messages), /A local file/)
    await turn('second turn')
    assert.match(JSON.stringify(requests.at(-1).msg.messages ?? requests.at(-1).msg.input), /first turn/)
    assert.match(await readFile(join(dir, 'projects', 'pi', id + '.jsonl'), 'utf8'), /second turn/)
    if (api === 'openai-completions') {
      const prior = requests.length
      await turn('limit test', true)
      assert.equal(requests.length, prior + 1)
    }
    assert.equal(
      requests.some((r) => r.url.includes('count_tokens')),
      false,
    )
  })

test('Pi tools honor Telegram decisions and the deployed MCP allow-list', async (t) => {
  const { sessionTools } = await import('./tools.mjs')
  const root = await mkdtemp(join(tmpdir(), 'pi-tools-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'work')
  await mkdir(work)
  const approvals = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const { id, method, params } = JSON.parse(raw)
    if (!id && id !== 0) {
      res.writeHead(202)
      res.end()
      return
    }
    let result
    if (method === 'initialize')
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      }
    else if (method === 'tools/list')
      result = {
        tools: ['lookup', 'modify'].map((name) => ({
          name,
          inputSchema: { type: 'object', properties: {} },
        })),
      }
    else if (method === 'tools/call' && params.name === 'permission_prompt') {
      const { tool_name, input } = params.arguments
      approvals.push(tool_name)
      const decision =
        tool_name === 'AskUserQuestion'
          ? { behavior: 'allow', updatedInput: { ...input, answers: { Pick: 'A' } } }
          : { behavior: 'deny', message: 'Declined in Telegram' }
      result = { content: [{ type: 'text', text: JSON.stringify(decision) }] }
    } else result = { content: [{ type: 'text', text: 'domain result' }] }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const config = { url: 'http://127.0.0.1:' + server.address().port + '/mcp' }
  const tools = await sessionTools(
    work,
    { approver: config, domain: config },
    ['Read(//**)', 'mcp__domain__lookup'],
    new Set(['Bash', 'Write', 'AskUserQuestion']),
    { api: 'openai-completions' },
  )
  const call = (name, input) =>
    tools.find((t) => t.name === name).execute('call', input, new AbortController().signal)
  await call('write', { path: 'draft.txt', content: 'allowed' })
  assert.equal(await readFile(join(work, 'draft.txt'), 'utf8'), 'allowed')
  await assert.rejects(call('write', { path: join(root, 'private.txt'), content: 'outside' }), /Declined/)
  await assert.rejects(call('bash', { command: 'echo test' }), /Declined/)
  assert.equal((await call('mcp__domain__lookup', {})).content[0].text, 'domain result')
  await assert.rejects(call('mcp__domain__modify', {}), /Declined/)
  assert.match((await call('AskUserQuestion', { questions: [] })).content[0].text, /Pick/)
  assert.deepEqual(approvals, ['Write', 'Bash', 'mcp__domain__modify', 'AskUserQuestion'])
})

test('a warm Pi reconnects once on MCP session expiry and reports an uncertain write', async t => {
  const { sessionTools } = await import('./tools.mjs')
  let sessionId, failure, handshakes = 0, rejections = 0, writes = 0, resumes = 0
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      assert.equal(req.headers['last-event-id'], 'accepted')
      resumes++
      res.writeHead(404)
      return res.end('Session not found')
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { id, method, params } = JSON.parse(raw)
    function reply(result) {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sessionId })
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    }
    if (method === 'initialize') {
      assert.equal(req.headers['mcp-session-id'], undefined)
      sessionId = 'session-' + ++handshakes
      return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } })
    }
    if (req.headers['mcp-session-id'] !== sessionId || (method === 'tools/call' && failure === 'expired')) {
      rejections++
      res.writeHead(404)
      return res.end('Session not found')
    }
    if (method === 'notifications/initialized') {
      res.writeHead(202)
      return res.end()
    }
    if (method === 'tools/list') return reply({ tools: [{ name: 'send_message', inputSchema: { type: 'object' } }] })
    assert.equal(method, 'tools/call')
    if (failure === 'unavailable') {
      res.writeHead(503)
      return res.end()
    }
    writes++
    if (failure === 'malformed reply') return reply({ content: 'sent' })
    if (failure === 'lost reply') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.end('id: accepted\nretry: 1\ndata: \n\n')
    }
    reply({ content: [{ type: 'text', text: 'sent' }] })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const endpoint = { url: 'http://127.0.0.1:' + server.address().port + '/mcp' }
  const tools = await sessionTools(process.cwd(), { approver: endpoint, domain: endpoint }, ['mcp__domain__send_message'], new Set(), {})
  const send = () => tools.find(tool => tool.name === 'mcp__domain__send_message').execute('call', {}, new AbortController().signal)

  sessionId = null // A new shared server has forgotten the warm agent's session.
  await Promise.all([send(), send()])
  assert.equal(handshakes, 2)
  assert.equal(writes, 2)
  failure = 'unavailable'
  await assert.rejects(send(), /outcome of send_message is unknown/)
  failure = 'lost reply'
  await assert.rejects(send(), /outcome of send_message is unknown/)
  assert.equal(handshakes, 2)
  assert.equal(writes, 3)
  assert.equal(resumes, 1)
  failure = 'malformed reply'
  await assert.rejects(send(), /outcome of send_message is unknown/)
  assert.equal(handshakes, 2)
  assert.equal(writes, 4)

  failure = 'expired'
  const before = rejections
  await assert.rejects(send(), /session expired/i)
  assert.equal(rejections - before, 2)
  failure = undefined
  assert.equal((await send()).content[0].text, 'sent')
  assert.equal(handshakes, 4)
})

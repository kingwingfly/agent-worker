#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { openSession, selectModel } from './session.mjs'
import { displayName } from './tools.mjs'

const args = {}
for (let n = 2; n < process.argv.length; n += 2) args[process.argv[n].slice(2)] = process.argv[n + 1]
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const stream = (event) => send({ type: 'stream_event', event })
const maxTurns = Number(args['max-turns'] ?? 60)
let session, activeModel
let interrupted = false
process.on('SIGINT', () => {
  interrupted = true
  if (session) session.agent.abort()
  else process.exit(130)
})

async function answer(request) {
  send({ type: 'user', uuid: request.uuid, isReplay: true })
  try {
    const model = await selectModel(args)
    const modelKey = JSON.stringify(model)
    if (!session || modelKey !== activeModel) {
      session?.dispose()
      session = undefined
      session = await openSession(args, model)
      activeModel = modelKey
    }
    if (interrupted) {
      send({ type: 'result', subtype: 'interrupted', is_error: true, result: 'Interrupted by the user.' })
      interrupted = false
      return
    }
  } catch (error) {
    send({ type: 'result', subtype: 'error_during_execution', is_error: true, result: error.message })
    interrupted = false
    return
  }
  let last,
    turns = 0,
    capped = false
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  }
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'turn_start' && ++turns > maxTurns) {
      capped = true
      session.agent.abort()
    }
    if (event.type === 'message_update') {
      const part = event.assistantMessageEvent
      if (part.type === 'text_start') stream({ type: 'content_block_start', content_block: { type: 'text' } })
      if (part.type === 'text_delta')
        stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: part.delta } })
    }
    if (event.type !== 'message_end' || event.message.role !== 'assistant') return
    last = event.message
    const content = []
    for (const b of last.content) {
      if (b.type === 'text') content.push({ type: 'text', text: b.text })
      if (b.type === 'toolCall')
        content.push({ type: 'tool_use', name: displayName(b.name), input: b.arguments })
    }
    send({ type: 'assistant', message: { content } })
    const u = last.usage
    usage.input_tokens += u.input
    usage.output_tokens += u.output
    usage.cache_creation_input_tokens += u.cacheWrite
    usage.cache_read_input_tokens += u.cacheRead
  })
  try {
    await session.prompt(request.message.content.map((b) => b.text).join('\n'), {
      expandPromptTemplates: false,
    })
    let subtype = 'success'
    let result
    if (capped) {
      subtype = 'error_max_turns'
      result = 'The turn reached its model-call limit.'
    } else if (interrupted || last?.stopReason === 'aborted') {
      subtype = 'interrupted'
    } else if (!last || last.stopReason === 'error') {
      subtype = 'error_during_execution'
      result = last?.errorMessage || 'The model could not answer.'
    } else {
      result = last.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
    }
    send({ type: 'result', subtype, is_error: subtype.startsWith('error'), result, usage })
  } catch (error) {
    send({ type: 'result', subtype: 'error_during_execution', is_error: true, result: error.message, usage })
  } finally {
    unsubscribe()
    interrupted = false
  }
}

const lines = createInterface({ input: process.stdin })
const input = lines[Symbol.asyncIterator]()
try {
  const accept = async (line) => {
    const request = JSON.parse(line)
    if (request.type === 'control_request') {
      args.effort = request.request.settings.effortLevel ?? 'off'
      session?.setThinkingLevel(args.effort)
      send({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id } })
    } else if (request.type === 'user') await answer(request)
  }
  for await (const line of input) await accept(line)
} finally {
  session?.dispose()
  lines.close()
}

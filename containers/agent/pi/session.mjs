import { existsSync, readFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  createExtensionRuntime,
  loadSkills,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { sessionTools } from './tools.mjs'

const read = (path) => readFileSync(path, 'utf8')
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

function transcript(projects, id, cwd, model) {
  if (!/^[\da-f-]{36}$/i.test(id)) throw new Error('Invalid session id.')
  const dir = join(projects, 'pi')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, id + '.jsonl')
  const restoring = existsSync(file)
  const manager = SessionManager.open(file, dir, cwd)
  if (restoring) return manager
  // Previous archives contain Claude JSONL. Recover the active parent chain and
  // retain the original file for audit. Never replay old tools as pending calls.
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    const legacy = join(projects, entry.name, id + '.jsonl')
    if (!entry.isDirectory() || entry.name === 'pi' || !existsSync(legacy)) continue
    const items = []
    for (const line of read(legacy).split('\n')) {
      try {
        const row = JSON.parse(line)
        if (row.uuid && !row.isSidechain) items.push(row)
      } catch {
        /* unfinished last record */
      }
    }
    const byId = new Map(items.map((row) => [row.uuid, row]))
    const chain = []
    const seen = new Set()
    for (
      let row = items.findLast((r) => r.message);
      row && !seen.has(row.uuid);
      row = byId.get(row.parentUuid)
    ) {
      chain.push(row)
      seen.add(row.uuid)
    }
    for (const row of chain.reverse()) {
      const msg = row.message
      if (!msg || !['assistant', 'user'].includes(msg.role)) continue
      const words =
        typeof msg.content === 'string'
          ? msg.content
          : (msg.content ?? [])
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join('\n')
      if (!words) continue
      const timestamp = Date.parse(row.timestamp) || Date.now()
      manager.appendMessage(
        msg.role === 'user'
          ? { role: 'user', content: words, timestamp }
          : {
              role: 'assistant',
              content: [{ type: 'text', text: words }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              timestamp,
              stopReason: 'stop',
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zeroCost },
            },
      )
    }
    break
  }
  return manager
}

export async function selectModel(args) {
  if (process.env.AGENT_WORKER_ORIGIN && process.env.AGENT_MODEL_FROM_GATEWAY === 'true') {
    const url = new URL('/llm/config', process.env.AGENT_WORKER_ORIGIN)
    const reply = await fetch(url, {
      headers: { authorization: 'Bearer ' + process.env.AGENT_SESSION_TOKEN },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    const data = await reply.json().catch(() => null)
    if (!reply.ok || !data?.model)
      throw new Error(data?.error?.message || 'The gateway could not load the model configuration. Try again.')
    return { api: data.api_format, id: data.model, compat: data.chat_compat }
  }
  const api = process.env.AGENT_MODEL_API ?? 'anthropic-messages'
  const id = args.model ?? process.env.AGENT_MODEL ?? (api === 'anthropic-messages' ? 'claude-sonnet-4-5' : '')
  return { api, id }
}

export async function openSession(args, selection) {
  const cwd = process.cwd(),
    configDir = process.env.AGENT_CONFIG_DIR ?? '/etc/agent'
  const { api } = selection
  if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(api))
    throw new Error('Unsupported model API format.')
  const id = selection.id.split('[')[0].trim()
  const hosted = Boolean(process.env.AGENT_WORKER_ORIGIN)
  const origin = hosted ? process.env.AGENT_WORKER_ORIGIN : process.env.PI_BASE_URL
  const keyName = hosted ? 'AGENT_SESSION_TOKEN' : 'PI_API_KEY'
  if (!id || !origin || !process.env[keyName]) throw new Error('Configure a model and a gateway connection.')
  const contextWindow = args.settings ? (JSON.parse(read(args.settings)).autoCompactWindow ?? 128000) : 128000
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 4096)
    throw new Error('Configure a model context window of at least 4096 tokens.')
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const base = origin.replace(/\/$/, '').replace(/\/v1$/, '') + (hosted ? '/llm' : '')
  modelRuntime.registerProvider('deployment', {
    api,
    apiKey: '$' + keyName,
    baseUrl: api === 'anthropic-messages' ? base : base + '/v1',
    models: [
      {
        id,
        name: id,
        api,
        input: ['text'],
        reasoning: true,
        cost: zeroCost,
        contextWindow,
        maxTokens: Math.min(8192, Math.floor(contextWindow / 2)),
        ...(api === 'openai-completions'
          ? {
              compat: {
                supportsStore: false,
                supportsDeveloperRole: false,
                maxTokensField: 'max_tokens',
                supportsUsageInStreaming: true,
                ...selection.compat,
              },
            }
          : {}),
      },
    ],
  })
  const model = modelRuntime.getModel('deployment', id)
  const enabled = new Set(args.tools.split(','))
  const file = join(configDir, 'managed-settings.json')
  const allow = JSON.parse(read(file)).permissions.allow
  const customTools = await sessionTools(
    cwd,
    JSON.parse(args['mcp-config']).mcpServers,
    allow,
    enabled,
    model,
  )
  const system = [args['append-system-prompt-file'], join(configDir, 'instructions.md')]
    .filter((p) => p && existsSync(p))
    .map(read)
    .join('\n\n')
  const skills = loadSkills({
    cwd,
    agentDir: configDir,
    skillPaths: enabled.has('Skill') ? [join(configDir, 'skills')] : [],
    includeDefaults: false,
  })
  // The SDK receives only resources baked into the image. No workspace-controlled
  // extensions, credential commands, packages or project hooks are loaded.
  const loader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => skills,
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [system],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  }
  const manager = transcript(
    join(process.env.AGENT_STATE_DIR, 'projects'),
    args.resume ?? args['session-id'],
    cwd,
    model,
  )
  const { session } = await createAgentSession({
    cwd,
    agentDir: configDir,
    model,
    modelRuntime,
    sessionManager: manager,
    thinkingLevel: args.effort ?? 'off',
    customTools,
    tools: customTools.map((t) => t.name),
    resourceLoader: loader,
    settingsManager: SettingsManager.inMemory({
      compaction: {
        enabled: true,
        reserveTokens: Math.min(33000, Math.floor(contextWindow / 4)),
        keepRecentTokens: Math.min(14000, Math.floor(contextWindow / 8)),
      },
      retry: { enabled: false },
    }),
  })
  return session
}

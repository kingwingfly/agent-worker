import { execFile } from 'node:child_process'
import { realpath, lstat } from 'node:fs/promises'
import { join, resolve, dirname, relative, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import {
  createBashToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
} from '@earendil-works/pi-coding-agent'
import {
  McpClient,
  McpError,
  McpHttpError,
  McpSessionExpiredError,
  StreamableHttpTransport,
  normalizeMcpInputSchema,
  toLlmContent,
} from '@earendil-works/pi-mcp'

const run = promisify(execFile)
const text = (value) => ({ content: [{ type: 'text', text: value }] })
const schema = (properties, required) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const string = { type: 'string' }
const toolsByName = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
}
export const displayName = (name) => toolsByName[name] ?? name

// Resolve existing parents, including symlinks, before auto-approving an edit.
async function inWorkspace(cwd, file) {
  let parent = file
  for (;;) {
    try {
      await lstat(parent)
      // A dangling symlink can point outside the workspace even when its target does not exist.
      const existing = await realpath(parent).catch(() => null)
      if (!existing) return false
      const physical = join(existing, relative(parent, file))
      const rel = relative(cwd, physical)
      return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
    } catch (err) {
      if (err.code !== 'ENOENT' || dirname(parent) === parent) return false
      parent = dirname(parent)
    }
  }
}

function connection(config) {
  let pending
  function connect() {
    if (!pending) {
      const client = new McpClient({ name: 'agent-worker', version: '1', requestTimeoutMs: 30000 })
      pending = client
        .connect(new StreamableHttpTransport({ ...config, openGetStream: false }))
        .then(() => client)
        .catch((err) => {
          pending = undefined
          throw err
        })
    }
    return pending
  }
  return async (operation) => {
    for (let attempt = 0; ; attempt++) {
      const current = connect()
      try {
        return await operation(await current)
      } catch (err) {
        // The SDK raises this for a rejected POST with a previously issued session ID.
        // An interruption after a successful POST is a different error.
        if (!(err instanceof McpSessionExpiredError)) throw err
        if (pending === current) pending = undefined
        if (attempt > 0) throw err
      }
    }
  }
}

export async function sessionTools(cwd, servers, allow, enabled, model) {
  const approver = connection(servers.approver)
  async function approve(name, input, signal) {
    const answer = await approver(client =>
      client.callTool('permission_prompt', { tool_name: name, input }, { signal, timeoutMs: 3600000 }),
    )
    const decision = JSON.parse(answer.content[0].text)
    if (decision.behavior !== 'allow') throw new Error(decision.message || 'The user denied this action.')
    return decision.updatedInput ?? input
  }
  const tools = []
  for (const make of [
    createReadToolDefinition,
    createWriteToolDefinition,
    createEditToolDefinition,
    createBashToolDefinition,
  ]) {
    const tool = make(cwd)
    const name = displayName(tool.name)
    if (!enabled.has(name)) continue
    tools.push({
      ...tool,
      async execute(id, args, signal, update, ctx) {
        if (tool.name === 'write' || tool.name === 'edit') {
          const path = resolve(cwd, args.path)
          if (!(await inWorkspace(cwd, path))) await approve(name, { ...args, file_path: path }, signal)
          args = { ...args, path }
        } else if (tool.name === 'bash') {
          // Run a standalone pre-approved file helper directly. Compound shell commands
          // always go through the exact-command approval in the gateway.
          const helper =
            /^(md2pdf|mcp-file) (?:([A-Za-z0-9_.\/-]+) )?(?:'([^'\r\n]+)'|([A-Za-z0-9_.\/-]+))$/.exec(
              args.command,
            )
          if (helper && allow.includes('Bash(' + helper[1] + ' *)')) {
            const argv = [helper[2], helper[3] ?? helper[4]].filter(Boolean)
            const { stdout, stderr } = await run('/usr/local/bin/' + helper[1], argv, {
              cwd,
              signal,
              timeout: 330000,
              maxBuffer: 1048576,
            })
            return text(stdout + stderr)
          }
          await approve(name, args, signal)
          args = { ...args, timeout: Math.min(args.timeout ?? 330, 1800) }
        } else if (!allow.includes('Read(//**)')) await approve(name, args, signal)
        return tool.execute(id, args, signal, update, ctx)
      },
    })
  }
  if (enabled.has('AskUserQuestion')) {
    const option = schema({ label: string, description: string }, ['label', 'description'])
    const question = schema(
      {
        question: string,
        header: string,
        multiSelect: { type: 'boolean' },
        options: { type: 'array', items: option },
      },
      ['question', 'header', 'options'],
    )
    tools.push({
      name: 'AskUserQuestion',
      label: 'Ask the user',
      description: 'Ask the chat user a question with answer buttons.',
      parameters: schema({ questions: { type: 'array', items: question, minItems: 1 } }, ['questions']),
      async execute(id, input, signal) {
        return text(JSON.stringify((await approve('AskUserQuestion', input, signal)).answers))
      },
    })
  }
  if (enabled.has('WebFetch'))
    tools.push({
      name: 'web_fetch',
      label: 'Fetch a page',
      description: 'Read a public web page after user approval.',
      parameters: schema({ url: string }, ['url']),
      async execute(id, input, signal) {
        const url = new URL(input.url)
        if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Use an HTTP or HTTPS URL.')
        await approve('WebFetch', input, signal)
        const { stdout } = await run(
          'curl',
          [
            '--fail',
            '--silent',
            '--show-error',
            '--location',
            '--proto',
            '=http,https',
            '--proto-redir',
            '=http,https',
            '--max-time',
            '30',
            '--max-filesize',
            '1048576',
            '--',
            url.href,
          ],
          { signal, maxBuffer: 1048576 },
        )
        return text(stdout.slice(0, 50000))
      },
    })
  if (enabled.has('WebSearch') && model.api === 'anthropic-messages') {
    tools.push({
      name: 'web_search',
      label: 'Web search',
      description: 'Search the web using the model provider after user approval.',
      parameters: schema({ query: string }, ['query']),
      async execute(id, input, signal) {
        await approve('WebSearch', input, signal)
        const response = await fetch(model.baseUrl + '/v1/messages', {
          method: 'POST',
          signal,
          headers: {
            'x-api-key': process.env.AGENT_SESSION_TOKEN ?? process.env.PI_API_KEY,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: model.id,
            max_tokens: 2048,
            messages: [{ role: 'user', content: input.query }],
            tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
          }),
        })
        if (!response.ok)
          throw new Error('The model gateway could not run web search (' + response.status + ').')
        return text(JSON.stringify((await response.json()).content).slice(0, 50000))
      },
    })
  }
  if (servers.domain) {
    const domain = connection(servers.domain)
    async function call(name, input, signal, readOnly = false) {
      const full = 'mcp__domain__' + name
      if (!allow.includes('mcp__domain') && !allow.includes(full)) await approve(full, input, signal)
      const result = await domain(async client => {
        try {
          return await client.callTool(name, input, { signal, timeoutMs: 3600000 })
        } catch (err) {
          // The SDK also uses -32600 for an invalid *reply*, after a tool may have run.
          const refused = err instanceof McpHttpError && err.status >= 400 && err.status < 500 && err.status !== 408
          const invalid = err instanceof McpError && [-32601, -32602].includes(err.code)
          if (readOnly || refused || invalid) throw err
          throw new Error(`The outcome of ${name} is unknown. Check whether it took effect before requesting it again.`, { cause: err })
        }
      })
      const content = toLlmContent(result).filter((part) => part.type === 'text')
      if (result.isError)
        throw new Error(content.map((part) => part.text).join('\n') || 'Domain tool failed.')
      return { content: content.length ? content : text('The tool returned no text.').content }
    }
    try {
      for (const tool of await domain(client => client.listTools())) {
        tools.push({
          name: 'mcp__domain__' + tool.name,
          label: tool.name,
          description: tool.description ?? tool.name,
          parameters: normalizeMcpInputSchema(tool.inputSchema),
          execute: (id, input, signal) => call(tool.name, input, signal, tool.annotations?.readOnlyHint === true),
        })
      }
    } catch {
      // The shared container may be starting. Keep chat working and permit rediscovery.
      tools.push({
        name: 'domain_tools',
        label: 'Domain tools',
        description: 'List domain tools, or call one with its name and arguments.',
        parameters: schema({ name: string, arguments: { type: 'object', additionalProperties: true } }, []),
        async execute(id, input, signal) {
          return input.name
            ? call(input.name, input.arguments ?? {}, signal)
            : text(JSON.stringify(await domain(client => client.listTools())))
        },
      })
    }
  }
  return tools
}

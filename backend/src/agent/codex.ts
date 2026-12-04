// The second agent: OpenAI Codex through the user's own installed `codex` CLI (`codex exec --experimental-json`), with the
// user's own Codex login. One process per turn; `resume <thread id>` continues the conversation. Everything that depends on the
// shape of Codex events sits in the pure functions `mapCodexEvent` and `codexArgs`.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { MCP_SERVER } from './cardTools.ts'
import type { AgentEvent, AgentRunner, ImageInput, PermissionMode, TurnInput } from './runner.ts'
import { discoverCodexCommands, expandCodexCommand, threadStats } from './codexSession.ts'
import { CARD_INSTRUCTIONS } from './sdk.ts'

const SUMMARY_LIMIT = 2000
/** The environment variable through which Codex sends the card endpoint's bearer token. */
export const MCP_TOKEN_ENV = 'PROMPTSYS_MCP_TOKEN'

export const CODEX_NOT_INSTALLED =
  'Codex is not installed. Install it (https://developers.openai.com/codex/cli), run `codex` once to sign in, then restart PromptSys.'

/**
 * The native `codex.exe` behind npm's `codex.cmd` shim on Windows. A `.cmd` can only start through `cmd.exe`, whose quoting
 * would mangle the `--config` values; the shim itself only starts this binary. Undefined when it is not where npm puts it.
 */
export function nativeFromNpmShim(shim: string, exists: (path: string) => boolean = existsSync, arch: string = process.arch): string | undefined {
  const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  const pkg = arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64'
  const modules = join(dirname(shim), 'node_modules', '@openai')
  const binary = ['vendor', triple, 'bin', 'codex.exe']
  return [join(modules, 'codex', 'node_modules', '@openai', pkg, ...binary), join(modules, pkg, ...binary), join(modules, 'codex', ...binary)].find(exists)
}

/**
 * The user's own installed `codex`: `PROMPTSYS_CODEX_PATH`, then `PATH`, then the usual install folders (the Finder's `PATH`
 * is minimal). On Windows `codex.exe` comes first; an npm install (`codex.cmd`) is followed to its `codex.exe`.
 */
export function findCodexExecutable(
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync,
  home: string = homedir(),
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  const windows = platform === 'win32'
  const names = windows ? ['codex.exe', 'codex.cmd'] : ['codex']
  const dirs = [
    ...(env.PATH ?? env.Path ?? '').split(windows ? ';' : delimiter).filter((dir) => dir !== ''),
    ...(windows
      ? [env.APPDATA ? join(env.APPDATA, 'npm') : undefined, env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'codex') : undefined].filter((d): d is string => d !== undefined)
      : [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']),
  ]
  const candidates = [env.PROMPTSYS_CODEX_PATH, ...dirs.flatMap((dir) => names.map((name) => join(dir, name)))]
  for (const path of candidates) {
    if (!path || !exists(path)) continue
    if (!windows || !/\.(cmd|bat)$/i.test(path)) return path
    const native = nativeFromNpmShim(path, exists, arch)
    if (native) return native
  }
  return undefined
}

/**
 * Codex cannot ask in the middle of `codex exec`: the permission mode picks its sandbox instead. "Ask" and "Plan" read only,
 * "Accept edits" may write inside the project, "Auto" may also use the network.
 */
export function codexSandbox(mode: PermissionMode): { sandbox: 'read-only' | 'workspace-write'; network: boolean } {
  if (mode === 'acceptEdits') return { sandbox: 'workspace-write', network: false }
  if (mode === 'auto') return { sandbox: 'workspace-write', network: true }
  return { sandbox: 'read-only', network: false }
}

/** The arguments of one `codex exec` turn; the prompt goes in on stdin. */
export function codexArgs(input: { cwd: string; mode: PermissionMode; model?: string; resume?: string; imagePaths?: string[]; cardServerUrl?: string }): string[] {
  const { sandbox, network } = codexSandbox(input.mode)
  const args = ['exec', '--experimental-json', '--sandbox', sandbox, '--cd', input.cwd, '--skip-git-repo-check', '--config', 'approval_policy="never"']
  if (input.model) args.push('--model', input.model)
  if (sandbox === 'workspace-write') args.push('--config', `sandbox_workspace_write.network_access=${network}`)
  if (input.cardServerUrl) {
    args.push(
      '--config',
      `mcp_servers.${MCP_SERVER}.url=${JSON.stringify(input.cardServerUrl)}`,
      '--config',
      `mcp_servers.${MCP_SERVER}.bearer_token_env_var="${MCP_TOKEN_ENV}"`,
      // The card tools only touch PromptSys' own library: no approval needed.
      '--config',
      `mcp_servers.${MCP_SERVER}.default_tools_approval_mode="approve"`,
    )
  }
  if (input.resume) args.push('resume', input.resume)
  for (const path of input.imagePaths ?? []) args.push('--image', path)
  return args
}

/** The instructions for the card tools go in front of the first prompt of a thread (Codex keeps them in the conversation). */
export function codexPrompt(prompt: string, firstTurn: boolean): string {
  return firstTurn ? `<promptsys-instructions>\n${CARD_INSTRUCTIONS}\n</promptsys-instructions>\n\n${prompt}` : prompt
}

type CodexItem =
  | { id: string; type: 'agent_message' | 'reasoning'; text: string }
  | { id: string; type: 'command_execution'; command: string; aggregated_output: string; exit_code?: number | null; status: string }
  | { id: string; type: 'file_change'; changes: { path: string; kind: string }[]; status: string }
  | { id: string; type: 'mcp_tool_call'; server: string; tool: string; arguments: unknown; result?: { content?: { type: string; text?: string }[] } | null; error?: { message: string } | null; status: string }
  | { id: string; type: 'web_search'; query: string }
  | { id: string; type: 'todo_list'; items: { text: string; completed: boolean }[] }
  | { id: string; type: 'error'; message: string }

export type CodexEvent =
  | { type: 'thread.started'; thread_id: string }
  | { type: 'turn.started' }
  | { type: 'turn.completed'; usage: { input_tokens: number; cached_input_tokens: number; cache_write_input_tokens?: number; output_tokens: number; reasoning_output_tokens?: number } }
  | { type: 'turn.failed'; error: { message: string } }
  | { type: 'item.started' | 'item.updated' | 'item.completed'; item: CodexItem }
  | { type: 'error'; message: string }

/** What `mapCodexEvent` remembers between events of one turn. */
export type CodexMapState = { started: Set<string>; startedAt: number }

export const newCodexMapState = (now = Date.now()): CodexMapState => ({ started: new Set(), startedAt: now })

const truncate = (text: string) => (text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}…` : text)

/** `/bin/zsh -lc 'npm test'` → `npm test`: Codex wraps every command in a login shell. */
export function unwrapShell(command: string): string {
  const match = /^\S*\/(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(command.trim())
  if (!match) return command
  // Undo the shell quoting: '\'' inside single quotes, backslash escapes inside double quotes.
  return match[1] === "'" ? match[2].replaceAll("'\\''", "'") : match[2].replace(/\\(["\\$`])/g, '$1')
}

/** The tool call an item stands for, in the names the timeline knows (Bash, Edit, WebSearch, mcp__server__tool). */
function toolCall(item: CodexItem): Extract<AgentEvent, { type: 'tool_call' }> | null {
  switch (item.type) {
    case 'command_execution':
      return { type: 'tool_call', id: item.id, name: 'Bash', input: { command: unwrapShell(item.command) } }
    case 'file_change': {
      const [first] = item.changes
      return { type: 'tool_call', id: item.id, name: 'Edit', input: { ...(item.changes.length === 1 && first ? { file_path: first.path } : {}), changes: item.changes } }
    }
    case 'mcp_tool_call':
      return { type: 'tool_call', id: item.id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments }
    case 'web_search':
      return { type: 'tool_call', id: item.id, name: 'WebSearch', input: { query: item.query } }
    default:
      return null
  }
}

function toolResult(item: CodexItem): Extract<AgentEvent, { type: 'tool_result' }> | null {
  switch (item.type) {
    case 'command_execution':
      return { type: 'tool_result', id: item.id, isError: item.status === 'failed' || (item.exit_code ?? 0) !== 0, summary: truncate(item.aggregated_output) }
    case 'file_change':
      return { type: 'tool_result', id: item.id, isError: item.status === 'failed', summary: item.changes.map((c) => `${c.kind} ${c.path}`).join('\n') }
    case 'mcp_tool_call': {
      const text = item.error?.message ?? (item.result?.content ?? []).map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`)).join('\n')
      return { type: 'tool_result', id: item.id, isError: item.status === 'failed' || Boolean(item.error), summary: truncate(text) }
    }
    case 'web_search':
      return { type: 'tool_result', id: item.id, isError: false, summary: '' }
    default:
      return null
  }
}

/** Turns one Codex event into zero or more PromptSys events. Reasoning and the to-do list are not shown. */
export function mapCodexEvent(event: CodexEvent, state: CodexMapState, now = Date.now()): AgentEvent[] {
  switch (event.type) {
    case 'thread.started':
      return [{ type: 'init', sdkSessionId: event.thread_id, slashCommands: [] }]
    case 'item.started': {
      const call = toolCall(event.item)
      if (!call) return []
      state.started.add(event.item.id)
      return [call]
    }
    case 'item.completed': {
      const { item } = event
      if (item.type === 'agent_message') return item.text.trim() ? [{ type: 'text', text: item.text }] : []
      if (item.type === 'error') return [{ type: 'notice', text: item.message, source: 'codex' }]
      const result = toolResult(item)
      if (!result) return []
      const call = state.started.has(item.id) ? null : toolCall(item)
      state.started.delete(item.id)
      return call ? [call, result] : [result]
    }
    case 'turn.completed': {
      const u = event.usage
      return [
        { type: 'usage', input: Math.max(0, u.input_tokens - u.cached_input_tokens), output: u.output_tokens, cacheRead: u.cached_input_tokens, cacheCreation: u.cache_write_input_tokens ?? 0,
          ...(typeof u.reasoning_output_tokens === 'number' ? { reasoningOutput: u.reasoning_output_tokens } : {}) },
        { type: 'result', isError: false, durationMs: now - state.startedAt },
      ]
    }
    case 'turn.failed':
      return [
        { type: 'error', message: event.error.message },
        { type: 'result', isError: true, durationMs: now - state.startedAt },
      ]
    case 'error':
      return [{ type: 'error', message: event.message }]
    default:
      return []
  }
}

const EXTENSION: Record<ImageInput['mediaType'], string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }

export function createCodexRunner(): AgentRunner {
  /** Session file per thread, so it is searched only once. */
  const rollouts = new Map<string, string>()
  return {
    async available() {
      return findCodexExecutable() ? { ok: true } : { ok: false, reason: CODEX_NOT_INSTALLED }
    },
    async probe({ cwd, env }) {
      return { commands: (await discoverCodexCommands(cwd, env)).map((c) => c.name), notices: [] }
    },
    async *runTurn(input: TurnInput): AsyncGenerator<AgentEvent> {
      const codex = findCodexExecutable(input.env)
      if (!codex) throw new Error(CODEX_NOT_INSTALLED)
      const images = input.images ?? []
      // Codex takes images as files: they live in a temporary folder for the turn.
      const folder = images.length > 0 ? await mkdtemp(join(tmpdir(), 'promptsys-images-')) : undefined
      try {
        const imagePaths = await Promise.all(
          images.map(async (image, i) => {
            const path = join(folder as string, `image-${i + 1}.${EXTENSION[image.mediaType]}`)
            await writeFile(path, Buffer.from(image.data, 'base64'))
            return path
          }),
        )
        const args = codexArgs({
          cwd: input.cwd,
          model: input.model,
          mode: input.getPermissionMode(),
          ...(input.resume ? { resume: input.resume } : {}),
          imagePaths,
          ...(input.cardServer ? { cardServerUrl: input.cardServer.url } : {}),
        })
        const env: Record<string, string> = {}
        for (const [key, value] of Object.entries(input.env)) if (value !== undefined) env[key] = value
        if (input.cardServer) env[MCP_TOKEN_ENV] = input.cardServer.token
        const child = spawn(codex, args, { env, signal: input.signal, stdio: ['pipe', 'pipe', 'pipe'] })
        const failed = new Promise<never>((_, reject) => child.once('error', reject))
        failed.catch(() => undefined)
        const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)))
        let stderr = ''
        child.stderr.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString('utf8')).slice(-4000)
        })
        const commands = await discoverCodexCommands(input.cwd, input.env)
        child.stdin.end(codexPrompt(await expandCodexCommand(input.prompt, commands), !input.resume))
        const state = newCodexMapState()
        let sawResult = false
        let threadId = input.resume
        try {
          for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
            if (!line.trim()) continue
            let event: CodexEvent
            try {
              event = JSON.parse(line) as CodexEvent
            } catch {
              continue
            }
            for (const mapped of mapCodexEvent(event, state)) {
              if (mapped.type === 'result') sawResult = true
              if (mapped.type === 'init') {
                threadId = mapped.sdkSessionId
                yield { ...mapped, slashCommands: commands.map((c) => c.name) }
                continue
              }
              if (mapped.type === 'result' && threadId) {
                // Context, plan limits and model are only in Codex's session file; they come before the result, like Claude's.
                const { stats, path } = await threadStats(input.env, threadId, rollouts.get(threadId))
                if (path) rollouts.set(threadId, path)
                if (stats.model) yield { type: 'init', sdkSessionId: threadId, model: stats.model, slashCommands: commands.map((c) => c.name) }
                if (stats.context) yield stats.context
                if (stats.plan) yield stats.plan
              }
              yield mapped
            }
          }
          const code = await Promise.race([exited, failed]).catch((err: unknown) => {
            if (input.signal.aborted) return null
            throw err
          })
          if (input.signal.aborted) return
          if (code !== 0 && !sawResult) {
            const detail = stderr.replace(/^Reading prompt from stdin\.\.\.\s*/m, '').trim()
            throw new Error(`Codex exited with code ${code}${detail ? `: ${detail}` : ''}`)
          }
        } finally {
          if (child.exitCode === null && !child.killed) child.kill()
        }
      } finally {
        if (folder) await rm(folder, { recursive: true, force: true })
      }
    },
  }
}

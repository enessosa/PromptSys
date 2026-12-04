// What `codex exec` does not report in its JSON events, read from Codex's own files: the session file of a thread (context
// window, plan limits, model) and the user's skills and prompts, offered as slash commands.
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { AgentEvent, AgentModel, PlanCredits } from './runner.ts'

/** Codex keeps its files in `CODEX_HOME`, by default `~/.codex`. */
export const codexHome = (env: Record<string, string | undefined>, home = homedir()) => env.CODEX_HOME || join(home, '.codex')

function listedModels(cache: { models?: unknown } | null): AgentModel[] {
  if (!Array.isArray(cache?.models)) return []
  const models: AgentModel[] = []
  for (const entry of cache.models) {
    if (entry?.visibility !== 'list' || typeof entry.slug !== 'string' || !entry.slug) continue
    models.push({
      id: entry.slug,
      label: typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.slug,
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    })
  }
  return models
}

export async function codexModels(env: Record<string, string | undefined>): Promise<AgentModel[]> {
  try {
    const text = await readFile(join(codexHome(env), 'models_cache.json'), 'utf8')
    return listedModels(JSON.parse(text))
  } catch {
    return []
  }
}

const TAIL_BYTES = 512 * 1024

async function sortedDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse()
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}

/** The session file of a thread (`sessions/YYYY/MM/DD/rollout-…-<thread id>.jsonl`), newest days first; undefined if missing. */
export async function findRollout(sessionsDir: string, threadId: string): Promise<string | undefined> {
  const suffix = `-${threadId}.jsonl`
  for (const year of await sortedDirs(sessionsDir)) {
    for (const month of await sortedDirs(year)) {
      for (const day of await sortedDirs(month)) {
        const hit = (await readdir(day).catch(() => [] as string[])).find((name) => name.endsWith(suffix))
        if (hit) return join(day, hit)
      }
    }
  }
  return undefined
}

/** The last part of a file (session files hold the whole conversation; the figures are at the end). */
async function readTail(path: string, bytes = TAIL_BYTES): Promise<string> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - start)
    await file.read(buffer, 0, buffer.length, start)
    const text = buffer.toString('utf8')
    // A cut first line is not JSON.
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text
  } finally {
    await file.close()
  }
}

type RateWindow = { used_percent?: number; window_minutes?: number; resets_at?: number | null } | null | undefined
type TokenCount = {
  info?: { last_token_usage?: { total_tokens?: number }; model_context_window?: number } | null
  rate_limits?: { primary?: RateWindow; secondary?: RateWindow; plan_type?: string | null; credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string | number | null } | null } | null
}

const planWindow = (w: RateWindow) =>
  w && typeof w.used_percent === 'number' ? { utilization: w.used_percent, resetsAt: typeof w.resets_at === 'number' ? new Date(w.resets_at * 1000).toISOString() : null } : undefined

export type RolloutStats = { context?: AgentEvent; plan?: AgentEvent; model?: string }

/**
 * The newest figures in a session file: the context window after the last request (`token_count.info`), the plan limits
 * (`rate_limits`: primary = 5 hours, secondary = 7 days) and the model of the last turn (`turn_context.model`).
 */
export function rolloutStats(text: string): RolloutStats {
  const stats: RolloutStats = {}
  for (const line of text.split('\n')) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"')) continue
    let entry: { type?: string; payload?: Record<string, unknown> }
    try {
      entry = JSON.parse(line) as typeof entry
    } catch {
      continue
    }
    const payload = entry.payload ?? {}
    if (entry.type === 'turn_context' && typeof payload.model === 'string') stats.model = payload.model
    if (entry.type !== 'event_msg' || payload.type !== 'token_count') continue
    const { info, rate_limits: limits } = payload as TokenCount
    const used = info?.last_token_usage?.total_tokens
    const max = info?.model_context_window
    if (typeof used === 'number' && typeof max === 'number' && max > 0) {
      stats.context = { type: 'context', percentage: Math.min(100, (used / max) * 100), totalTokens: used, maxTokens: max }
    }
    const fiveHour = planWindow(limits?.primary)
    const sevenDay = planWindow(limits?.secondary)
    const raw = limits?.credits
    const credits: PlanCredits | undefined = raw && typeof raw.has_credits === 'boolean' && typeof raw.unlimited === 'boolean'
      ? { hasCredits: raw.has_credits, unlimited: raw.unlimited, balance: raw.balance == null ? null : String(raw.balance) }
      : undefined
    if (fiveHour || sevenDay || credits || limits?.plan_type) {
      stats.plan = { type: 'plan_usage', provider: 'codex', ...(credits ? { credits } : {}), ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), subscriptionType: limits?.plan_type ?? null }
    }
  }
  return stats
}

/** Reads the figures of a thread; empty when its session file cannot be found or read. */
export async function threadStats(env: Record<string, string | undefined>, threadId: string, known?: string): Promise<{ stats: RolloutStats; path?: string }> {
  try {
    const path = known ?? (await findRollout(join(codexHome(env), 'sessions'), threadId))
    return path ? { stats: rolloutStats(await readTail(path)), path } : { stats: {} }
  } catch {
    return { stats: {} }
  }
}

/** A slash command of a Codex session: a skill (folder with `SKILL.md`) or a custom prompt (`prompts/<name>.md`). */
export type CodexCommand = { name: string; kind: 'skill' | 'prompt'; path: string }

const COMMAND_NAME = /^[\w.-]+$/

/** The `name:` of a SKILL.md frontmatter, if any. */
export function frontmatterName(text: string): string | undefined {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  const name = front && /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(front)?.[1]
  return name || undefined
}

/**
 * Skills and prompts the user has for Codex, plus the user's Claude Code skills (same SKILL.md format), so commands like
 * `/save` work in both kinds of session. Earlier folders win on equal names: the project's before the user's, Codex' before Claude's.
 */
export async function discoverCodexCommands(cwd: string, env: Record<string, string | undefined>, home = homedir()): Promise<CodexCommand[]> {
  const codex = codexHome(env, home)
  const skillDirs = [
    join(cwd, '.codex', 'skills'),
    join(cwd, '.agents', 'skills'),
    join(codex, 'skills'),
    join(home, '.agents', 'skills'),
    join(cwd, '.claude', 'skills'),
    join(home, '.claude', 'skills'),
  ]
  const found = new Map<string, CodexCommand>()
  for (const dir of skillDirs) {
    const entries = await readdir(dir).catch(() => [] as string[])
    for (const entry of entries.sort()) {
      const path = join(dir, entry, 'SKILL.md')
      // Skill folders are often symlinks: stat follows them.
      if (!(await stat(path).then((s) => s.isFile()).catch(() => false))) continue
      const name = frontmatterName(await readFile(path, 'utf8').catch(() => '')) ?? entry
      if (COMMAND_NAME.test(name) && !found.has(name)) found.set(name, { name, kind: 'skill', path })
    }
  }
  const prompts = join(codex, 'prompts')
  for (const entry of (await readdir(prompts).catch(() => [] as string[])).sort()) {
    if (!entry.endsWith('.md')) continue
    const name = basename(entry, '.md')
    if (COMMAND_NAME.test(name) && !found.has(name)) found.set(name, { name, kind: 'prompt', path: join(prompts, entry) })
  }
  return [...found.values()]
}

/**
 * `codex exec` has no slash commands: PromptSys expands them. `/name args` with a known skill becomes the skill's
 * instructions plus the arguments; a prompt file gets `$ARGUMENTS` and `$1`…`$9` filled in. Other text stays as it is.
 */
export async function expandCodexCommand(prompt: string, commands: CodexCommand[], read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8')): Promise<string> {
  const match = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(prompt.trim())
  const command = match && commands.find((c) => c.name === match[1])
  if (!match || !command) return prompt
  const args = (match[2] ?? '').trim()
  const text = await read(command.path)
  if (command.kind === 'prompt') {
    const words = args.split(/\s+/).filter(Boolean)
    return text.replaceAll('$ARGUMENTS', args).replace(/\$([1-9])/g, (_, n: string) => words[Number(n) - 1] ?? '')
  }
  return [
    `The user runs the skill "${command.name}". Its instructions follow; files it mentions are relative to ${dirname(command.path)}.`,
    `<skill name="${command.name}">`,
    text.trim(),
    '</skill>',
    '',
    args ? `Arguments: ${args}` : 'No arguments.',
  ].join('\n')
}

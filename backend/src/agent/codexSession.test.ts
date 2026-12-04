import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexModels, discoverCodexCommands, expandCodexCommand, findRollout, frontmatterName, rolloutStats, threadStats } from './codexSession.ts'

const dir = () => mkdtempSync(join(tmpdir(), 'promptsys-codex-'))
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

const tokenCount = (total: number, used5h: number) =>
  JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { last_token_usage: { total_tokens: total }, model_context_window: 400_000 },
      rate_limits: { primary: { used_percent: used5h, window_minutes: 300, resets_at: 1796089471 }, secondary: { used_percent: 0, window_minutes: 10080, resets_at: null }, plan_type: 'plus' },
    },
  })

describe('codexModels', () => {
  it('reads only listed models, and tolerates missing or broken caches', async () => {
    const env = { CODEX_HOME: dir() }
    const path = join(env.CODEX_HOME, 'models_cache.json')
    expect(await codexModels(env)).toEqual([])
    write(path, 'partial json')
    expect(await codexModels(env)).toEqual([])
    write(path, JSON.stringify({ models: [null, { visibility: 'list' }, { slug: 'hidden', visibility: 'hide' },
      { slug: 'visible', visibility: 'list', display_name: 'Visible model', description: 'Fast' }] }))
    expect(await codexModels(env)).toEqual([{ id: 'visible', label: 'Visible model', description: 'Fast' }])
  })
})

describe('rolloutStats', () => {
  it('reads credits even when the account has no limit windows', () => {
    for (const credits of [
      { has_credits: false, unlimited: false, balance: '0' },
      { has_credits: true, unlimited: true, balance: null },
    ]) {
      const entry = { type: 'event_msg', payload: { type: 'token_count', rate_limits: { credits } } }
      expect(rolloutStats(JSON.stringify(entry)).plan).toMatchObject({
        provider: 'codex', credits: { hasCredits: credits.has_credits, unlimited: credits.unlimited, balance: credits.balance },
      })
    }
  })

  it('takes the newest context, plan limits and model of a session file', () => {
    const text = [
      JSON.stringify({ type: 'session_meta', payload: { id: 't' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-old' } }),
      tokenCount(10_000, 1),
      'not json "token_count"',
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      tokenCount(100_000, 3),
    ].join('\n')
    expect(rolloutStats(text)).toEqual({
      model: 'gpt-5.5',
      context: { type: 'context', percentage: 25, totalTokens: 100_000, maxTokens: 400_000 },
      plan: { type: 'plan_usage', provider: 'codex', fiveHour: { utilization: 3, resetsAt: new Date(1796089471 * 1000).toISOString() }, sevenDay: { utilization: 0, resetsAt: null }, subscriptionType: 'plus' },
    })
  })

  it('is empty without figures (e.g. an API key login has no plan limits)', () => {
    expect(rolloutStats(JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } }))).toEqual({})
  })
})

describe('findRollout and threadStats', () => {
  it('finds the session file of a thread in CODEX_HOME and reads its figures', async () => {
    const home = dir()
    write(join(home, 'sessions', '2026', '11', '29', 'rollout-2026-11-29T10-00-00-other.jsonl'), '')
    const path = join(home, 'sessions', '2026', '11', '30', 'rollout-2026-11-30T22-02-11-th-1.jsonl')
    write(path, tokenCount(40_000, 5))
    expect(await findRollout(join(home, 'sessions'), 'th-1')).toBe(path)
    expect(await findRollout(join(home, 'sessions'), 'missing')).toBeUndefined()
    const { stats, path: found } = await threadStats({ CODEX_HOME: home }, 'th-1')
    expect(found).toBe(path)
    expect(stats.context).toMatchObject({ percentage: 10 })
    expect(await threadStats({ CODEX_HOME: join(home, 'nope') }, 'th-1')).toEqual({ stats: {} })
  })
})

describe('Codex slash commands', () => {
  it('reads the skill name from the frontmatter', () => {
    expect(frontmatterName('---\nname: save\ndescription: x\n---\nbody')).toBe('save')
    expect(frontmatterName('no frontmatter')).toBeUndefined()
  })

  it('collects skills (also symlinked) and prompts; the project wins over the user, Codex over Claude', async () => {
    const home = dir()
    const cwd = dir()
    write(join(cwd, '.codex', 'skills', 'review', 'SKILL.md'), '---\nname: review\n---\nproject review')
    write(join(home, '.codex', 'skills', 'review', 'SKILL.md'), '---\nname: review\n---\nuser review')
    const real = join(dir(), 'save')
    write(join(real, 'SKILL.md'), '---\nname: save\n---\nsave it')
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
    symlinkSync(real, join(home, '.claude', 'skills', 'save'))
    write(join(home, '.claude', 'skills', 'broken', 'README.md'), 'no skill')
    write(join(home, '.codex', 'prompts', 'fix.md'), 'Fix $1 in $ARGUMENTS')
    const commands = await discoverCodexCommands(cwd, {}, home)
    expect(commands.map((c) => [c.name, c.kind])).toEqual([
      ['review', 'skill'],
      ['save', 'skill'],
      ['fix', 'prompt'],
    ])
    expect(commands[0].path).toBe(join(cwd, '.codex', 'skills', 'review', 'SKILL.md'))
  })

  it('expands a skill or a prompt and leaves other text alone', async () => {
    const commands = [
      { name: 'save', kind: 'skill' as const, path: '/s/save/SKILL.md' },
      { name: 'fix', kind: 'prompt' as const, path: '/p/fix.md' },
    ]
    const read = async (path: string) => (path.endsWith('SKILL.md') ? 'Write a note.' : 'Fix $1 then $2: $ARGUMENTS')
    const skill = await expandCodexCommand('/save Login', commands, read)
    expect(skill).toContain('<skill name="save">\nWrite a note.\n</skill>')
    expect(skill).toContain('relative to /s/save')
    expect(skill.endsWith('Arguments: Login')).toBe(true)
    expect(await expandCodexCommand('/save', commands, read)).toMatch(/No arguments\.$/)
    expect(await expandCodexCommand('/fix a.ts b.ts', commands, read)).toBe('Fix a.ts then b.ts: a.ts b.ts')
    expect(await expandCodexCommand('/unknown x', commands, read)).toBe('/unknown x')
    expect(await expandCodexCommand('please /save', commands, read)).toBe('please /save')
  })
})

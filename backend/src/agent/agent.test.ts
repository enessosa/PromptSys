import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '../db/index.ts'
import { createTestApp } from '../testing.ts'
import { createFakeRunner } from './fake.ts'
import type { AgentRunner } from './runner.ts'
import { agentRoutes } from './routes.ts'
import { cardFolder, cardRoot, resetStaleSessions } from './service.ts'

const projectDir = () => mkdtempSync(join(tmpdir(), 'promptsys-project-'))

function setup(runner?: AgentRunner, codexRunner?: AgentRunner) {
  const { app, db } = createTestApp(undefined, undefined, runner, codexRunner)
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper: the response shape is checked by the assertions
    const json: any = text ? JSON.parse(text) : undefined
    return { status: res.status, body: json }
  }
  const codeMode = () => send('PUT', '/settings', { mode: 'claude_code' })
  const session = async (path = projectDir(), title?: string) => (await send('POST', '/code/sessions', { projectPath: path, title })).body
  const waitFor = async (id: number, status: string) => {
    for (let i = 0; i < 200; i++) {
      const s = (await send('GET', `/code/sessions/${id}`)).body
      if (s.session.status === status) return s
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error(`session ${id} never reached ${status}`)
  }
  const events = async (id: number) => (await send('GET', `/code/sessions/${id}`)).body.events as { seq: number; type: string; payload: Record<string, unknown> }[]
  return { app, db, send, codeMode, session, waitFor, events }
}

describe('migration 0005', () => {
  it('upgrades an existing database and keeps its cards', () => {
    const db = openDatabase(':memory:')
    // Apply everything, then pretend the new migration is still missing on a db that has cards already.
    migrate(db)
    db.exec("INSERT INTO cards (title, body, kind) VALUES ('old', '', 'note')")
    db.exec('DROP INDEX idx_cards_code_session; ALTER TABLE cards DROP COLUMN code_session_id; ALTER TABLE cards DROP COLUMN origin; ALTER TABLE cards DROP COLUMN review_status')
    db.exec('DROP TABLE code_images; DROP TABLE code_events; DROP TABLE code_sessions; DELETE FROM schema_migrations WHERE version >= 5')
    expect(migrate(db)).toEqual(['0005_code_mode.sql', '0006_code_permission_mode.sql', '0007_code_images.sql', '0008_code_provider.sql', '0009_code_model.sql', '0010_code_cards_sent.sql'])
    expect(db.prepare('SELECT title, origin, review_status, code_session_id FROM cards').all()).toEqual([
      { title: 'old', origin: null, review_status: null, code_session_id: null },
    ])
    db.exec("INSERT INTO code_sessions (title, project_path) VALUES ('s', '/x')")
    expect(db.prepare('SELECT model FROM code_sessions').get()).toEqual({ model: null })
    expect(() => db.exec("UPDATE cards SET review_status = 'bogus'")).toThrow()
  })
})

it('migrates existing provider sessions to their agent default', () => {
  const db = openDatabase(':memory:')
  migrate(db)
  db.exec('ALTER TABLE code_sessions DROP COLUMN model; DELETE FROM schema_migrations WHERE version = 9')
  db.exec("INSERT INTO code_sessions (title, project_path, provider) VALUES ('Old session', '/p', 'codex')")
  expect(migrate(db)).toEqual(['0009_code_model.sql'])
  expect(db.prepare('SELECT provider, model FROM code_sessions').get()).toEqual({ provider: 'codex', model: null })
  db.close()
})

describe('settings and gating', () => {
  it('has mode api and codeAuth local_login by default and validates them', async () => {
    const { send } = setup()
    expect((await send('GET', '/settings')).body).toMatchObject({ mode: 'api', codeAuth: 'local_login' })
    expect((await send('PUT', '/settings', { mode: 'other' })).status).toBe(400)
    expect((await send('PUT', '/settings', { mode: 'claude_code', codeAuth: 'api_key' })).body).toMatchObject({ mode: 'claude_code', codeAuth: 'api_key' })
  })

  it('answers /code/status in both modes, the other code routes only in claude_code mode', async () => {
    const { send, codeMode } = setup()
    expect((await send('GET', '/code/status')).body).toEqual({ available: true, providers: { claude: { ok: true }, codex: { ok: true } }, mode: 'api', codeAuth: 'local_login' })
    for (const [method, path] of [['GET', '/code/sessions'], ['POST', '/code/sessions'], ['GET', '/code/sessions/1'], ['PATCH', '/code/cards/1']]) {
      const res = await send(method, path, method === 'GET' ? undefined : {})
      expect(res.status, path).toBe(409)
      expect(res.body.error.code).toBe('feature_requires_claude_code_mode')
    }
    await codeMode()
    expect((await send('GET', '/code/sessions')).status).toBe(200)
    expect((await send('GET', '/code/status')).body.mode).toBe('claude_code')
  })

  it('locks ablation and auto replay in claude_code mode, but not the step-by-step replay', async () => {
    const { send, codeMode } = setup()
    const card = (await send('POST', '/cards', { title: 'x' })).body
    await codeMode()
    for (const [method, path, body] of [
      ['POST', '/messages/1/ablations', { cardIds: [card.id] }],
      ['POST', '/replays', { fromMessageId: 1, mode: 'auto' }],
      ['POST', '/replays/1/auto', {}],
    ] as const) {
      const res = await send(method, path, body)
      expect(res.status, path).toBe(409)
      expect(res.body.error.code).toBe('feature_requires_api_mode')
    }
    // Step replay and dry-run ablation are not locked: they fail later for other reasons (no such message).
    expect((await send('POST', '/replays', { fromMessageId: 1, mode: 'step' })).body.error.code).toBe('message_not_found')
    expect((await send('POST', '/messages/1/ablations', { cardIds: [card.id], dryRun: true })).body.error.code).not.toBe('feature_requires_api_mode')
  })

  it('does not lock anything in api mode', async () => {
    const { send } = setup()
    expect((await send('POST', '/replays', { fromMessageId: 1, mode: 'auto' })).body.error.code).toBe('message_not_found')
  })
})

describe('sessions', () => {
  it('creates, lists, renames and deletes sessions; the title defaults to the folder name', async () => {
    const { send, codeMode } = setup()
    await codeMode()
    const dir = projectDir()
    const created = await send('POST', '/code/sessions', { projectPath: dir })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ id: 1, projectPath: dir, status: 'idle', title: dir.split('/').pop() })
    expect((await send('GET', '/code/sessions')).body).toHaveLength(1)
    expect((await send('PATCH', '/code/sessions/1', { title: 'Renamed' })).body.title).toBe('Renamed')
    expect((await send('GET', '/code/sessions/1')).body).toMatchObject({ slashCommands: ['save', 'plantuml'], events: [] })
    expect((await send('DELETE', '/code/sessions/1')).status).toBe(204)
    expect((await send('GET', '/code/sessions/1')).body.error.code).toBe('session_not_found')
  })

  it('rejects relative and missing project paths with 422 invalid_project_path', async () => {
    const { send, codeMode } = setup()
    await codeMode()
    for (const projectPath of ['relative/dir', '/definitely/not/here', '/etc/hosts']) {
      const res = await send('POST', '/code/sessions', { projectPath })
      expect(res.status, projectPath).toBe(422)
      expect(res.body.error.code).toBe('invalid_project_path')
    }
  })
})

describe('turns with the fake agent', () => {
  it('persists the events of a message with increasing seq and records a linked-able card', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    const res = await send('POST', `/code/sessions/${s.id}/messages`, { text: 'explain the build' })
    expect(res.status).toBe(202)
    expect(res.body).toEqual({ accepted: true, queued: false })
    const done = await waitFor(s.id, 'idle')
    expect(done.slashCommands).toEqual(['save', 'plantuml'])
    const list = await events(s.id)
    expect(list.map((e) => e.seq)).toEqual(list.map((_, i) => i + 1))
    expect(list.map((e) => e.type)).toEqual(['user', 'status', 'init', 'text', 'card', 'result', 'context', 'usage', 'plan_usage', 'status'])
    expect(list[3].payload.text).toBe('Working on: explain the build')
    const cards = (await send('GET', `/code/sessions/${s.id}/cards`)).body
    expect(cards).toEqual([expect.objectContaining({ title: 'Understanding: explain the build', reviewStatus: 'proposed', version: 1 })])
    const card = (await send('GET', `/cards/${cards[0].id}`)).body
    expect(card).toMatchObject({ origin: 'agent', reviewStatus: 'proposed', kind: 'note', folderPath: cardRoot(s.projectPath) })
  })

  it('reports the plan limits once for all sessions, newest first', async () => {
    const { send, codeMode, session, waitFor } = setup()
    await codeMode()
    expect((await send('GET', '/code/plan-usage')).body).toBeNull()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'hello' })
    await waitFor(s.id, 'idle')
    const usage = (await send('GET', '/code/plan-usage')).body
    expect(usage).toMatchObject({ fiveHour: { utilization: expect.any(Number) }, observedAt: expect.any(String) })
  })

  it('persists subagent events with their parentToolUseId', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'use an agent' })
    await waitFor(s.id, 'idle')
    const list = await events(s.id)
    const inner = list.filter((e) => e.payload.parentToolUseId === 'fake-agent-1')
    expect(inner.map((e) => e.type)).toEqual(['text', 'tool_call', 'tool_result'])
    expect(list.find((e) => e.type === 'tool_call' && e.payload.name === 'Agent')?.payload.parentToolUseId).toBeUndefined()
  })

  it('keeps agent cards out of the library until the user accepts them, and lists only open ones for review', async () => {
    const { send, codeMode, session, waitFor } = setup()
    await codeMode()
    const user = (await send('POST', '/cards', { title: 'mine' })).body
    expect(user).toMatchObject({ origin: null, reviewStatus: null })
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'hello' })
    await waitFor(s.id, 'idle')
    // Proposed: only in the review list of the session.
    expect((await send('GET', '/cards')).body.map((c: { origin: string | null }) => c.origin)).toEqual([null])
    expect((await send('GET', '/graph')).body.nodes).toHaveLength(1)
    const [proposed] = (await send('GET', `/code/sessions/${s.id}/cards`)).body
    expect(proposed).toMatchObject({ reviewStatus: 'proposed' })
    // Confirmed: joins the library and the graph, leaves the review list.
    await send('PATCH', `/code/cards/${proposed.id}`, { reviewStatus: 'confirmed' })
    expect((await send('GET', '/cards')).body.map((c: { origin: string | null }) => c.origin)).toEqual([null, 'agent'])
    expect((await send('GET', '/graph')).body.nodes.map((n: { reviewStatus: string | null }) => n.reviewStatus)).toEqual([null, 'confirmed'])
    expect((await send('GET', `/code/sessions/${s.id}/cards`)).body).toEqual([])
  })

  it('replays a tool call after an allowed approval and writes nothing for a denied one', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'please edit it' })
    const waiting = await waitFor(s.id, 'waiting_approval')
    const request = waiting.events.find((e: { type: string }) => e.type === 'approval_request')
    expect(request.payload).toMatchObject({ toolName: 'Edit', input: { file_path: 'README.md' } })
    expect((await send('POST', `/code/sessions/${s.id}/approvals/${request.payload.approvalId}`, { allow: true })).status).toBe(204)
    await waitFor(s.id, 'idle')
    expect((await events(s.id)).map((e) => e.type)).toContain('tool_result')
    expect((await send('POST', `/code/sessions/${s.id}/approvals/${request.payload.approvalId}`, { allow: true })).body.error.code).toBe('approval_not_found')

    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'edit again' })
    const second = await waitFor(s.id, 'waiting_approval')
    const again = second.events.filter((e: { type: string }) => e.type === 'approval_request').at(-1)
    await send('POST', `/code/sessions/${s.id}/approvals/${again.payload.approvalId}`, { allow: false, message: 'no' })
    await waitFor(s.id, 'idle')
    const all = await events(s.id)
    expect(all.filter((e) => e.type === 'tool_call')).toHaveLength(1)
    expect(all.some((e) => e.type === 'text' && e.payload.text === 'Edit was denied')).toBe(true)
    expect(all.filter((e) => e.type === 'approval_resolved').map((e) => e.payload.allow)).toEqual([true, false])
  })

  it('stops a turn that waits for approval and denies the open approval', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'edit' })
    await waitFor(s.id, 'waiting_approval')
    expect((await send('POST', `/code/sessions/${s.id}/stop`)).status).toBe(204)
    const done = await waitFor(s.id, 'stopped')
    const resolved = done.events.find((e: { type: string }) => e.type === 'approval_resolved')
    expect(resolved.payload.allow).toBe(false)
    expect((await events(s.id)).some((e) => e.type === 'tool_call')).toBe(false)
    // A stopped session accepts the next message.
    expect((await send('POST', `/code/sessions/${s.id}/messages`, { text: 'again' })).status).toBe(202)
  })

  it('queues messages sent while a turn runs and runs them in order; sessions run in parallel', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const a = await session()
    const b = await session()
    await send('POST', `/code/sessions/${a.id}/messages`, { text: 'edit a' })
    await waitFor(a.id, 'waiting_approval')
    const first = await send('POST', `/code/sessions/${a.id}/messages`, { text: 'second' })
    expect(first).toMatchObject({ status: 202, body: { queued: true } })
    await send('POST', `/code/sessions/${a.id}/messages`, { text: 'third' })
    await send('POST', `/code/sessions/${a.id}/messages`, { text: 'dropped' })
    const queue = (await events(a.id)).filter((e) => e.type === 'queue').at(-1)!.payload.items as { id: string; text: string }[]
    expect(queue.map((m) => m.text)).toEqual(['second', 'third', 'dropped'])
    expect((await send('DELETE', `/code/sessions/${a.id}/queue/${queue[2].id}`)).status).toBe(204)
    expect((await send('DELETE', `/code/sessions/${a.id}/queue/${queue[2].id}`)).body.error.code).toBe('queued_message_not_found')
    // Session b is not blocked by a.
    await send('POST', `/code/sessions/${b.id}/messages`, { text: 'edit b' })
    await waitFor(b.id, 'waiting_approval')
    const approvalOf = async (id: number) => (await send('GET', `/code/sessions/${id}`)).body.events.find((e: { type: string }) => e.type === 'approval_request').payload.approvalId
    await send('POST', `/code/sessions/${a.id}/approvals/${await approvalOf(a.id)}`, { allow: true })
    await send('POST', `/code/sessions/${b.id}/approvals/${await approvalOf(b.id)}`, { allow: true })
    await waitFor(b.id, 'idle')
    for (let i = 0; i < 200 && (await events(a.id)).filter((e) => e.type === 'user').length < 3; i++) await new Promise((r) => setTimeout(r, 5))
    await waitFor(a.id, 'idle')
    const all = await events(a.id)
    expect(all.filter((e) => e.type === 'user').map((e) => e.payload.text)).toEqual(['edit a', 'second', 'third'])
    expect(all.filter((e) => e.type === 'queue').at(-1)!.payload.items).toEqual([])
  })

  it('stores pasted images, passes them to the agent and serves them; also while queued', async () => {
    const { app, send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    const png = Buffer.from('fake png bytes').toString('base64')
    expect((await send('POST', `/code/sessions/${s.id}/messages`, { text: '', images: [{ mediaType: 'image/png', data: png }] })).status).toBe(202)
    await waitFor(s.id, 'idle')
    let all = await events(s.id)
    const user = all.find((e) => e.type === 'user')!
    expect(user.payload).toMatchObject({ text: '', images: [expect.any(Number)] })
    expect(all.some((e) => e.type === 'text' && e.payload.text === 'Working on:  (1 image)')).toBe(true)
    const res = await app.request(`/api/code/sessions/${s.id}/images/${(user.payload.images as number[])[0]}`)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('fake png bytes')
    expect((await send('GET', `/code/sessions/${s.id}/images/999`)).body.error.code).toBe('image_not_found')

    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'edit' })
    await waitFor(s.id, 'waiting_approval')
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'look', images: [{ mediaType: 'image/jpeg', data: png }, { mediaType: 'image/png', data: png }] })
    const request = (await events(s.id)).filter((e) => e.type === 'approval_request').at(-1)!
    await send('POST', `/code/sessions/${s.id}/approvals/${request.payload.approvalId}`, { allow: true })
    for (let i = 0; i < 200 && !(await events(s.id)).some((e) => e.payload.text === 'Working on: look (2 images)'); i++) await new Promise((r) => setTimeout(r, 5))
    all = await events(s.id)
    expect(all.filter((e) => e.type === 'user').at(-1)!.payload.images).toHaveLength(2)
  })

  it('rejects an empty message, unknown image types and non-base64 data', async () => {
    const { send, codeMode, session } = setup()
    await codeMode()
    const s = await session()
    for (const body of [{ text: '' }, { text: 'x', images: [{ mediaType: 'image/bmp', data: 'AAAA' }] }, { text: 'x', images: [{ mediaType: 'image/png', data: 'not base64!' }] }]) {
      expect((await send('POST', `/code/sessions/${s.id}/messages`, body)).status).toBe(400)
    }
  })

  it('resets a session: history, images and the conversation go, title, folder, mode and cards stay', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session(undefined, 'Keep me')
    await send('PATCH', `/code/sessions/${s.id}`, { permissionMode: 'acceptEdits' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'hello', images: [{ mediaType: 'image/png', data: 'AAAA' }] })
    await waitFor(s.id, 'idle')
    const image = (await events(s.id)).find((e) => e.type === 'user')!.payload.images as number[]
    const cardsBefore = (await send('GET', `/code/sessions/${s.id}/cards`)).body.length
    const reset = await send('POST', `/code/sessions/${s.id}/reset`)
    expect(reset.body).toMatchObject({ id: s.id, title: 'Keep me', projectPath: s.projectPath, permissionMode: 'acceptEdits', status: 'idle' })
    expect(await events(s.id)).toEqual([])
    expect((await send('GET', `/code/sessions/${s.id}/images/${image[0]}`)).status).toBe(404)
    expect((await send('GET', `/code/sessions/${s.id}/cards`)).body.length).toBe(cardsBefore)
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'again' })
    await waitFor(s.id, 'idle')
    const after = await events(s.id)
    expect(after[0]).toMatchObject({ seq: 1, type: 'user' })
    // A new conversation: the fake runner starts a new SDK session instead of resuming.
    expect(after.find((e) => e.type === 'init')!.payload.sdkSessionId).not.toBe('fake-1')
  })

  it('empties the queue when the turn is stopped', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'edit' })
    await waitFor(s.id, 'waiting_approval')
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'later' })
    await send('POST', `/code/sessions/${s.id}/stop`)
    await waitFor(s.id, 'stopped')
    await new Promise((r) => setTimeout(r, 20))
    const all = await events(s.id)
    expect(all.filter((e) => e.type === 'user').map((e) => e.payload.text)).toEqual(['edit'])
    expect(all.filter((e) => e.type === 'queue').at(-1)!.payload.items).toEqual([])
  })

  it('passes the answers of a question form to the agent', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'ask a question' })
    const waiting = await waitFor(s.id, 'waiting_approval')
    const request = waiting.events.find((e: { type: string }) => e.type === 'approval_request')
    expect(request.payload.toolName).toBe('AskUserQuestion')
    const answers = { 'Which database should we use?': 'Postgres' }
    await send('POST', `/code/sessions/${s.id}/approvals/${request.payload.approvalId}`, { allow: true, answers })
    await waitFor(s.id, 'idle')
    const all = await events(s.id)
    expect(all.find((e) => e.type === 'approval_resolved')!.payload).toMatchObject({ allow: true, answers })
    expect(all.some((e) => e.type === 'text' && e.payload.text === 'You chose: Postgres')).toBe(true)
  })

  it('approving a plan switches the permission mode; sending it back passes the note', async () => {
    const { send, codeMode, session, waitFor, events } = setup()
    await codeMode()
    const s = await session()
    await send('PATCH', `/code/sessions/${s.id}`, { permissionMode: 'plan' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'make a plan' })
    let waiting = await waitFor(s.id, 'waiting_approval')
    let request = waiting.events.filter((e: { type: string }) => e.type === 'approval_request').at(-1)
    await send('POST', `/code/sessions/${s.id}/approvals/${request.payload.approvalId}`, { allow: false, message: 'also add docs' })
    await waitFor(s.id, 'idle')
    expect((await events(s.id)).some((e) => e.type === 'text' && e.payload.text === 'Keep planning: also add docs')).toBe(true)

    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'new plan' })
    waiting = await waitFor(s.id, 'waiting_approval')
    request = waiting.events.filter((e: { type: string }) => e.type === 'approval_request').at(-1)
    await send('POST', `/code/sessions/${s.id}/approvals/${request.payload.approvalId}`, { allow: true, mode: 'acceptEdits' })
    const done = await waitFor(s.id, 'idle')
    expect(done.session.permissionMode).toBe('acceptEdits')
    expect((await events(s.id)).some((e) => e.type === 'text' && e.payload.text === 'Plan approved, mode acceptEdits')).toBe(true)
  })

  it('streams events over SSE', async () => {
    const { app, send, codeMode, session } = setup()
    await codeMode()
    const s = await session()
    const res = await app.request(`/api/code/sessions/${s.id}/stream`)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'stream me' })
    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('event: result')) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value)
    }
    await reader.cancel()
    expect(seen).toContain('event: user')
    expect(seen).toMatch(/event: text\ndata: \{"seq":\d+,"text":"Working on: stream me"\}/)
    expect(seen).toMatch(/event: card\ndata: \{"seq":\d+,"cardId":1,"action":"created"\}/)
  })

  it('stops a running turn when the session is deleted', async () => {
    const { send, codeMode, session, waitFor, db } = setup()
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'edit' })
    await waitFor(s.id, 'waiting_approval')
    expect((await send('DELETE', `/code/sessions/${s.id}`)).status).toBe(204)
    expect(db.prepare('SELECT COUNT(*) AS n FROM code_events').get()).toEqual({ n: 0 })
    // The card it recorded stays, without a session.
    expect(db.prepare('SELECT code_session_id FROM cards').get()).toEqual({ code_session_id: null })
  })

  it('reports a failing runner as an error event and status', async () => {
    const failing: AgentRunner = {
      available: async () => ({ ok: false, reason: 'no cli' }),
      // eslint-disable-next-line require-yield -- the generator only throws
      async *runTurn() {
        throw new Error('spawn failed')
      },
    }
    const { send, codeMode, session, waitFor, events } = setup(failing, { ...failing, available: async () => ({ ok: false, reason: 'no codex' }) })
    expect((await send('GET', '/code/status')).body).toMatchObject({
      available: false,
      reason: 'no cli no codex',
      providers: { claude: { ok: false, reason: 'no cli' }, codex: { ok: false, reason: 'no codex' } },
    })
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'hi' })
    await waitFor(s.id, 'error')
    expect((await events(s.id)).find((e) => e.type === 'error')?.payload.message).toBe('spawn failed')
  })
})

describe('card review and binding', () => {
  async function withCard(setupResult = setup()) {
    await setupResult.codeMode()
    const dir = projectDir()
    const s = await setupResult.session(dir)
    await setupResult.send('POST', `/code/sessions/${s.id}/messages`, { text: 'first task' })
    await setupResult.waitFor(s.id, 'idle')
    const [card] = (await setupResult.send('GET', `/code/sessions/${s.id}/cards`)).body
    return { ...setupResult, s, dir, card }
  }

  it('confirms, corrects (new version) and rejects a card; user cards are not reviewable', async () => {
    const { send, card } = await withCard()
    expect((await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'confirmed' })).body).toMatchObject({ reviewStatus: 'confirmed', version: 1 })
    const corrected = (await send('PATCH', `/code/cards/${card.id}`, { title: 'Better title', body: 'Better body' })).body
    expect(corrected).toMatchObject({ reviewStatus: 'corrected', version: 2, title: 'Better title', body: 'Better body' })
    expect((await send('GET', `/cards/${card.id}/versions`)).body).toHaveLength(2)
    expect((await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'rejected' })).body.reviewStatus).toBe('rejected')
    const user = (await send('POST', '/cards', { title: 'mine' })).body
    expect((await send('PATCH', `/code/cards/${user.id}`, { reviewStatus: 'confirmed' })).body.error.code).toBe('card_not_found')
    expect((await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'proposed' })).status).toBe(400)
    expect((await send('PATCH', `/code/cards/${card.id}`, {})).status).toBe(400)
  })

  it('never records a rejected term again and reuses an existing card instead of a duplicate', async () => {
    const prompts: string[] = []
    const base = createFakeRunner()
    const spy: AgentRunner = { available: base.available, runTurn: (input) => (prompts.push(input.prompt), base.runTurn(input)) }
    const { send, s, card, waitFor } = await withCard(setup(spy))
    // Same task again: the fake records the same title, which is reused.
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'first task' })
    await waitFor(s.id, 'idle')
    expect((await send('GET', `/code/sessions/${s.id}/cards`)).body).toHaveLength(1)

    await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'rejected' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'first task' })
    await waitFor(s.id, 'idle')
    expect(prompts[2]).toBe(`<promptsys-cards>\nRejected by the user, do not record again: ${card.title}\n</promptsys-cards>\n\nfirst task`)
    // Nothing new to review; the rejected card stays out of the list but is kept (it blocks the term).
    expect((await send('GET', `/code/sessions/${s.id}/cards`)).body).toEqual([])
    expect((await send('GET', `/cards/${card.id}`)).body).toMatchObject({ reviewStatus: 'rejected' })
  })

  it('sends the whole card list again after a compaction', async () => {
    const prompts: string[] = []
    let compact = false
    const base = createFakeRunner()
    const spy: AgentRunner = {
      available: base.available,
      async *runTurn(input) {
        prompts.push(input.prompt)
        for await (const event of base.runTurn(input)) {
          yield event
          if (event.type === 'init' && compact) yield { type: 'compacted' }
        }
      },
    }
    const { send, s, card, waitFor, events } = await withCard(setup(spy))
    await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'confirmed' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'a' })
    await waitFor(s.id, 'idle')
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'b' })
    await waitFor(s.id, 'idle')
    expect(prompts[2]).toBe('b')
    compact = true
    await send('POST', `/code/sessions/${s.id}/messages`, { text: '/compact' })
    await waitFor(s.id, 'idle')
    compact = false
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'c' })
    await waitFor(s.id, 'idle')
    expect(prompts[4]).toBe(`<promptsys-cards>\n[c${card.id}] ${card.title}: ${card.body}\n</promptsys-cards>\n\nc`)
    // The compaction itself is not stored as an event.
    expect((await events(s.id)).some((e) => e.type === 'compacted')).toBe(false)
  })

  it('prepends only confirmed and corrected cards of the same project to the prompt', async () => {
    const prompts: string[] = []
    const base = createFakeRunner()
    const spy: AgentRunner = { available: base.available, runTurn: (input) => (prompts.push(input.prompt), base.runTurn(input)) }
    const ctx = await withCard(setup(spy))
    const { send, s, dir, card, waitFor } = ctx
    // Proposed: nothing injected yet.
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'second task' })
    await waitFor(s.id, 'idle')
    expect(prompts[1]).toBe('second task')

    const CHANGES = 'Changes to the binding cards since the last list (the others still apply):'
    await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'confirmed' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'third task' })
    await waitFor(s.id, 'idle')
    expect(prompts[2]).toBe(`<promptsys-cards>\n${CHANGES}\n[c${card.id}] ${card.title}: ${card.body}\n</promptsys-cards>\n\nthird task`)

    // The conversation holds the card now: the next prompt does not repeat it.
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'again' })
    await waitFor(s.id, 'idle')
    expect(prompts[3]).toBe('again')

    // Slash commands stay first: no injection.
    await send('POST', `/code/sessions/${s.id}/messages`, { text: '/save now' })
    await waitFor(s.id, 'idle')
    expect(prompts[4]).toBe('/save now')

    // The event log keeps what the user typed, not the card block.
    const events = (await send('GET', `/code/sessions/${s.id}`)).body.events.filter((e: { type: string }) => e.type === 'user')
    expect(events.map((e: { payload: { text: string } }) => e.payload.text)).toEqual(['first task', 'second task', 'third task', 'again', '/save now'])

    // A corrected card is sent again with its new text; a rejected one leaves the list and only its title stays, so the agent
    // does not record it again.
    await send('PATCH', `/code/cards/${card.id}`, { body: 'Corrected body' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'fourth' })
    await waitFor(s.id, 'idle')
    expect(prompts[5]).toBe(`<promptsys-cards>\n${CHANGES}\n[c${card.id}] ${card.title}: Corrected body\n</promptsys-cards>\n\nfourth`)
    await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'rejected' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'fifth' })
    await waitFor(s.id, 'idle')
    expect(prompts[6]).toBe(`<promptsys-cards>\n${CHANGES}\nNo longer binding: c${card.id}\nRejected by the user, do not record again: ${card.title}\n</promptsys-cards>\n\nfifth`)

    // After "Clear chat" the new conversation gets the whole list once, without the "changes" header.
    await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'confirmed' })
    await send('POST', `/code/sessions/${s.id}/reset`)
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'fresh' })
    await waitFor(s.id, 'idle')
    expect(prompts[7]).toBe(`<promptsys-cards>\n[c${card.id}] ${card.title}: Corrected body\n</promptsys-cards>\n\nfresh`)
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'fresh again' })
    await waitFor(s.id, 'idle')
    expect(prompts[8]).toBe('fresh again')

    // Another project path gets nothing.
    await send('PATCH', `/code/cards/${card.id}`, { reviewStatus: 'confirmed' })
    const other = await ctx.session(projectDir())
    await send('POST', `/code/sessions/${other.id}/messages`, { text: 'other project' })
    await waitFor(other.id, 'idle')
    expect(prompts[9]).toBe('other project')
    expect(dir).not.toBe('')
  })
})

describe('card tools', () => {
  it('links a new card to existing cards, skips unknown targets and emits linked events', async () => {
    const runner: AgentRunner = {
      available: async () => ({ ok: true }),
      async *runTurn({ cardTools }) {
        const first = await cardTools.recordCard({ title: 'A', body: 'a' })
        const second = await cardTools.recordCard({ title: 'B', body: 'b', linkTo: [{ cardId: first, kind: 'derived_from', label: 'because' }, { cardId: 999 }] })
        await cardTools.linkCards({ sourceId: first, targetId: second, kind: 'contradicts' })
        yield { type: 'result', isError: false }
      },
    }
    const { send, codeMode, session, waitFor, events } = setup(runner)
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'go' })
    await waitFor(s.id, 'idle')
    const card = (await send('GET', '/cards/2')).body
    expect(card.links).toEqual([expect.objectContaining({ sourceId: 2, targetId: 1, kind: 'derived_from', label: 'because' })])
    expect((await events(s.id)).filter((e) => e.type === 'card').map((e) => [e.payload.cardId, e.payload.action])).toEqual([
      [1, 'created'],
      [2, 'created'],
      [1, 'linked'],
      [2, 'linked'],
    ])
  })
})

describe('resetStaleSessions', () => {
  it('sets running and waiting sessions to stopped at startup', () => {
    const db = openDatabase(':memory:')
    migrate(db)
    for (const status of ['idle', 'running', 'waiting_approval', 'error']) {
      db.prepare('INSERT INTO code_sessions (title, project_path, status) VALUES (?, ?, ?)').run(status, '/x', status)
    }
    expect(resetStaleSessions(db)).toBe(2)
    expect(db.prepare('SELECT status FROM code_sessions ORDER BY id').all().map((r) => r.status)).toEqual(['idle', 'stopped', 'stopped', 'error'])
  })

  it('empties queues left over from the last run', () => {
    const db = openDatabase(':memory:')
    migrate(db)
    db.prepare("INSERT INTO code_sessions (title, project_path) VALUES ('a', '/x')").run()
    db.prepare("INSERT INTO code_events (session_id, seq, type, payload, created_at) VALUES (1, 1, 'queue', ?, 'now')").run(JSON.stringify({ items: [{ id: 'q', text: 'later' }] }))
    resetStaleSessions(db)
    resetStaleSessions(db)
    const queues = db.prepare("SELECT seq, payload FROM code_events WHERE type = 'queue' ORDER BY seq").all()
    expect(queues.map((q) => [q.seq, JSON.parse(q.payload as string).items.length])).toEqual([[1, 1], [2, 0]])
  })
})

describe('migration 0006', () => {
  it('adds permission_mode with default "default" to existing sessions and validates it', () => {
    const db = openDatabase(':memory:')
    migrate(db)
    db.exec('ALTER TABLE code_sessions DROP COLUMN permission_mode; DELETE FROM schema_migrations WHERE version = 6')
    db.exec("INSERT INTO code_sessions (title, project_path) VALUES ('s', '/x')")
    expect(migrate(db)).toEqual(['0006_code_permission_mode.sql'])
    expect(db.prepare('SELECT permission_mode FROM code_sessions').get()).toEqual({ permission_mode: 'default' })
    expect(() => db.exec("UPDATE code_sessions SET permission_mode = 'bypassPermissions'")).toThrow()
  })
})

describe('permission mode', () => {
  it('defaults to default, persists via PATCH, emits a mode event and rejects bypassPermissions', async () => {
    const { send, codeMode, session, events } = setup()
    await codeMode()
    const s = await session()
    expect(s.permissionMode).toBe('default')
    const res = await send('PATCH', `/code/sessions/${s.id}`, { permissionMode: 'acceptEdits' })
    expect(res.body.permissionMode).toBe('acceptEdits')
    expect((await send('GET', `/code/sessions/${s.id}`)).body.session.permissionMode).toBe('acceptEdits')
    expect((await events(s.id)).filter((e) => e.type === 'mode').map((e) => e.payload.mode)).toEqual(['acceptEdits'])
    for (const bad of ['bypassPermissions', 'dontAsk', 'x']) expect((await send('PATCH', `/code/sessions/${s.id}`, { permissionMode: bad })).status).toBe(400)
    expect((await send('PATCH', `/code/sessions/${s.id}`, {})).status).toBe(400)
    expect((await send('PATCH', `/code/sessions/${s.id}`, { title: 'T', permissionMode: 'plan' })).body).toMatchObject({ title: 'T', permissionMode: 'plan' })
  })

  it('a mode change reaches a running turn and the fake runner skips the approval in acceptEdits', async () => {
    const { send, codeMode, session, waitFor } = setup()
    await codeMode()
    const s = await session()
    await send('PATCH', `/code/sessions/${s.id}`, { permissionMode: 'acceptEdits' })
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'please edit README' })
    const done = await waitFor(s.id, 'idle')
    expect(done.events.some((e: { type: string }) => e.type === 'approval_request')).toBe(false)
    expect(done.events.find((e: { type: string }) => e.type === 'context').payload.percentage).toBe(12.5)
  })

  it('passes the live mode to the runner and notifies it of changes', async () => {
    const seen: string[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    const runner: AgentRunner = {
      available: async () => ({ ok: true }),
      async *runTurn(input) {
        seen.push(input.getPermissionMode())
        input.onPermissionMode((m) => seen.push(`->${m}`))
        await gate
        seen.push(input.getPermissionMode())
        yield { type: 'result', isError: false }
      },
    }
    const { send, codeMode, session, waitFor } = setup(runner)
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'go' })
    await send('PATCH', `/code/sessions/${s.id}`, { permissionMode: 'plan' })
    release()
    await waitFor(s.id, 'idle')
    expect(seen).toEqual(['default', '->plan', 'plan'])
  })
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })

describe('git info and changes', () => {
  it('reports no git repo for a plain folder', async () => {
    const { send, codeMode, session } = setup()
    await codeMode()
    const s = await session()
    expect((await send('GET', `/code/sessions/${s.id}/git`)).body).toEqual({ isGitRepo: false })
    expect((await send('GET', `/code/sessions/${s.id}/changes`)).body).toEqual({ isGitRepo: false, files: [] })
  })

  it('shows branch and dirty flag, and lists modified, deleted, renamed, added and untracked files with diffs', async () => {
    const { send, codeMode, session } = setup()
    await codeMode()
    const dir = projectDir()
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
    writeFileSync(join(dir, 'gone.txt'), 'bye\n')
    writeFileSync(join(dir, 'old name.txt'), 'rename me please\nsecond line\nthird line\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'init')
    const s = await session(dir)
    expect((await send('GET', `/code/sessions/${s.id}/git`)).body).toEqual({ isGitRepo: true, branch: 'main', dirty: false })

    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\nfour\n')
    git(dir, 'rm', '-q', 'gone.txt')
    git(dir, 'mv', 'old name.txt', 'new name.txt')
    writeFileSync(join(dir, 'staged.txt'), 'x\n')
    git(dir, 'add', 'staged.txt')
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'u.txt'), 'u1\nu2\n')

    expect((await send('GET', `/code/sessions/${s.id}/git`)).body).toEqual({ isGitRepo: true, branch: 'main', dirty: true })
    const { isGitRepo, files } = (await send('GET', `/code/sessions/${s.id}/changes`)).body
    expect(isGitRepo).toBe(true)
    const by = Object.fromEntries(files.map((f: { path: string }) => [f.path, f]))
    expect(by['a.txt']).toMatchObject({ status: 'modified', added: 2, removed: 1, truncated: false })
    expect(by['a.txt'].diff).toContain('+TWO')
    expect(by['a.txt'].diff).toContain('-two')
    expect(by['gone.txt']).toMatchObject({ status: 'deleted', added: 0, removed: 1 })
    expect(by['new name.txt']).toMatchObject({ status: 'renamed', oldPath: 'old name.txt' })
    expect(by['staged.txt']).toMatchObject({ status: 'added', added: 1 })
    expect(by['sub/u.txt']).toMatchObject({ status: 'untracked', added: 2, removed: 0 })
    expect(by['sub/u.txt'].diff).toContain('+u1')
  })

  it('truncates a huge diff', async () => {
    const { send, codeMode, session } = setup()
    await codeMode()
    const dir = projectDir()
    git(dir, 'init', '-q')
    writeFileSync(join(dir, 'f.txt'), 'x\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'init')
    writeFileSync(join(dir, 'f.txt'), `${'line of text\n'.repeat(30_000)}`)
    const s = await session(dir)
    const f = (await send('GET', `/code/sessions/${s.id}/changes`)).body.files[0]
    expect(f.truncated).toBe(true)
    expect(f.diff.length).toBeLessThanOrEqual(200 * 1024)
    expect(f.added).toBe(30_000)
  })

  it('records the SessionStart hook message of a new session as a notice, and loads the commands before the first turn', async () => {
    const fake = createFakeRunner()
    const runner: AgentRunner = { ...fake, probe: async () => ({ commands: ['save', 'fetch-save'], notices: ['Last save: X – load with /fetch-save'] }) }
    const { send, codeMode, session } = setup(runner)
    await codeMode()
    const created = await session()
    const detail = (await send('GET', `/code/sessions/${created.id}`)).body
    expect(detail.slashCommands).toEqual(['save', 'fetch-save'])
    expect(detail.events).toEqual([expect.objectContaining({ seq: 1, type: 'notice', payload: { text: 'Last save: X – load with /fetch-save', source: 'SessionStart' } })])
  })

  it('files cards in folders below the project folder and finds them', async () => {
    let found = ''
    let none = ''
    const runner: AgentRunner = {
      available: async () => ({ ok: true }),
      async *runTurn({ cardTools }) {
        await cardTools.recordCard({ title: 'Agent runner', body: 'b', folder: 'backend/agent' })
        await cardTools.recordCard({ title: 'Escape', body: 'b', folder: '../../etc' })
        found = await cardTools.findCards({})
        none = await cardTools.findCards({ query: 'nothing like this' })
        yield { type: 'result', isError: false }
      },
    }
    const { send, codeMode, session, waitFor } = setup(runner)
    await codeMode()
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: 'go' })
    await waitFor(s.id, 'idle')
    const root = cardRoot(s.projectPath)
    expect((await send('GET', '/cards/1')).body.folderPath).toBe(`${root}/backend/agent`)
    expect((await send('GET', '/cards/2')).body.folderPath).toBe(`${root}/etc`)
    expect(found).toBe(`[c1] Agent runner (folder: ${root}/backend/agent) – proposed, not reviewed yet\n[c2] Escape (folder: ${root}/etc) – proposed, not reviewed yet`)
    expect(none).toBe('No cards match "nothing like this".')
  })

  it('adds the content of cards the user references as [cN] to the prompt', async () => {
    const prompts: string[] = []
    const base = createFakeRunner()
    const spy: AgentRunner = { available: base.available, runTurn: (input) => (prompts.push(input.prompt), base.runTurn(input)) }
    const { send, codeMode, session, waitFor } = setup(spy)
    await codeMode()
    const note = (await send('POST', '/cards', { title: 'Retry policy', body: 'Three attempts, then give up.' })).body
    const s = await session()
    await send('POST', `/code/sessions/${s.id}/messages`, { text: `apply [c${note.id}] and [c999]` })
    await waitFor(s.id, 'idle')
    expect(prompts[0]).toBe(`<promptsys-cards>\nReferenced by the user in this message:\n[c${note.id}] Retry policy (folder: /):\nThree attempts, then give up.\n</promptsys-cards>\n\napply [c${note.id}] and [c999]`)
  })
})

describe('cardFolder', () => {
  it('keeps the agent inside the project folder', () => {
    expect(cardFolder('/x/My Project', undefined)).toBe('My Project')
    expect(cardFolder('/x/p', ' Backend / api/ ')).toBe('p/Backend/api')
    expect(cardFolder('/x/p', '../..//a:b')).toBe('p/a-b')
    expect(cardFolder('/x/OpenRole', 'OpenRole')).toBe('OpenRole')
    expect(cardFolder('/x/OpenRole', 'openrole/api')).toBe('OpenRole/api')
  })
})

describe('providers', () => {
  /** A runner that only says which one it is. */
  const named = (name: string, ok = true): AgentRunner => ({
    available: async () => (ok ? { ok: true } : { ok: false, reason: `${name} missing` }),
    async *runTurn(input) {
      yield { type: 'init', sdkSessionId: `${name}-thread`, slashCommands: [] }
      yield { type: 'text', text: `${name}: ${input.prompt}` }
    },
  })

  it('discovers Claude models before creation and falls back when probing fails', async () => {
    const models = [{ id: 'opus', label: 'Opus', description: 'From the SDK' }]
    const runner = { ...createFakeRunner(), probe: async () => ({ commands: [], notices: [], models }) }
    const app = setup(runner)
    await app.codeMode()
    expect((await app.send('GET', '/code/models/claude')).body).toEqual(models)
    expect((await app.send('GET', '/code/models/other')).status).toBe(400)

    const offline = setup({ ...runner, probe: async () => { throw new Error('offline') } })
    await offline.codeMode()
    expect((await offline.send('GET', '/code/models/claude')).body.map((m: { id: string }) => m.id)).toEqual(['default', 'sonnet', 'opus', 'haiku'])
  })

  it('validates model changes and uses the new model on the next queued turn', async () => {
    const started: (string | undefined)[] = []
    const fake = createFakeRunner()
    const { send, codeMode, waitFor } = setup({
      ...fake,
      async *runTurn(input) {
        started.push(input.model)
        yield* fake.runTurn(input)
      },
    })
    await codeMode()
    const created = await send('POST', '/code/sessions', { projectPath: projectDir(), model: 'opus' })
    expect(created.body.model).toBe('opus')
    const path = `/code/sessions/${created.body.id}`
    await send('POST', `${path}/messages`, { text: 'edit' })
    const waiting = await waitFor(created.body.id, 'waiting_approval')
    await send('POST', `${path}/messages`, { text: 'queued' })
    for (const model of ['', '   ', true, '--bad', 'x'.repeat(201)]) {
      expect((await send('PATCH', path, { model })).status).toBe(400)
    }
    expect((await send('PATCH', path, { model: 'sonnet' })).body.model).toBe('sonnet')
    expect(started).toEqual(['opus'])
    const approvalId = waiting.events.find((e: { type: string }) => e.type === 'approval_request').payload.approvalId
    await send('POST', `${path}/approvals/${approvalId}`, { allow: true })
    await waitFor(created.body.id, 'idle')
    expect(started).toEqual(['opus', 'sonnet'])
    expect((await send('PATCH', path, { model: null })).body.model).toBeNull()
    await send('POST', `${path}/messages`, { text: 'default' })
    await waitFor(created.body.id, 'idle')
    expect(started.at(-1)).toBeUndefined()
  })

  it('runs a session on the agent chosen at creation; Claude is the default', async () => {
    const { send, codeMode, waitFor, events } = setup(named('claude'), named('codex'))
    await codeMode()
    const claude = (await send('POST', '/code/sessions', { projectPath: projectDir() })).body
    const codex = (await send('POST', '/code/sessions', { projectPath: projectDir(), provider: 'codex' })).body
    expect([claude.provider, codex.provider]).toEqual(['claude', 'codex'])
    // Both run at the same time.
    await send('POST', `/code/sessions/${claude.id}/messages`, { text: 'a' })
    await send('POST', `/code/sessions/${codex.id}/messages`, { text: 'b' })
    await waitFor(claude.id, 'idle')
    await waitFor(codex.id, 'idle')
    expect((await events(claude.id)).find((e) => e.type === 'text')?.payload.text).toBe('claude: a')
    expect((await events(codex.id)).find((e) => e.type === 'text')?.payload.text).toBe('codex: b')
    expect((await send('POST', '/code/sessions', { projectPath: projectDir(), provider: 'gemini' })).status).toBe(400)
  })

  it('keeps the plan limits of each agent apart', async () => {
    const codex: AgentRunner = {
      available: async () => ({ ok: true }),
      async *runTurn() {
        yield { type: 'init', sdkSessionId: 'th', slashCommands: [] }
        yield { type: 'usage', input: 2, output: 5, cacheRead: 3, cacheCreation: 0, reasoningOutput: 4 }
        yield { type: 'context', percentage: 10, totalTokens: 10, maxTokens: 100 }
        yield { type: 'plan_usage', provider: 'codex', fiveHour: { utilization: 7, resetsAt: null }, subscriptionType: 'plus' }
      },
    }
    const { send, codeMode, waitFor } = setup(undefined, codex)
    await codeMode()
    const a = (await send('POST', '/code/sessions', { projectPath: projectDir() })).body
    const b = (await send('POST', '/code/sessions', { projectPath: projectDir(), provider: 'codex' })).body
    await send('POST', `/code/sessions/${a.id}/messages`, { text: 'x' })
    await waitFor(a.id, 'idle')
    await send('POST', `/code/sessions/${b.id}/messages`, { text: 'y' })
    await waitFor(b.id, 'idle')
    expect((await send('GET', '/code/plan-usage')).body).toMatchObject({ subscriptionType: 'max', fiveHour: { utilization: 34 } })
    expect((await send('GET', '/code/plan-usage/codex')).body).toMatchObject({ provider: 'codex', subscriptionType: 'plus', fiveHour: { utilization: 7 } })
    await send('POST', `/code/sessions/${b.id}/messages`, { text: 'next' })
    await waitFor(b.id, 'idle')
    expect((await send('GET', `/code/sessions/${b.id}/usage`)).body).toEqual({
      title: b.title,
      tokens: { input: 4, output: 10, cacheRead: 6, cacheCreation: 0, reasoningOutput: 8 },
      context: { percentage: 10, totalTokens: 10, maxTokens: 100 },
    })
    expect((await send('GET', '/code/plan-usage/x')).status).toBe(400)
  })

  it('is available when one agent is installed', async () => {
    const { send } = setup(named('claude', false), named('codex'))
    expect((await send('GET', '/code/status')).body).toMatchObject({ available: true, providers: { claude: { ok: false, reason: 'claude missing' }, codex: { ok: true } } })
  })
})

describe('card tools over MCP (Codex)', () => {
  function mcpSetup() {
    const db = openDatabase(':memory:')
    migrate(db)
    db.prepare("INSERT INTO settings (key, value) VALUES ('mode', '\"claude_code\"') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
    let release: () => void = () => undefined
    let token = ''
    // A Codex stand-in that keeps its turn open until the test has used the token.
    const codex: AgentRunner = {
      available: async () => ({ ok: true }),
      async *runTurn(input) {
        token = input.cardServer?.token ?? ''
        yield { type: 'init', sdkSessionId: 't', slashCommands: [] }
        await new Promise<void>((resolve) => (release = resolve))
      },
    }
    const routes = agentRoutes(db, { claude: createFakeRunner(), codex }, { cardServerUrl: 'http://127.0.0.1:1/api/code/mcp' })
    const call = async (body: unknown, auth = `Bearer ${token}`) => {
      const res = await routes.request('/code/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify(body) })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : undefined }
    }
    const start = async () => {
      const created = await routes.request('/code/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectPath: projectDir(), provider: 'codex' }) })
      const session = (await created.json()) as { id: number }
      await routes.request(`/code/sessions/${session.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'go' }) })
      for (let i = 0; i < 100 && !token; i++) await new Promise((r) => setTimeout(r, 5))
      return session
    }
    return { db, call, start, release: () => release(), token: () => token }
  }

  it('lets the running turn record and find cards with its token, and refuses other tokens', async () => {
    const { db, call, start, release } = mcpSetup()
    const session = await start()
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).body.result.serverInfo.name).toBe('promptsys')
    expect((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const tools = (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools
    expect(tools.map((t: { name: string }) => t.name)).toEqual(['record_card', 'find_cards', 'link_cards'])
    expect(tools[0].inputSchema.required).toEqual(['title', 'body'])
    const recorded = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'record_card', arguments: { title: 'Codex', body: 'The second agent.' } } })
    expect(recorded.body.result.content[0].text).toMatch(/^Recorded card c\d+$/)
    expect(db.prepare('SELECT title, origin, code_session_id FROM cards').get()).toEqual({ title: 'Codex', origin: 'agent', code_session_id: session.id })
    const invalid = await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'record_card', arguments: { body: 1 } } })
    expect(invalid.body.result).toMatchObject({ isError: true })
    expect((await call({ jsonrpc: '2.0', id: 5, method: 'nope' })).body.error.code).toBe(-32601)
    expect((await call({ jsonrpc: '2.0', id: 6, method: 'tools/list' }, 'Bearer wrong')).status).toBe(401)
    expect((await call({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, '')).status).toBe(401)
    release()
  })

  it('expires the token when the turn ends', async () => {
    const { call, start, release } = mcpSetup()
    await start()
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect((await call({ jsonrpc: '2.0', id: 2, method: 'ping' })).status).toBe(401)
  })
})

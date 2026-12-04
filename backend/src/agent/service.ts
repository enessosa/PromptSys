// Session manager: runs agent turns, stores every event in `code_events` and passes it on to SSE subscribers.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCardRepository } from '../card/repository.ts'
import type { Card, LinkKind } from '../card/schema.ts'
import { AppError } from '../common/errors.ts'
import { createSettingsRepository } from '../settings/index.ts'
import { codexModels } from './codexSession.ts'
import { gitChanges, gitInfo } from './git.ts'
import type { AgentEvent, AgentModel, AgentRunner, ApprovalAnswer, CardTools, ImageInput, ImageMediaType, PermissionMode, Provider, QueuedMessage } from './runner.ts'

type SessionStatus = Extract<AgentEvent, { type: 'status' }>['status']

export type CodeSession = {
  id: number
  title: string
  projectPath: string
  status: SessionStatus
  permissionMode: PermissionMode
  provider: Provider
  model: string | null
  createdAt: string
  updatedAt: string
}

export type StoredEvent = { seq: number; type: string; payload: Record<string, unknown>; createdAt: string }

export type CardReview = { id: number; title: string; body: string; reviewStatus: string; version: number }

type ActiveTurn = {
  controller: AbortController
  pending: Map<string, { resolve: (answer: ApprovalAnswer) => void }>
  done: Promise<void>
  modeListeners: Set<(mode: PermissionMode) => void>
}

type Row = Record<string, unknown>

const toSession = (row: Row): CodeSession => ({
  id: row.id as number,
  title: row.title as string,
  projectPath: row.project_path as string,
  status: row.status as SessionStatus,
  permissionMode: row.permission_mode as PermissionMode,
  provider: row.provider as Provider,
  model: row.model as string | null,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
})

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"

/** Sessions that were running when the process stopped can never continue: mark them `stopped`. Returns how many. */
export function resetStaleSessions(db: DatabaseSync): number {
  const result = db.prepare(`UPDATE code_sessions SET status = 'stopped', updated_at = ${NOW} WHERE status IN ('running','waiting_approval')`).run()
  // Queued messages lived in memory only: an old queue that was not empty is shown as empty from now on.
  const queues = db
    .prepare(
      `SELECT e.session_id, e.payload FROM code_events e
       WHERE e.type = 'queue' AND e.seq = (SELECT MAX(seq) FROM code_events WHERE session_id = e.session_id AND type = 'queue')`,
    )
    .all()
  for (const q of queues) {
    if ((JSON.parse(q.payload as string) as { items: unknown[] }).items.length === 0) continue
    db.prepare(
      `INSERT INTO code_events (session_id, seq, type, payload, created_at)
       SELECT ?, COALESCE(MAX(seq), 0) + 1, 'queue', '{"items":[]}', ? FROM code_events WHERE session_id = ?`,
    ).run(q.session_id as number, new Date().toISOString(), q.session_id as number)
  }
  return Number(result.changes)
}

/** Cards of a project live under a folder named after the project folder ("PromptSys"). */
export function cardRoot(projectPath: string): string {
  return basename(projectPath).replace(/[^\w .-]/g, '-') || 'project'
}

/** The agent's folder below the project root; "..", empty parts and odd characters are dropped. */
export function cardFolder(projectPath: string, folder: string | undefined): string {
  const parts = (folder ?? '')
    .split('/')
    .map((p) => p.trim().replace(/[^\w .-]/g, '-'))
    .filter((p) => p && p !== '.' && p !== '..')
  const root = cardRoot(projectPath)
  // The agent sometimes repeats the project folder ("OpenRole" → "OpenRole/OpenRole"): it is the root already.
  while (parts.length > 0 && parts[0].toLowerCase() === root.toLowerCase()) parts.shift()
  return [root, ...parts].join('/').slice(0, 500)
}

/** Cards the user referenced in the message as [cN] (archived and unknown ones are left out). */
export function referencedBlock(db: DatabaseSync, text: string): string {
  const ids = [...new Set([...text.matchAll(/\[c(\d+)\]/g)].map((m) => Number(m[1])))].slice(0, 20)
  if (ids.length === 0) return ''
  const rows = db
    .prepare(`SELECT id, title, body, folder_path FROM cards WHERE archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
    .all(...ids)
  if (rows.length === 0) return ''
  const limit = 8000
  const body = (b: string) => (b.length > limit ? `${b.slice(0, limit)}…` : b)
  return rows.map((r) => `[c${r.id}] ${r.title as string} (folder: ${(r.folder_path as string) || '/'}):\n${body(r.body as string)}`).join('\n\n')
}

/** Which binding cards (id → version) and rejected terms the agent's conversation already holds. */
export type SentCards = { cards: Record<string, number>; rejected: string[] }

/**
 * The card block in front of a prompt. The conversation keeps what was sent, so only what changed since `sent` goes along:
 * new or edited binding cards, cards that are no longer binding and newly rejected terms. With `sent = null` (first turn, after
 * "Clear chat" or a compaction) everything is sent once. Cards the user references as [cN] always go along.
 */
export function cardDelta(db: DatabaseSync, projectPath: string, text: string, sent: SentCards | null): { block: string; sent: SentCards } {
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.body, c.version FROM cards c JOIN code_sessions s ON s.id = c.code_session_id
       WHERE c.origin = 'agent' AND c.review_status IN ('confirmed','corrected') AND c.archived_at IS NULL AND s.project_path = ?
       ORDER BY c.id`,
    )
    .all(projectPath)
  const rejected = db
    .prepare(
      `SELECT DISTINCT c.title FROM cards c JOIN code_sessions s ON s.id = c.code_session_id
       WHERE c.origin = 'agent' AND c.review_status = 'rejected' AND s.project_path = ? ORDER BY c.title`,
    )
    .all(projectPath)
    .map((r) => r.title as string)
  const before = sent ?? { cards: {}, rejected: [] }
  const changed = rows.filter((r) => before.cards[String(r.id)] !== (r.version as number))
  const dropped = Object.keys(before.cards).filter((id) => !rows.some((r) => String(r.id) === id))
  const newRejected = rejected.filter((t) => !before.rejected.includes(t))
  const referenced = referencedBlock(db, text)
  const lines: string[] = []
  if (sent && (changed.length > 0 || dropped.length > 0)) lines.push('Changes to the binding cards since the last list (the others still apply):')
  lines.push(...changed.map((r) => `[c${r.id}] ${r.title as string}: ${r.body as string}`))
  if (dropped.length > 0) lines.push(`No longer binding: ${dropped.map((id) => `c${id}`).join(', ')}`)
  if (newRejected.length > 0) lines.push(`Rejected by the user, do not record again: ${newRejected.join('; ')}`)
  if (referenced) lines.push(`Referenced by the user in this message:\n${referenced}`)
  const next: SentCards = { cards: Object.fromEntries(rows.map((r) => [String(r.id), r.version as number])), rejected }
  return { block: lines.length > 0 ? `<promptsys-cards>\n${lines.join('\n')}\n</promptsys-cards>` : '', sent: next }
}

/** The full card block (everything binding), as the first turn of a conversation gets it. */
export function bindingBlock(db: DatabaseSync, projectPath: string, text = ''): string {
  return cardDelta(db, projectPath, text, null).block
}

/** One runner per provider. */
export type AgentRunners = Record<Provider, AgentRunner>

export type AgentServiceOptions = {
  /** URL of the card tools' MCP endpoint (`/api/code/mcp`), for agents that run as their own process (Codex). */
  cardServerUrl?: string
}

export function createAgentService(db: DatabaseSync, runners: AgentRunners, options: AgentServiceOptions = {}) {
  const cards = createCardRepository(db)
  const settings = createSettingsRepository(db)
  const active = new Map<number, ActiveTurn>()
  const subscribers = new Map<number, Set<(event: StoredEvent) => void>>()
  const queues = new Map<number, QueuedMessage[]>()
  /** Bearer tokens of the card endpoint, one per running turn → its session. */
  const cardTokens = new Map<string, number>()
  const runnerOf = (sessionId: number): AgentRunner => runners[(row(sessionId).provider as Provider | undefined) ?? 'claude']
  let claudeModels: AgentModel[] = []
  const QUEUE_LIMIT = 20

  const queueOf = (id: number) => queues.get(id) ?? []
  const setQueue = (id: number, items: QueuedMessage[]) => {
    if (items.length === 0) queues.delete(id)
    else queues.set(id, items)
    emit(id, { type: 'queue', items })
  }

  const notFound = (id: number) => new AppError(404, 'session_not_found', `Session ${id} not found`)
  const row = (id: number): Row => {
    const found = db.prepare('SELECT * FROM code_sessions WHERE id = ?').get(id)
    if (!found) throw notFound(id)
    return found
  }

  function emit(sessionId: number, event: AgentEvent): void {
    const { type, ...payload } = event
    const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM code_events WHERE session_id = ?').get(sessionId)?.next as number) ?? 1
    const createdAt = new Date().toISOString()
    db.prepare('INSERT INTO code_events (session_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)').run(sessionId, seq, type, JSON.stringify(payload), createdAt)
    if (type === 'status') {
      db.prepare(`UPDATE code_sessions SET status = ?, updated_at = ${NOW} WHERE id = ?`).run((event as { status: string }).status, sessionId)
    }
    for (const listener of subscribers.get(sessionId) ?? []) listener({ seq, type, payload, createdAt })
  }

  const envFor = (): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...process.env }
    // With the local login the SDK must not pick up an API key from the environment.
    if (settings.get().codeAuth === 'local_login') delete env.ANTHROPIC_API_KEY
    return env
  }

  /**
   * Before the first turn: fills `slash_commands` (so `/` suggestions work right away) and, for a new session, records the
   * messages of the user's SessionStart hooks as `notice` events. Failures leave things as they are.
   */
  async function probe(sessionId: number, projectPath: string, withNotices: boolean): Promise<void> {
    const runner = runnerOf(sessionId)
    if (!runner.probe) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 10_000)))
      const { commands, notices, models } = await Promise.race([runner.probe({ cwd: projectPath, env: envFor() }), timeout])
      if (runner === runners.claude && models?.length) claudeModels = models
      if (commands.length > 0) db.prepare('UPDATE code_sessions SET slash_commands = ? WHERE id = ?').run(JSON.stringify(commands), sessionId)
      if (withNotices) for (const text of notices) emit(sessionId, { type: 'notice', text, source: 'SessionStart' })
    } catch {
      // No list yet: the first turn's init message fills it.
    } finally {
      clearTimeout(timer)
    }
  }

  function cardToolsFor(sessionId: number): CardTools {
    const link = (sourceId: number, targetId: number, kind: LinkKind | undefined, label: string | undefined) => {
      cards.createLink({ sourceId, targetId, kind: kind ?? 'related', label: label ?? null })
      emit(sessionId, { type: 'card', cardId: targetId, action: 'linked' })
    }
    return {
      async findCards({ query }) {
        const root = cardRoot(toSession(row(sessionId)).projectPath)
        const found = cards.list({ includeArchived: false, includeProposed: true, ...(query?.trim() ? { query: query.trim() } : { folder: root }) }).slice(0, 50)
        if (found.length === 0) return query ? `No cards match "${query}".` : `No cards in the project folder "${root}" yet.`
        return found.map((c) => `[c${c.id}] ${c.title} (folder: ${c.folderPath || '/'})${c.reviewStatus === 'proposed' ? ' – proposed, not reviewed yet' : ''}`).join('\n')
      },
      async recordCard({ title: cardTitle, body, folder, linkTo }) {
        // One card per term and project: a rejected term is refused, an existing one is reused instead of duplicated.
        const projectPath = toSession(row(sessionId)).projectPath
        const existing = db
          .prepare(
            `SELECT c.id, c.review_status FROM cards c JOIN code_sessions s ON s.id = c.code_session_id
             WHERE c.origin = 'agent' AND c.archived_at IS NULL AND s.project_path = ? AND lower(trim(c.title)) = lower(trim(?))
             ORDER BY c.id DESC LIMIT 1`,
          )
          .get(projectPath, cardTitle)
        if (existing?.review_status === 'rejected') {
          throw new AppError(409, 'card_rejected', `The user rejected the card "${cardTitle.trim()}"; do not record it again.`)
        }
        if (existing) return existing.id as number
        const card = cards.create({
          title: cardTitle.trim().slice(0, 200) || 'Untitled',
          body,
          kind: 'note',
          folderPath: cardFolder(projectPath, folder),
          defaultIncluded: false,
          agent: { sessionId, reviewStatus: 'proposed' },
        })
        emit(sessionId, { type: 'card', cardId: card.id, action: 'created' })
        for (const target of linkTo ?? []) {
          try {
            link(card.id, target.cardId, target.kind, target.label)
          } catch (err) {
            if (!(err instanceof AppError)) throw err // an unknown or archived target must not lose the card
          }
        }
        return card.id
      },
      async linkCards({ sourceId, targetId, kind, label }) {
        link(sourceId, targetId, kind, label)
      },
    }
  }

  async function runTurn(sessionId: number, turn: ActiveTurn, prompt: string, images: ImageInput[]): Promise<void> {
    const session = toSession(row(sessionId))
    const sdkSessionId = (row(sessionId).sdk_session_id as string | null) ?? undefined
    const setStatus = (status: SessionStatus) => emit(sessionId, { type: 'status', status })
    let failed = false
    // Whether the agent got the prompt (it reports `init` first); if not, the cards marked as sent never arrived.
    let started = false
    const token = crypto.randomUUID()
    if (options.cardServerUrl) cardTokens.set(token, sessionId)
    try {
      const events = runnerOf(sessionId).runTurn({
        cwd: session.projectPath,
        ...(session.model ? { model: session.model } : {}),
        prompt,
        ...(images.length > 0 ? { images } : {}),
        ...(sdkSessionId ? { resume: sdkSessionId } : {}),
        env: envFor(),
        cardTools: cardToolsFor(sessionId),
        ...(options.cardServerUrl ? { cardServer: { url: options.cardServerUrl, token } } : {}),
        signal: turn.controller.signal,
        getPermissionMode: () => row(sessionId).permission_mode as PermissionMode,
        onPermissionMode: (listener) => {
          turn.modeListeners.add(listener)
          return () => void turn.modeListeners.delete(listener)
        },
        approve: (req) =>
          new Promise((resolve) => {
            if (turn.controller.signal.aborted) return resolve({ allow: false, message: 'Stopped' })
            const approvalId = crypto.randomUUID()
            turn.pending.set(approvalId, {
              resolve: (answer) => {
                turn.pending.delete(approvalId)
                emit(sessionId, {
                  type: 'approval_resolved',
                  approvalId,
                  allow: answer.allow,
                  ...(answer.answers ? { answers: answer.answers } : {}),
                  ...(answer.message ? { message: answer.message } : {}),
                })
                if (turn.pending.size === 0 && !turn.controller.signal.aborted) setStatus('running')
                resolve(answer)
              },
            })
            emit(sessionId, { type: 'approval_request', approvalId, toolName: req.toolName, input: req.input })
            setStatus('waiting_approval')
          }),
      })
      for await (const event of events) {
        if (event.type === 'init') {
          started = true
          // A different conversation (resume failed, new thread) does not hold the cards sent so far: send them all next time.
          const previous = row(sessionId).sdk_session_id as string | null
          if (previous && previous !== event.sdkSessionId) db.prepare('UPDATE code_sessions SET cards_sent = NULL WHERE id = ?').run(sessionId)
          db.prepare('UPDATE code_sessions SET sdk_session_id = ?, slash_commands = ? WHERE id = ?').run(event.sdkSessionId, JSON.stringify(event.slashCommands), sessionId)
        }
        // A compaction summarizes the conversation and may drop the card list: the next turn gets it again.
        if (event.type === 'compacted') {
          db.prepare('UPDATE code_sessions SET cards_sent = NULL WHERE id = ?').run(sessionId)
          continue
        }
        // Status and approvals belong to the service; a runner only reports what the agent did.
        if (event.type === 'status' || event.type === 'approval_request' || event.type === 'approval_resolved' || event.type === 'mode' || event.type === 'queue') continue
        emit(sessionId, event)
      }
    } catch (err) {
      if (!turn.controller.signal.aborted) {
        failed = true
        emit(sessionId, { type: 'error', message: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      cardTokens.delete(token)
      if (!started) db.prepare('UPDATE code_sessions SET cards_sent = NULL WHERE id = ?').run(sessionId)
    }
    for (const pending of [...turn.pending.values()]) pending.resolve({ allow: false, message: 'Stopped' })
    // Free the session before announcing the end, so a client that reacts to `idle` can send the next message at once.
    if (active.get(sessionId) === turn) active.delete(sessionId)
    setStatus(turn.controller.signal.aborted ? 'stopped' : failed ? 'error' : 'idle')
  }

  /** Stores pasted images of a session; returns their ids. */
  function storeImages(id: number, images: ImageInput[]): number[] {
    const insert = db.prepare('INSERT INTO code_images (session_id, media_type, data) VALUES (?, ?, ?)')
    return images.map((image) => Number(insert.run(id, image.mediaType, Buffer.from(image.data, 'base64')).lastInsertRowid))
  }

  function loadImages(id: number, ids: number[]): ImageInput[] {
    return ids.flatMap((imageId) => {
      const found = db.prepare('SELECT media_type, data FROM code_images WHERE id = ? AND session_id = ?').get(imageId, id)
      return found ? [{ mediaType: found.media_type as ImageMediaType, data: Buffer.from(found.data as Uint8Array).toString('base64') }] : []
    })
  }

  function startTurn(id: number, text: string, imageIds: number[] = []): void {
    const session = toSession(row(id))
    // A slash command has to stay the first thing in the prompt, so it gets no card block.
    let block = ''
    if (!text.startsWith('/')) {
      const stored = row(id).cards_sent as string | null
      const delta = cardDelta(db, session.projectPath, text, stored ? (JSON.parse(stored) as SentCards) : null)
      block = delta.block
      db.prepare('UPDATE code_sessions SET cards_sent = ? WHERE id = ?').run(JSON.stringify(delta.sent), id)
    }
    const prompt = block ? `${block}\n\n${text}` : text
    const turn: ActiveTurn = { controller: new AbortController(), pending: new Map(), done: Promise.resolve(), modeListeners: new Set() }
    active.set(id, turn)
    emit(id, { type: 'user', text, ...(imageIds.length > 0 ? { images: imageIds } : {}) })
    emit(id, { type: 'status', status: 'running' })
    turn.done = runTurn(id, turn, prompt, loadImages(id, imageIds))
      .catch((err: unknown) => console.error('Agent turn failed', err))
      .finally(() => {
        if (active.get(id) === turn) active.delete(id)
        // The next queued message runs once the turn has ended (also after an error); a stop has emptied the queue.
        const [next, ...rest] = queueOf(id)
        if (next && !active.has(id) && !turn.controller.signal.aborted) {
          setQueue(id, rest)
          startTurn(id, next.text, next.images)
        }
      })
  }

  return {
    /** Whether each agent is installed (and why not). */
    async status(): Promise<Record<Provider, { ok: boolean; reason?: string }>> {
      const [claude, codex] = await Promise.all([runners.claude.available(), runners.codex.available()])
      return { claude, codex }
    },

    /** The card tools of the session whose turn holds this token (the MCP endpoint), or null for an unknown or expired token. */
    cardToolsForToken(token: string): CardTools | null {
      const sessionId = cardTokens.get(token)
      return sessionId === undefined ? null : cardToolsFor(sessionId)
    },

    /**
     * Plan limits are account-wide, per agent: the newest report of any session of that agent, with the time it was observed
     * (null before the first one). Reports without `provider` are Claude's (from before Codex).
     */
    planUsage(provider: Provider = 'claude'): (Record<string, unknown> & { observedAt: string }) | null {
      const latest = db
        .prepare("SELECT payload, created_at, session_id FROM code_events WHERE type = 'plan_usage' AND COALESCE(json_extract(payload, '$.provider'), 'claude') = ? ORDER BY created_at DESC, id DESC LIMIT 1")
        .get(provider)
      return latest ? { ...(JSON.parse(latest.payload as string) as Record<string, unknown>), observedAt: latest.created_at as string, ...(provider === 'codex' ? { sessionId: latest.session_id as number } : {}) } : null
    },

    usage(id: number) {
      const session = toSession(row(id))
      const tokens = db.prepare(`
        SELECT TOTAL(payload ->> '$.input') AS input, TOTAL(payload ->> '$.output') AS output,
               TOTAL(payload ->> '$.cacheRead') AS cacheRead, TOTAL(payload ->> '$.cacheCreation') AS cacheCreation,
               SUM(payload ->> '$.reasoningOutput') AS reasoningOutput
        FROM code_events WHERE session_id = ? AND type = 'usage'`).get(id)
      const context = db.prepare("SELECT payload FROM code_events WHERE session_id = ? AND type = 'context' ORDER BY seq DESC LIMIT 1").get(id)
      return { title: session.title, tokens, context: context ? JSON.parse(context.payload as string) : null }
    },

    async models(provider: Provider): Promise<AgentModel[]> {
      if (provider === 'codex') return codexModels(envFor())
      if (!claudeModels.length) {
        const result = await runners.claude.probe?.({ cwd: homedir(), env: envFor(), modelsOnly: true }).catch(() => undefined)
        if (result?.models?.length) claudeModels = result.models
      }
      return claudeModels.length ? claudeModels : ['default', 'sonnet', 'opus', 'haiku'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }))
    },

    list(): CodeSession[] {
      return db.prepare('SELECT * FROM code_sessions ORDER BY id').all().map(toSession)
    },

    async create(input: { projectPath: string; title?: string; provider?: Provider; model?: string | null }): Promise<CodeSession> {
      const path = input.projectPath
      if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) {
        throw new AppError(422, 'invalid_project_path', 'The project path must be an absolute path to an existing folder.', [{ path: 'projectPath', message: 'not an existing absolute folder' }])
      }
      const title = input.title?.trim() || basename(path) || path
      const result = db.prepare('INSERT INTO code_sessions (title, project_path, provider, model) VALUES (?, ?, ?, ?)').run(title, path, input.provider ?? 'claude', input.model ?? null)
      const id = Number(result.lastInsertRowid)
      await probe(id, path, true)
      return toSession(row(id))
    },

    async get(id: number) {
      let found = row(id)
      if ((JSON.parse(found.slash_commands as string) as string[]).length === 0) {
        await probe(id, found.project_path as string, false)
        found = row(id)
      }
      const events: StoredEvent[] = db
        .prepare('SELECT seq, type, payload, created_at FROM code_events WHERE session_id = ? ORDER BY seq')
        .all(id)
        .map((e) => ({ seq: e.seq as number, type: e.type as string, payload: JSON.parse(e.payload as string) as Record<string, unknown>, createdAt: e.created_at as string }))
      return { session: toSession(found), slashCommands: JSON.parse(found.slash_commands as string) as string[], events }
    },

    setModel(id: number, model: string | null) {
      db.prepare(`UPDATE code_sessions SET model = ?, updated_at = ${NOW} WHERE id = ?`).run(model, id)
    },

    session(id: number): CodeSession {
      return toSession(row(id))
    },

    rename(id: number, title: string): CodeSession {
      row(id)
      db.prepare(`UPDATE code_sessions SET title = ?, updated_at = ${NOW} WHERE id = ?`).run(title, id)
      return toSession(row(id))
    },

    /** Changes how much the agent may do without asking; takes effect at once, also in a running turn. */
    setPermissionMode(id: number, mode: PermissionMode): CodeSession {
      row(id)
      db.prepare(`UPDATE code_sessions SET permission_mode = ?, updated_at = ${NOW} WHERE id = ?`).run(mode, id)
      emit(id, { type: 'mode', mode })
      for (const listener of active.get(id)?.modeListeners ?? []) listener(mode)
      return toSession(row(id))
    },

    git: (id: number) => gitInfo(toSession(row(id)).projectPath),
    changes: (id: number) => gitChanges(toSession(row(id)).projectPath),

    async remove(id: number): Promise<void> {
      row(id)
      await this.stop(id)
      queues.delete(id)
      db.prepare('DELETE FROM code_sessions WHERE id = ?').run(id)
      subscribers.delete(id)
    },

    /**
     * Starts a turn in the background (events arrive through `subscribe` and `get`). While a turn runs, the message is queued
     * instead, like in the terminal: queued messages run one after another when the turn ends.
     */
    sendMessage(id: number, text: string, images: ImageInput[] = []): { queued: boolean } {
      row(id)
      if (active.has(id)) {
        const queue = queueOf(id)
        if (queue.length >= QUEUE_LIMIT) throw new AppError(409, 'queue_full', `At most ${QUEUE_LIMIT} messages can wait.`)
        const ids = storeImages(id, images)
        setQueue(id, [...queue, { id: crypto.randomUUID(), text, ...(ids.length > 0 ? { images: ids } : {}) }])
        return { queued: true }
      }
      startTurn(id, text, storeImages(id, images))
      return { queued: false }
    },

    /** A pasted image of the session (for the timeline). */
    image(id: number, imageId: number): { mediaType: string; data: Uint8Array } {
      const found = db.prepare('SELECT media_type, data FROM code_images WHERE id = ? AND session_id = ?').get(imageId, id)
      if (!found) throw new AppError(404, 'image_not_found', `Image ${imageId} not found`)
      return { mediaType: found.media_type as string, data: found.data as Uint8Array }
    },

    /**
     * Clears the chat: stops a running turn and deletes the history and pasted images; the next message starts a new
     * conversation. Title, folder and permission mode stay, and so do the cards the session recorded.
     */
    async reset(id: number): Promise<CodeSession> {
      row(id)
      await this.stop(id)
      queues.delete(id)
      db.prepare('DELETE FROM code_events WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM code_images WHERE session_id = ?').run(id)
      db.prepare(`UPDATE code_sessions SET sdk_session_id = NULL, cards_sent = NULL, status = 'idle', updated_at = ${NOW} WHERE id = ?`).run(id)
      // Like a new session: the SessionStart hooks run again and their messages are shown.
      await probe(id, toSession(row(id)).projectPath, true)
      return toSession(row(id))
    },

    /** Takes a queued message back before it runs. */
    removeQueued(id: number, queueId: string): void {
      row(id)
      const queue = queueOf(id)
      if (!queue.some((m) => m.id === queueId)) throw new AppError(404, 'queued_message_not_found', `Queued message ${queueId} not found`)
      setQueue(id, queue.filter((m) => m.id !== queueId))
    },

    /** Aborts a running turn, denies its open approvals and empties the queue. Resolves when the turn has ended. */
    async stop(id: number): Promise<void> {
      row(id)
      // Interrupting also drops what waits; the user gets the texts back in the input field (frontend).
      if (queueOf(id).length > 0) setQueue(id, [])
      const turn = active.get(id)
      if (!turn) return
      turn.controller.abort()
      for (const pending of [...turn.pending.values()]) pending.resolve({ allow: false, message: 'Stopped' })
      await turn.done
    },

    /** `answer.mode` (approving a plan) switches the session's permission mode before the agent goes on. */
    resolveApproval(id: number, approvalId: string, answer: ApprovalAnswer): void {
      row(id)
      const pending = active.get(id)?.pending.get(approvalId)
      if (!pending) throw new AppError(404, 'approval_not_found', `Approval ${approvalId} not found`)
      if (answer.allow && answer.mode) this.setPermissionMode(id, answer.mode)
      pending.resolve(answer)
    },

    subscribe(id: number, listener: (event: StoredEvent) => void): () => void {
      row(id)
      const set = subscribers.get(id) ?? new Set()
      set.add(listener)
      subscribers.set(id, set)
      return () => set.delete(listener)
    },

    /** Cards of the session still waiting for review; confirmed, corrected and rejected ones leave the list. */
    sessionCards(id: number): CardReview[] {
      row(id)
      return db
        .prepare("SELECT id, title, body, review_status, version FROM cards WHERE code_session_id = ? AND origin = 'agent' AND review_status = 'proposed' AND archived_at IS NULL ORDER BY id")
        .all(id)
        .map((c) => ({ id: c.id as number, title: c.title as string, body: c.body as string, reviewStatus: c.review_status as string, version: c.version as number }))
    },

    /** Review of an agent card: confirm or reject it, or change its text (which makes it `corrected`). */
    reviewCard(cardId: number, changes: { reviewStatus?: 'confirmed' | 'rejected'; title?: string; body?: string }): Card {
      const current = cards.get(cardId)
      if (current.origin !== 'agent') throw new AppError(404, 'card_not_found', `Card c${cardId} is not an agent card`)
      const textChanged = (changes.title !== undefined && changes.title !== current.title) || (changes.body !== undefined && changes.body !== current.body)
      if (textChanged) cards.update(cardId, { title: changes.title, body: changes.body })
      const status = changes.reviewStatus === 'rejected' ? 'rejected' : textChanged ? 'corrected' : changes.reviewStatus
      if (status) db.prepare('UPDATE cards SET review_status = ? WHERE id = ?').run(status, cardId)
      return cards.get(cardId)
    },
  }
}

export type AgentService = ReturnType<typeof createAgentService>

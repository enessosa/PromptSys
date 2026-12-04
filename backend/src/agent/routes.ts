import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { idSchema, parse, parseBody } from '../common/validation.ts'
import { createSettingsRepository, requireMode } from '../settings/index.ts'
import { handleMcp } from './mcp.ts'
import { IMAGE_TYPES, PERMISSION_MODES, PROVIDERS } from './runner.ts'
import { createAgentService, type AgentRunners, type AgentService, type AgentServiceOptions } from './service.ts'

const PING_INTERVAL_MS = 15_000

const modelSchema = z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]*$/, 'Invalid model identifier').nullable()

const createSessionSchema = z.object({
  projectPath: z.string().trim().min(1).max(1000),
  title: z.string().trim().min(1).max(200).optional(),
  provider: z.enum(PROVIDERS).optional(),
  model: modelSchema.optional(),
})
const updateSchema = z
  .object({ title: z.string().trim().min(1).max(200), permissionMode: z.enum(PERMISSION_MODES), model: modelSchema })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required')
/** Like the API: at most 5 MB per image (base64 is about 4/3 of that). */
const IMAGE_BASE64_MAX = Math.ceil((5 * 1024 * 1024 * 4) / 3) + 4
const messageSchema = z
  .object({
    text: z.string().trim().max(100_000),
    images: z
      .array(z.object({ mediaType: z.enum(IMAGE_TYPES), data: z.string().min(1).max(IMAGE_BASE64_MAX).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'not base64') }))
      .max(10)
      .optional(),
  })
  .refine((m) => m.text !== '' || (m.images?.length ?? 0) > 0, 'Text or an image is required')
const approvalSchema = z.object({
  allow: z.boolean(),
  message: z.string().max(10_000).optional(),
  answers: z.record(z.string().max(500), z.string().max(10_000)).optional(),
  mode: z.enum(PERMISSION_MODES).optional(),
})
const reviewSchema = z
  .object({
    reviewStatus: z.enum(['confirmed', 'rejected']),
    title: z.string().trim().min(1).max(200),
    body: z.string().max(200_000),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required')

/** Agent sessions (mounted under `/api`). All routes except `/code/status` need the setting `mode = claude_code`. */
export function agentRoutes(db: DatabaseSync, runners: AgentRunners, options: AgentServiceOptions = {}, service: AgentService = createAgentService(db, runners, options)): Hono {
  const settings = createSettingsRepository(db)
  const routes = new Hono()
  const idParam = (c: { req: { param(name: string): string } }, name = 'id') => parse(idSchema, c.req.param(name))

  routes.get('/code/status', async (c) => {
    const { mode, codeAuth } = settings.get()
    const providers = await service.status()
    // Agent mode works when at least one agent is installed; `reason` explains why none is.
    const available = providers.claude.ok || providers.codex.ok
    const reason = available ? undefined : [providers.claude.reason, providers.codex.reason].filter(Boolean).join(' ')
    return c.json({ available, ...(reason ? { reason } : {}), providers, mode, codeAuth })
  })

  // The card tools for Codex (MCP over HTTP). The bearer token names the session and is valid while its turn runs.
  routes.post('/code/mcp', async (c) => {
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
    const tools = token ? service.cardToolsForToken(token) : null
    if (!tools) return c.json({ error: { code: 'unauthorized', message: 'Unknown or expired token' } }, 401)
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
    }
    const answer = await handleMcp(body, tools)
    return answer === null ? c.body(null, 202) : c.json(answer)
  })
  // No server-sent stream: the endpoint only answers POSTs.
  routes.get('/code/mcp', (c) => c.body(null, 405))

  routes.use('/code/*', async (_c, next) => {
    requireMode(db, 'claude_code') // `/code/status` is registered above and answers first
    await next()
  })

  routes.get('/code/models/:provider', async (c) => c.json(await service.models(parse(z.enum(PROVIDERS), c.req.param('provider')))))
  routes.get('/code/plan-usage', (c) => c.json(service.planUsage('claude')))
  routes.get('/code/plan-usage/:provider', (c) => c.json(service.planUsage(parse(z.enum(PROVIDERS), c.req.param('provider')))))
  routes.get('/code/sessions', (c) => c.json(service.list()))
  routes.post('/code/sessions', async (c) => c.json(await service.create(await parseBody(c, createSessionSchema)), 201))
  routes.get('/code/sessions/:id', async (c) => c.json(await service.get(idParam(c))))
  routes.patch('/code/sessions/:id', async (c) => {
    const id = idParam(c)
    const { title, permissionMode, model } = await parseBody(c, updateSchema)
    if (title !== undefined) service.rename(id, title)
    if (permissionMode !== undefined) service.setPermissionMode(id, permissionMode)
    if (model !== undefined) service.setModel(id, model)
    return c.json(service.session(id))
  })
  routes.post('/code/sessions/:id/reset', async (c) => c.json(await service.reset(idParam(c))))
  routes.get('/code/sessions/:id/usage', (c) => c.json(service.usage(idParam(c))))
  routes.get('/code/sessions/:id/git', async (c) => c.json(await service.git(idParam(c))))
  routes.get('/code/sessions/:id/changes', async (c) => c.json(await service.changes(idParam(c))))
  routes.delete('/code/sessions/:id', async (c) => {
    await service.remove(idParam(c))
    return c.body(null, 204)
  })

  routes.post('/code/sessions/:id/messages', async (c) => {
    const id = idParam(c)
    const { text, images } = await parseBody(c, messageSchema)
    const { queued } = service.sendMessage(id, text, images)
    return c.json({ accepted: true, queued }, 202)
  })
  routes.get('/code/sessions/:id/images/:imageId', (c) => {
    const { mediaType, data } = service.image(idParam(c), idParam(c, 'imageId'))
    return c.body(new Uint8Array(data), 200, { 'content-type': mediaType, 'cache-control': 'private, max-age=31536000, immutable' })
  })
  routes.delete('/code/sessions/:id/queue/:queueId', (c) => {
    service.removeQueued(idParam(c), c.req.param('queueId'))
    return c.body(null, 204)
  })

  routes.get('/code/sessions/:id/stream', (c) => {
    const id = idParam(c)
    return streamSSE(c, async (stream) => {
      // Events are queued so that the writes keep their order.
      let chain = Promise.resolve()
      const unsubscribe = service.subscribe(id, (event) => {
        chain = chain.then(() => stream.writeSSE({ event: event.type, data: JSON.stringify({ seq: event.seq, ...event.payload }) })).catch(() => undefined)
      })
      const ping = setInterval(() => void stream.write(': ping\n\n').catch(() => undefined), PING_INTERVAL_MS)
      await new Promise<void>((resolve) => {
        stream.onAbort(resolve)
      })
      clearInterval(ping)
      unsubscribe()
    })
  })

  routes.post('/code/sessions/:id/approvals/:approvalId', async (c) => {
    service.resolveApproval(idParam(c), c.req.param('approvalId'), await parseBody(c, approvalSchema))
    return c.body(null, 204)
  })
  routes.post('/code/sessions/:id/stop', async (c) => {
    await service.stop(idParam(c))
    return c.body(null, 204)
  })
  routes.get('/code/sessions/:id/cards', (c) => c.json(service.sessionCards(idParam(c))))
  routes.patch('/code/cards/:id', async (c) => c.json(service.reviewCard(idParam(c), await parseBody(c, reviewSchema))))
  return routes
}

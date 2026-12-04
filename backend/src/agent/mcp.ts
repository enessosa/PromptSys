// The card tools as a minimal MCP server over HTTP (Streamable HTTP, JSON answers only, no server-sent stream). Codex runs as
// its own process and reaches the tools here; each turn gets its own bearer token that names the session.
import { z } from 'zod'
import { CARD_TOOL_SPECS, MCP_SERVER, callCardTool } from './cardTools.ts'
import type { CardTools } from './runner.ts'

const PROTOCOL_VERSION = '2025-06-18'

type JsonRpcRequest = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, unknown> }
type JsonRpcResponse = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

const TOOL_LIST = CARD_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  inputSchema: z.toJSONSchema(z.object(spec.shape), { io: 'input' }),
}))

const isRequest = (value: unknown): value is JsonRpcRequest =>
  typeof value === 'object' && value !== null && (value as { jsonrpc?: unknown }).jsonrpc === '2.0' && typeof (value as { method?: unknown }).method === 'string'

async function answer(request: JsonRpcRequest, tools: CardTools): Promise<JsonRpcResponse | null> {
  // Notifications (no id) get no answer.
  if (request.id === undefined) return null
  const id = request.id
  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result })
  switch (request.method) {
    case 'initialize': {
      const asked = request.params?.protocolVersion
      return ok({
        protocolVersion: typeof asked === 'string' ? asked : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER, version: '1.0.0' },
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOL_LIST })
    case 'tools/call': {
      const name = request.params?.name
      if (typeof name !== 'string') return { jsonrpc: '2.0', id, error: { code: -32602, message: 'params.name is required' } }
      return ok(await callCardTool(tools, name, request.params?.arguments))
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${request.method}` } }
  }
}

/**
 * One POST to the MCP endpoint: a JSON-RPC message or a batch. `null` = only notifications (HTTP 202 without a body).
 * Anything that is not JSON-RPC gets a parse/invalid-request error.
 */
export async function handleMcp(body: unknown, tools: CardTools): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  const invalid: JsonRpcResponse = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }
  if (Array.isArray(body)) {
    if (body.length === 0) return invalid
    const answers = await Promise.all(body.map((m) => (isRequest(m) ? answer(m, tools) : invalid)))
    const sent = answers.filter((a): a is JsonRpcResponse => a !== null)
    return sent.length > 0 ? sent : null
  }
  return isRequest(body) ? answer(body, tools) : invalid
}

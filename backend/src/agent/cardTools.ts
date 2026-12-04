// The card tools (record_card, find_cards, link_cards) once, for both ways an agent reaches them: the Claude Agent SDK's
// in-process MCP server and the HTTP MCP endpoint that Codex calls.
import { z } from 'zod'
import { LINK_KINDS } from '../card/schema.ts'
import type { CardTools } from './runner.ts'

export const MCP_SERVER = 'promptsys'

const kind = z.enum(LINK_KINDS).optional()

const recordShape = {
  title: z.string().min(1).max(200),
  body: z.string().max(20_000),
  folder: z.string().max(200).optional(),
  linkTo: z.array(z.object({ cardId: z.number().int().positive(), kind, label: z.string().max(200).optional() })).max(20).optional(),
}
const findShape = { query: z.string().max(200).optional() }
const linkShape = { sourceId: z.number().int().positive(), targetId: z.number().int().positive(), kind, label: z.string().max(200).optional() }

type Spec<S extends z.ZodRawShape> = {
  name: string
  description: string
  shape: S
  /** Runs the tool; the text is what the agent reads. */
  run(tools: CardTools, args: z.infer<z.ZodObject<S>>): Promise<string>
}

const spec = <S extends z.ZodRawShape>(s: Spec<S>) => s

export const CARD_TOOL_SPECS = [
  spec({
    name: 'record_card',
    description:
      'Record a glossary card for a project term or resource (title = noun phrase, body = what it is and how it is understood here). Never for actions, progress or results. Optionally link it to existing cards (by number).',
    shape: recordShape,
    run: async (tools, args) => `Recorded card c${await tools.recordCard(args)}`,
  }),
  spec({
    name: 'find_cards',
    description:
      'Search the PromptSys card library by text (title or body); without a query, list the cards of this project with their folders. Only needed for the number of a card or the existing folders: record_card itself never duplicates a title.',
    shape: findShape,
    run: (tools, args) => tools.findCards(args),
  }),
  spec({
    name: 'link_cards',
    description: 'Link two existing cards (by number).',
    shape: linkShape,
    run: async (tools, args) => {
      await tools.linkCards(args)
      return `Linked c${args.sourceId} and c${args.targetId}`
    },
  }),
] as const

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const text = (value: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) })

/** Validates the arguments and runs the tool; errors (also invalid arguments) come back as an error result, not a throw. */
export async function callCardTool(tools: CardTools, name: string, args: unknown): Promise<ToolResult> {
  const found = CARD_TOOL_SPECS.find((s) => s.name === name)
  if (!found) return text(`Unknown tool ${name}`, true)
  const parsed = z.object(found.shape).safeParse(args ?? {})
  if (!parsed.success) return text(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, true)
  try {
    // The spec and its parsed arguments belong together; TypeScript cannot follow that through the union.
    return text(await (found.run as (t: CardTools, a: unknown) => Promise<string>)(tools, parsed.data))
  } catch (err) {
    return text(err instanceof Error ? err.message : String(err), true)
  }
}

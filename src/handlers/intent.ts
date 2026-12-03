import { createHash } from 'node:crypto'
import { z } from 'zod'
import { check, type Item, LIMIT, type Line } from '../domain/guardrail'
import type { Intent } from '../domain/intent'
import { toDecimalString } from '../domain/money'
import { signToken } from '../domain/token'
import { env, secret } from '../lib/config'
import { getIntent, nowSeconds, putIntent, transition } from '../lib/store'

const KEEP_SECONDS = 30 * 86_400 // how long an order row lives
const Owner = z.string().min(1).max(128)
const Request = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    owner: Owner,
    items: z.array(z.object({ sku: z.string(), quantity: z.number() })).max(50),
    idempotencyKey: z.string().min(8).max(128),
    budget: z.number().int().positive().optional(), // cents: the customer's own cap, as their agent understood it
    replaces: z.string().max(64).optional(), // the order this one takes the place of
    limit: z.number().int().positive().optional(), // cents: an entrance's own, lower order limit
  }),
  z.object({ action: z.enum(['status', 'withdraw']), owner: Owner, intentId: z.string() }),
])

// What the caller sees of an intent: amounts as decimal strings, and no payment URL.
const view = (intent: Intent) => ({
  ok: true as const,
  intentId: intent.intentId,
  status: intent.status,
  lines: intent.lines.map((line) => ({
    sku: line.sku, name: line.name, quantity: line.quantity,
    unitPrice: toDecimalString(line.unitPrice), amount: toDecimalString(line.amount),
  })),
  total: toDecimalString(intent.amount),
  currency: intent.currency,
})
export type IntentReply =
  | (ReturnType<typeof view> & { approvalUrl?: string })
  | { ok: false; code: string; sku?: string; total?: string }

// check() puts lines in catalog order, so two requests for the same cart compare equal line by line.
const sameCart = (a: Item[], b: Line[]): boolean =>
  a.length === b.length && a.every((item, i) => item.sku === b[i]?.sku && item.quantity === b[i]?.quantity)

// The agent's backend. Not public: its two callers, chat and gateway, reach it with IAM (lambda:InvokeFunction).
// Each caller names itself as the owner. Neither takes that name from a model or a browser.
// approvalUrl opens the human's page. chat gives it to the browser and never to the model;
// an outside agent gets it to pass on to its human (see gateway.ts).
export const handler = async (event: unknown): Promise<IntentReply> => {
  const request = Request.safeParse(event)
  if (!request.success) return { ok: false, code: 'BAD_REQUEST' }
  const { owner } = request.data

  if (request.data.action !== 'create') {
    const { action, intentId } = request.data
    // Withdraw works on CREATED only (the condition is in the write). An approved order cannot be taken back from here.
    if (action === 'withdraw') await transition(intentId, 'WITHDRAWN', {}, owner)
    const intent = await getIntent(intentId)
    return intent?.owner === owner ? view(intent) : { ok: false, code: 'NOT_FOUND' } // another owner's order looks missing
  }

  const { items, idempotencyKey, budget, replaces, limit } = request.data
  const verdict = check(items, Math.min(limit ?? LIMIT, LIMIT)) // an entrance can lower the limit, never raise it
  if (!verdict.ok) return verdict
  // Arithmetic is not left to the model: an order over the customer's cap is refused here, before it exists.
  const { quote } = verdict
  if (budget !== undefined && quote.amount > budget) {
    return { ok: false, code: 'OVER_BUDGET', total: toDecimalString(quote.amount) }
  }

  // Same key -> same id -> the conditional put below refuses a second intent. A retried call cannot buy twice.
  // The owner is part of the id: a key one entrance guessed or reused cannot reach another entrance's order.
  const intentId = `in_${createHash('sha256').update(`${owner}:${idempotencyKey}`).digest('hex').slice(0, 20)}`
  const now = nowSeconds()
  const fresh: Intent = {
    ...quote, intentId, owner, status: 'CREATED', createdAt: now, updatedAt: now, deleteAfter: now + KEEP_SECONDS,
  }
  const intent = (await putIntent(fresh)) ? fresh : await getIntent(intentId)
  if (!intent || !sameCart(intent.lines, quote.lines)) return { ok: false, code: 'IDEMPOTENCY_CONFLICT' }

  // The old order's approval link stops working. If it was approved a moment ago, the write is refused
  // and both orders stand.
  if (replaces && replaces !== intentId) await transition(replaces, 'WITHDRAWN', {}, owner)
  if (intent.status !== 'CREATED') return view(intent)
  const token = signToken(await secret('APPROVAL_SECRET_PARAM'), intentId, now)
  return { ...view(intent), approvalUrl: `${env('APPROVAL_URL')}a/${token}` }
}

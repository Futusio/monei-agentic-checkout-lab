import { createHash } from 'node:crypto'
import { z } from 'zod'
import { check, type Item, type Line } from '../domain/guardrail'
import type { Intent } from '../domain/intent'
import { toDecimalString } from '../domain/money'
import { signToken } from '../domain/token'
import { env, secret } from '../lib/config'
import { getIntent, nowSeconds, putIntent } from '../lib/store'

const Request = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    items: z.array(z.object({ sku: z.string(), quantity: z.number() })).max(50),
    idempotencyKey: z.string().min(8).max(128),
  }),
  z.object({ action: z.literal('status'), intentId: z.string() }),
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
export type IntentReply = (ReturnType<typeof view> & { approvalUrl?: string }) | { ok: false; code: string; sku?: string }

// check() puts lines in catalog order, so two requests for the same cart compare equal line by line.
const sameCart = (a: Item[], b: Line[]): boolean =>
  a.length === b.length && a.every((item, i) => item.sku === b[i]?.sku && item.quantity === b[i]?.quantity)

// The agent's backend. Not public: the host calls it with IAM (lambda:InvokeFunction).
// approvalUrl is for the host to show to the human. The host must not pass it to the model.
export const handler = async (event: unknown): Promise<IntentReply> => {
  const request = Request.safeParse(event)
  if (!request.success) return { ok: false, code: 'BAD_REQUEST' }

  if (request.data.action === 'status') {
    const intent = await getIntent(request.data.intentId)
    return intent ? view(intent) : { ok: false, code: 'NOT_FOUND' }
  }

  const { items, idempotencyKey } = request.data
  const verdict = check(items)
  if (!verdict.ok) return verdict

  // Same key -> same id -> the conditional put below refuses a second intent. A retried call cannot buy twice.
  const intentId = `in_${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 20)}`
  const now = nowSeconds()
  const fresh: Intent = { ...verdict.quote, intentId, status: 'CREATED', createdAt: now, updatedAt: now }
  const intent = (await putIntent(fresh)) ? fresh : await getIntent(intentId)
  if (!intent || !sameCart(intent.lines, verdict.quote.lines)) return { ok: false, code: 'IDEMPOTENCY_CONFLICT' }

  if (intent.status !== 'CREATED') return view(intent)
  const token = signToken(await secret('APPROVAL_SECRET_PARAM'), intentId, now)
  return { ...view(intent), approvalUrl: `${env('APPROVAL_URL')}a/${token}` }
}

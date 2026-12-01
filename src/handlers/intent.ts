import { createHash } from 'node:crypto'
import { z } from 'zod'
import { check } from '../domain/guardrail'
import type { Intent } from '../domain/intent'
import { toDecimalString } from '../domain/money'
import { signToken } from '../domain/token'
import { env, secret } from '../lib/config'
import { getIntent, nowSeconds, putIntent } from '../lib/store'

const Request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), sku: z.string(), quantity: z.number(), idempotencyKey: z.string().min(8).max(128) }),
  z.object({ action: z.literal('status'), intentId: z.string() }),
])

const view = (intent: Intent) => ({
  ok: true as const,
  intentId: intent.intentId,
  status: intent.status,
  description: intent.description,
  total: `${toDecimalString(intent.amount)} ${intent.currency}`,
})

// The agent's backend. Not public: the host calls it with IAM (lambda:InvokeFunction).
// approvalUrl is for the host to show to the human. The host must not pass it to the model.
export const handler = async (event: unknown) => {
  const request = Request.safeParse(event)
  if (!request.success) return { ok: false as const, code: 'BAD_REQUEST' }

  if (request.data.action === 'status') {
    const intent = await getIntent(request.data.intentId)
    return intent ? view(intent) : { ok: false as const, code: 'NOT_FOUND' }
  }

  const { sku, quantity, idempotencyKey } = request.data
  const verdict = check(sku, quantity)
  if (!verdict.ok) return verdict

  // Same key -> same id -> the conditional put below refuses a second intent. A retried call cannot buy twice.
  const intentId = `in_${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 20)}`
  const now = nowSeconds()
  const fresh: Intent = { ...verdict.quote, intentId, status: 'CREATED', createdAt: now, updatedAt: now }
  const intent = (await putIntent(fresh)) ? fresh : await getIntent(intentId)
  if (!intent || intent.sku !== sku || intent.quantity !== quantity) return { ok: false as const, code: 'IDEMPOTENCY_CONFLICT' }

  if (intent.status !== 'CREATED') return view(intent)
  const token = signToken(await secret('APPROVAL_SECRET_PARAM'), intentId, now)
  return { ...view(intent), approvalUrl: `${env('APPROVAL_URL')}a/${token}` }
}

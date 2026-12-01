import { createHash, timingSafeEqual } from 'node:crypto'
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda'
import { z } from 'zod'
import { converse } from '../domain/agent'
import { catalog, CURRENCY } from '../domain/catalog'
import { LIMIT, MAX_QUANTITY } from '../domain/guardrail'
import { toDecimalString } from '../domain/money'
import { backend } from '../lib/backend'
import { secret } from '../lib/config'
import { ask } from '../lib/model'
import { withinBudget } from '../lib/usage'

const ChatRequest = z.object({
  requestId: z.uuid(),
  intentId: z.string().max(64).optional(),
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(2000) })).min(1).max(40)
    .refine((turns) => turns[0]?.role === 'user' && turns.at(-1)?.role === 'user'),
})
const StatusRequest = z.object({ intentId: z.string().max(64) })

const SHOP = {
  currency: CURRENCY,
  limit: toDecimalString(LIMIT),
  maxQuantity: MAX_QUANTITY,
  products: [...catalog].map(([sku, product]) => ({ sku, name: product.name, price: toDecimalString(product.price) })),
}

const json = (statusCode: number, body: unknown): APIGatewayProxyResultV2 =>
  ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) })

// Hashing first gives timingSafeEqual two buffers of the same length, whatever the caller sent.
const digest = (text: string): Buffer => createHash('sha256').update(text).digest()
const allowed = async (code: string | undefined): Promise<boolean> =>
  code !== undefined && timingSafeEqual(digest(code), digest(await secret('ACCESS_CODE_PARAM')))

const body = (event: APIGatewayProxyEventV2): unknown => {
  try {
    return JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? ''))
  } catch {
    return undefined
  }
}

// The shop page's backend. Public URL, called by the browser. It is the agent's host:
// it talks to the model, calls the intent Lambda for it, and hands the approval link to the browser, not to the model.
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const route = `${event.requestContext.http.method} ${event.rawPath}`
  if (route === 'GET /catalog') return json(200, SHOP)

  // Everything below can cost money or read an order, so the access code is checked before anything else runs.
  if (!(await allowed(event.headers['x-demo-code']))) return json(401, { error: 'ACCESS_CODE_REQUIRED' })

  try {
    if (route === 'POST /status') {
      const request = StatusRequest.safeParse(body(event))
      if (!request.success) return json(400, { error: 'BAD_REQUEST' })
      return json(200, await backend({ action: 'status', intentId: request.data.intentId })) // never carries a link
    }

    if (route === 'POST /chat') {
      const request = ChatRequest.safeParse(body(event))
      if (!request.success) return json(400, { error: 'BAD_REQUEST' })
      if (!(await withinBudget())) return json(429, { error: 'DAILY_LIMIT' }) // counted after validation: junk costs nothing
      const { requestId, intentId, messages } = request.data
      const outcome = await converse(ask, backend, { turns: messages, requestId, intentId })
      console.log(JSON.stringify({ msg: 'chat', requestId, turns: messages.length, intentId: outcome.order?.intentId }))
      return json(200, outcome)
    }
  } catch (error) {
    // The model or the intent function failed. The browser gets no details: an error text may quote a request.
    console.error(JSON.stringify({ msg: 'chat failed', route, error: String(error) }))
    return json(502, { error: 'UNAVAILABLE' })
  }

  return json(404, { error: 'NOT_FOUND' })
}

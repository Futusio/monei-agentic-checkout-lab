import { createHash, timingSafeEqual } from 'node:crypto'
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda'
import { z } from 'zod'
import { converse } from '../domain/agent'
import type { Backend } from '../domain/agent'
import { SHOP } from '../domain/guardrail'
import { backend } from '../lib/backend'
import { secret } from '../lib/config'
import { ask } from '../lib/model'
import { withinBudget } from '../lib/usage'

const ChatRequest = z.object({
  requestId: z.uuid(),
  intentId: z.string().max(64).optional(),
  // Text turns only: a browser cannot hand us a tool call or a tool result.
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(2000) }))
    .min(1).max(40)
    .refine((turns) => turns[0]?.role === 'user' && turns.at(-1)?.role === 'user'),
})
// A customer may paste a card number into the chat. Payment happens on MONEI's page, so the model never needs one:
// any run of 13 to 19 digits is cut out before the text leaves this function. Nothing else in a coffee order is that long.
const CARD = /\d(?:[ -]?\d){12,18}/g
export const withoutCards = (text: string): string => text.replace(CARD, '[card number removed]')

const StatusRequest = z.object({ intentId: z.string().max(64) })

// Every order made on the page belongs to the page. An order that came through the gateway is out of its reach.
const shop: Backend = (payload) => backend({ ...payload, owner: 'shop-page' })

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
      return json(200, await shop({ action: 'status', intentId: request.data.intentId })) // never carries a link
    }

    if (route === 'POST /chat') {
      const request = ChatRequest.safeParse(body(event))
      if (!request.success) return json(400, { error: 'BAD_REQUEST' })
      if (!(await withinBudget())) return json(429, { error: 'DAILY_LIMIT' }) // counted after validation: junk costs nothing
      const { requestId, intentId, messages } = request.data
      const turns = messages.map((turn) => ({ ...turn, text: withoutCards(turn.text) }))
      const outcome = await converse(ask, shop, { turns, requestId, intentId })
      // The log has ids and counts only, never the text of the conversation.
      console.log(JSON.stringify({ msg: 'chat', requestId, turns: turns.length, intentId: outcome.order?.intentId }))
      return json(200, outcome)
    }
  } catch (error) {
    // The model or the intent function failed. The browser gets no details: an error text may quote a request.
    console.error(JSON.stringify({ msg: 'chat failed', route, error: String(error) }))
    return json(502, { error: 'UNAVAILABLE' })
  }

  return json(404, { error: 'NOT_FOUND' })
}

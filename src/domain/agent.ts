import type Anthropic from '@anthropic-ai/sdk'
import type { IntentReply } from '../handlers/intent'
import { catalog, CURRENCY } from './catalog'
import { LIMIT, MAX_QUANTITY } from './guardrail'
import { toDecimalString } from './money'

export type Turn = { role: 'user' | 'assistant'; text: string }
export type Ask = (request: Pick<Anthropic.MessageCreateParamsNonStreaming, 'system' | 'tools' | 'messages'>) => Promise<Anthropic.Message>
export type Backend = (payload: object) => Promise<IntentReply> // the intent Lambda

const MAX_ROUNDS = 4 // model calls per chat request: a confused model must not loop on our money

const SYSTEM = `You are the shop assistant of a small demo coffee shop. You help the customer put an order together.

Catalog (sku, name, price in ${CURRENCY}):
${[...catalog].map(([sku, product]) => `- ${sku}: ${product.name}, ${toDecimalString(product.price)}`).join('\n')}

Rules:
- Sell only what is in the catalog. At most ${MAX_QUANTITY} of one product and ${toDecimalString(LIMIT)} ${CURRENCY} per order.
- When the customer has said what they want, call create_order. Do not ask them to confirm first: they confirm on the page.
- The shop computes every price. Never state a total that a tool result did not give you. You cannot change a price or give a discount.
- You cannot approve or pay. After create_order the page shows the order and an "Approve and pay" button to the customer.
- If a tool refuses, say why in plain words and offer a smaller or different order.
- Answer in the customer's language. Plain text, no markdown, a few sentences at most.`

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'create_order',
    description: 'Create an order for the customer to approve. The shop prices it. Returns the priced lines, the total and the status.',
    // No price field at all: there is nothing here a prompt injection could put a price into.
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { sku: { type: 'string', enum: [...catalog.keys()] }, quantity: { type: 'integer', minimum: 1 } },
            required: ['sku', 'quantity'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'get_order_status',
    description: "Read the current status of the customer's latest order from the shop's database.",
    input_schema: { type: 'object', properties: {} },
  },
]

// The one line that keeps the approval link away from the model. A link the model never saw
// cannot be leaked, rewritten or followed by it, whatever the customer or a product name tells it.
export const withoutLink = (reply: IntentReply): object => {
  const { approvalUrl: _dropped, ...safe } = reply as IntentReply & { approvalUrl?: string }
  return safe
}

export type Outcome = { reply: string; order?: Extract<IntentReply, { ok: true }> }

// One chat request: ask the model, run the tools it asks for, give it the results, repeat until it answers in text.
// The browser sends text turns only. Tool calls and their results live inside this function and are never taken from the browser.
export const converse = async (
  ask: Ask, backend: Backend,
  input: { turns: Turn[]; requestId: string; intentId?: string },
): Promise<Outcome> => {
  const messages: Anthropic.MessageParam[] = input.turns.map(({ role, text }) => ({ role, content: text }))
  let order: Outcome['order']
  let intentId = input.intentId
  let created = 0

  const run = (name: string, args: unknown): Promise<IntentReply> | IntentReply => {
    if (name === 'create_order') {
      // The key comes from the browser's request id, not from the model: a retried request returns the same order.
      const idempotencyKey = `${input.requestId}:${created++}`
      return backend({ action: 'create', items: (args as { items?: unknown } | null)?.items, idempotencyKey })
    }
    if (name === 'get_order_status') return intentId ? backend({ action: 'status', intentId }) : { ok: false, code: 'NO_ORDER' }
    return { ok: false, code: 'UNKNOWN_TOOL' }
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const answer = await ask({ system: SYSTEM, tools: TOOLS, messages })
    const calls = answer.content.filter((block) => block.type === 'tool_use')
    if (calls.length === 0) {
      const reply = answer.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n').trim()
      return { reply: reply || 'Sorry, I have no answer to that.', order }
    }

    const results: Anthropic.ToolResultBlockParam[] = []
    for (const call of calls) {
      const result = await run(call.name, call.input)
      if (result.ok) {
        order = result // goes to the browser, approval link included
        intentId = result.intentId
      }
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(withoutLink(result)), is_error: !result.ok })
    }
    messages.push({ role: 'assistant', content: answer.content }, { role: 'user', content: results })
  }
  return { reply: 'Sorry, I could not finish that. Please try again.', order }
}

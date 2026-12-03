import type Anthropic from '@anthropic-ai/sdk'
import type { IntentReply } from '../handlers/intent'
import { catalog, CURRENCY } from './catalog'
import { LIMIT, MAX_QUANTITY } from './guardrail'
import { toDecimalString } from './money'

export type Turn = { role: 'user' | 'assistant'; text: string }
type Order = Extract<IntentReply, { ok: true }>
export type Outcome = { reply: string; order?: Order }

// The two things the loop talks to. Both are passed in, so the tests can script them.
export type Ask = (
  request: Pick<Anthropic.MessageCreateParamsNonStreaming, 'system' | 'tools' | 'messages'>,
) => Promise<Anthropic.Message>
export type Backend = (payload: object) => Promise<IntentReply> // the intent Lambda

const MAX_ROUNDS = 4 // model calls per chat request: a confused model must not loop on our money

const RULES = `You are the shop assistant of a small demo coffee shop.
The customer has no cart buttons: you are the only way to order.

Catalog (sku, name, price in ${CURRENCY}):
${[...catalog].map(([sku, product]) => `- ${sku}: ${product.name}, ${toDecimalString(product.price)}`).join('\n')}

Ordering:
- Sell only what is in the catalog. At most ${MAX_QUANTITY} of one product and ${toDecimalString(LIMIT)} ${CURRENCY} per order.
- If the customer names products, order them. If they describe a need or a budget, choose the products yourself.
- Call create_order right away. Do not ask them to confirm first: they review the order on the page.
  Say in one sentence what you chose and why.
- If the customer wants nothing after all, call clear_order.

Budget:
- If the customer gave a budget, pass it as budget_cents on every create_order, until they change it.
- If the shop answers OVER_BUDGET, call create_order again with fewer items before you reply.
  Never leave the customer with an order over their budget.
- If the customer lowers the budget below the order on the page, replace the order at once with one that fits
  and say what you took out. Do not ask which option they prefer first: they can ask for a change after.

What you cannot do:
- Never ask for card numbers, phone numbers or other personal data. The customer pays on the payment provider's page.
- The shop computes every price. Never state a total that a tool result did not give you.
  You cannot change a price or give a discount.
- You cannot approve or pay. After create_order the page shows the order and an "Approve and pay" button
  to the customer.
- If a tool refuses, say why in plain words, with the limit that was hit, and offer a smaller or different order.

Answer in the customer's language. Plain text, no markdown, a few sentences at most.`

// The browser sends text turns only, so the model cannot see what it ordered a message ago.
// The shop tells it, from the database: names and statuses here are ours, not the customer's text.
const onPage = (order: Order): string => `

The order on the customer's page now, status ${order.status}:
${order.lines.map((line) => `- ${line.quantity} x ${line.sku}`).join('\n')}
${order.status === 'CREATED'
    ? 'create_order replaces it. To change it, send the full list: what stays and what is new. clear_order removes it.'
    : 'It is past approval and cannot be changed or cleared. create_order starts a separate order.'}`

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'create_order',
    description: 'Put an order on the page for the customer to approve. It replaces an order that is not approved yet. '
      + 'The shop prices it. Returns the priced lines, the total and the status.',
    // No price field at all: there is nothing here a prompt injection could put a price into.
    // budget_cents can only make the shop refuse an order. It cannot make one cheaper.
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sku: { type: 'string', enum: [...catalog.keys()] },
              quantity: { type: 'integer', minimum: 1 },
            },
            required: ['sku', 'quantity'],
          },
        },
        budget_cents: {
          type: 'integer',
          minimum: 1,
          description: 'The budget the customer stated, in cents. The shop refuses an order that costs more.',
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'clear_order',
    description: 'Remove the order from the page. Works only while nobody has approved it.',
    input_schema: { type: 'object', properties: {} },
  },
]

// The one line that keeps the approval link away from the model. A link the model never saw
// cannot be leaked, rewritten or followed by it, whatever the customer or a product name tells it.
export const withoutLink = (reply: IntentReply): object => {
  const { approvalUrl: _dropped, ...safe } = reply as IntentReply & { approvalUrl?: string }
  return safe
}

// One chat request: ask the model, run the tools it asks for, give it the results, repeat until it answers in text.
// The browser sends text turns only. Tool calls and their results live inside this function
// and are never taken from the browser.
export const converse = async (
  ask: Ask,
  backend: Backend,
  input: { turns: Turn[]; requestId: string; intentId?: string },
): Promise<Outcome> => {
  // What is on the page is read from the shop by id. A withdrawn order is not on the page any more.
  const current = input.intentId ? await backend({ action: 'status', intentId: input.intentId }) : undefined
  const shown = current?.ok && current.status !== 'WITHDRAWN' ? current : undefined
  const system = shown ? RULES + onPage(shown) : RULES
  const messages: Anthropic.MessageParam[] = input.turns.map(({ role, text }) => ({ role, content: text }))

  let onPageId = shown?.intentId // the order that create_order replaces and clear_order removes
  let order: Order | undefined // the last order a tool returned: what the browser will show
  let created = 0

  const run = async (name: string, args: unknown): Promise<IntentReply> => {
    if (name === 'create_order') {
      const { items, budget_cents: budget } = (args ?? {}) as { items?: unknown; budget_cents?: unknown }
      // The key comes from the browser's request id, not from the model: a retried request returns the same order.
      const idempotencyKey = `${input.requestId}:${created++}`
      return backend({ action: 'create', items, budget, replaces: onPageId, idempotencyKey })
    }
    if (name === 'clear_order') {
      // Which order to clear is the page's knowledge, not the model's: it cannot name somebody else's order.
      return onPageId ? backend({ action: 'withdraw', intentId: onPageId }) : { ok: false, code: 'NO_ORDER' }
    }
    return { ok: false, code: 'UNKNOWN_TOOL' }
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const answer = await ask({ system, tools: TOOLS, messages })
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
        onPageId = result.intentId
      }
      const content = JSON.stringify(withoutLink(result)) // goes to the model, link removed
      results.push({ type: 'tool_result', tool_use_id: call.id, content, is_error: !result.ok })
    }
    messages.push({ role: 'assistant', content: answer.content }, { role: 'user', content: results })
  }
  return { reply: 'Sorry, I could not finish that. Please try again.', order }
}

import { randomUUID } from 'node:crypto'
import type { Context } from 'aws-lambda'
import { SHOP } from '../domain/guardrail'
import { toDecimalString } from '../domain/money'
import { backend } from '../lib/backend'
import { withinBudget } from '../lib/usage'

// Anyone who has the gateway URL can call these tools, so this entrance is tighter than the shop page.
export const ORDER_LIMIT = 2000 // cents per order (the shop page allows 150.00)
export const DAILY_ORDERS = 20 // create_order calls per UTC day, for all outside agents together
// Terraform holds the third limit: at most 2 copies of this function run at once.

// Tool an outside agent calls -> action of the intent function.
const ACTIONS = new Map([['create_order', 'create'], ['get_order', 'status'], ['cancel_order', 'withdraw']])

// What AgentCore Gateway says about the call. It arrives in the Lambda client context, not in the event.
type Meta = { bedrockAgentCoreToolName?: string; bedrockAgentCoreGatewayId?: string }

// The entrance for agents the shop does not host. AgentCore Gateway speaks MCP to the agent and invokes this function.
// The gateway is public and does not say who is calling. The event is the tool's arguments, as the model wrote them.
// This agent runs somewhere else, so the approval link goes to it: it is the only road to its human.
// The link cannot change the order, and money moves only after the payer confirms with their bank on MONEI's page.
export const handler = async (event: unknown, context: Context): Promise<unknown> => {
  const meta = (context.clientContext as { custom?: Meta } | undefined)?.custom
  const tool = meta?.bedrockAgentCoreToolName?.split('___').pop() // the gateway sends "<target>___<tool>"
  if (tool === 'list_products') return { ...SHOP, limit: toDecimalString(ORDER_LIMIT) }

  const action = tool && ACTIONS.get(tool)
  if (!action || !meta?.bedrockAgentCoreGatewayId) return { ok: false, code: 'UNKNOWN_TOOL' }
  if (action === 'create' && !(await withinBudget(DAILY_ORDERS, 'gateway-orders:'))) return { ok: false, code: 'DAILY_LIMIT' }

  // The order id is derived from a key made here, not by the model: nobody can guess it. With no caller identity,
  // knowing the id is what lets an agent read or cancel an order. A repeated call makes a second unpaid order.
  const fixed = action === 'create' ? { limit: ORDER_LIMIT, idempotencyKey: randomUUID() } : {}
  // Written last: an "owner", "action" or "limit" among the model's arguments is overwritten.
  const owner = `gateway:${meta.bedrockAgentCoreGatewayId}`
  const reply = await backend({ ...(event as object), ...fixed, action, owner })
  console.log(JSON.stringify({ msg: 'gateway', tool, ok: reply.ok, intentId: reply.ok ? reply.intentId : undefined }))
  return reply
}

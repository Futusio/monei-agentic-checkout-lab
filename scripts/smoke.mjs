// Smoke test against the deployed stack: everything up to the point where a human pays.
// Run after `terraform apply`. Needs AWS credentials that may invoke the intent function.
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'

const out = JSON.parse(execSync('terraform -chdir=infra output -json', { encoding: 'utf8' }))
const lambda = new LambdaClient({})

// Every entrance names itself as the owner of its orders. This script is one more entrance.
const agent = async (payload) => {
  const call = { ...payload, owner: 'smoke' }
  const res = await lambda.send(new InvokeCommand({ FunctionName: out.intent_function.value, Payload: JSON.stringify(call) }))
  return JSON.parse(Buffer.from(res.Payload).toString())
}
const step = (name) => console.log(`ok  ${name}`)

const idempotencyKey = `smoke-${Date.now()}`
const order = { action: 'create', items: [{ sku: 'drip-bag', quantity: 3 }, { sku: 'cookie', quantity: 2 }], idempotencyKey }

const created = await agent(order)
assert.equal(created.status, 'CREATED')
assert.equal(created.total, '3.90')
assert.deepEqual(created.lines.map((line) => line.amount), ['2.70', '1.20'])
step('agent creates an intent; the shop prices each line')

assert.equal((await agent(order)).intentId, created.intentId)
assert.equal((await agent({ ...order, items: [{ sku: 'drip-bag', quantity: 4 }] })).code, 'IDEMPOTENCY_CONFLICT')
step('a retried call returns the same intent; the same key with another order is refused')

const refused = async (items, suffix) => (await agent({ ...order, items, idempotencyKey: `${idempotencyKey}-${suffix}` })).code
assert.equal(await refused([{ sku: 'drip-bag', quantity: 500 }], 'big'), 'BAD_QUANTITY')
assert.equal(await refused([{ sku: 'constructor', quantity: 1 }], 'sku'), 'UNKNOWN_SKU')
assert.equal(await refused([{ sku: 'kettle', quantity: 4 }], 'limit'), 'OVER_LIMIT')
assert.equal(await refused([], 'empty'), 'EMPTY_CART')
step('guardrail refuses a bad quantity, an unknown product, an order over the limit and an empty cart')

const page = await fetch(created.approvalUrl)
assert.equal(page.status, 200)
assert.match(await page.text(), /Approve and pay/)
assert.equal((await agent({ action: 'status', intentId: created.intentId })).status, 'CREATED')
step('opening the approval link shows the order and changes nothing')

assert.equal((await fetch(`${created.approvalUrl}x`)).status, 403)
step('a tampered approval link is refused')

const approved = await fetch(created.approvalUrl, { method: 'POST', redirect: 'manual' })
assert.equal(approved.status, 303)
assert.match(approved.headers.get('location'), /^https:\/\/secure\.monei\.com\/payments\//)
step('Approve creates a MONEI payment and redirects the human to it')

const again = await fetch(created.approvalUrl, { method: 'POST', redirect: 'manual' })
assert.equal(again.status, 303)
assert.equal(again.headers.get('location'), new URL(created.approvalUrl).pathname)
assert.ok((await (await fetch(created.approvalUrl)).text()).includes(`href="${approved.headers.get('location')}"`))
const status = await agent({ action: 'status', intentId: created.intentId })
assert.equal(status.status, 'INITIATED')
assert.equal(JSON.stringify(status).includes('secure.monei.com'), false)
step('a second Approve creates nothing and lands on a page linking to the same payment; the agent never sees that link')

const forged = await fetch(out.webhook_url.value, {
  method: 'POST',
  headers: { 'monei-signature': 't=1,v1=00' },
  body: JSON.stringify({ id: 'x', orderId: created.intentId, status: 'SUCCEEDED', amount: 390, currency: 'EUR' }),
})
assert.equal(forged.status, 401)
assert.equal((await agent({ action: 'status', intentId: created.intentId })).status, 'INITIATED')
step('a webhook with a forged signature is refused and changes nothing')

const chat = out.chat_url.value
assert.equal((await (await fetch(`${chat}catalog`)).json()).products.length, 15)
for (const path of ['chat', 'status']) {
  const anonymous = await fetch(`${chat}${path}`, { method: 'POST', body: JSON.stringify({ intentId: created.intentId }) })
  assert.equal(anonymous.status, 401)
}
step('the shop page backend serves the catalog to anyone, and neither chats nor reads an order without the access code')

// --- The entrance for outside agents: MCP over AgentCore Gateway. It is public, so nothing below is signed.
// Each run spends 3 of the entrance's 20 order calls a day.
const mcp = (method, params) => fetch(out.gateway_url.value, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
})
const tool = async (name, args) => {
  const reply = await (await mcp('tools/call', { name: `shop___${name}`, arguments: args })).json()
  return JSON.parse(reply.result.content[0].text)
}

const { tools } = (await (await mcp('tools/list')).json()).result
assert.deepEqual(tools.map((t) => t.name).sort(), ['cancel_order', 'create_order', 'get_order', 'list_products'].map((t) => `shop___${t}`))
assert.equal(/"(price|idempotencyKey|owner|limit)":/.test(JSON.stringify(tools)), false)
step('the gateway lists four tools to a caller with no credentials; none takes a price, a limit, an owner or an idempotency key')

assert.equal((await tool('list_products', {})).limit, '20.00')
assert.equal((await tool('create_order', { items: [{ sku: 'kettle', quantity: 1 }], limit: 15000 })).code, 'OVER_LIMIT')
step('the public entrance has its own order limit, 20.00 EUR, and the caller cannot raise it')

const cookies = { items: [{ sku: 'cookie', quantity: 2 }], idempotencyKey }
const outside = await tool('create_order', cookies)
const second = await tool('create_order', cookies)
assert.equal(outside.total, '1.20')
assert.match(outside.approvalUrl, /\/a\/in_/)
assert.equal(new Set([created.intentId, outside.intentId, second.intentId]).size, 3)
step('an outside agent orders through the gateway; the shop makes the order id, so a key the caller sends is ignored')

assert.equal((await agent({ action: 'status', intentId: outside.intentId })).code, 'NOT_FOUND')
assert.equal((await tool('get_order', { intentId: created.intentId })).code, 'NOT_FOUND')
assert.equal((await tool('cancel_order', { intentId: created.intentId })).code, 'NOT_FOUND')
assert.equal((await agent({ action: 'status', intentId: created.intentId })).status, 'INITIATED')
step('neither entrance can read or cancel the other\'s order')

assert.equal((await tool('cancel_order', { intentId: outside.intentId })).status, 'WITHDRAWN')
assert.equal((await tool('cancel_order', { intentId: second.intentId })).status, 'WITHDRAWN')
assert.match(await (await fetch(outside.approvalUrl)).text(), /replaced or removed/)
step('the outside agent cancels its own orders, and their approval links stop working')

console.log(`\nTo finish by hand: open ${approved.headers.get('location')}`)
console.log('Pay with MONEI\'s test card 4444 4444 4444 4422 (12/34, 123). The intent becomes CAPTURED within seconds.')

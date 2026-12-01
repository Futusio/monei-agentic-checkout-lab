// Smoke test against the deployed stack: everything up to the point where a human pays.
// Run after `terraform apply`. Needs AWS credentials that may invoke the intent function.
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'

const out = JSON.parse(execSync('terraform -chdir=infra output -json', { encoding: 'utf8' }))
const lambda = new LambdaClient({})

const agent = async (payload) => {
  const res = await lambda.send(new InvokeCommand({ FunctionName: out.intent_function.value, Payload: JSON.stringify(payload) }))
  return JSON.parse(Buffer.from(res.Payload).toString())
}
const step = (name) => console.log(`ok  ${name}`)

const idempotencyKey = `smoke-${Date.now()}`
const order = { action: 'create', sku: 'coffee-250g', quantity: 1, idempotencyKey }

const created = await agent(order)
assert.equal(created.status, 'CREATED')
assert.equal(created.total, '4.50 EUR')
step('agent creates an intent')

assert.equal((await agent(order)).intentId, created.intentId)
assert.equal((await agent({ ...order, quantity: 2 })).code, 'IDEMPOTENCY_CONFLICT')
step('a retried call returns the same intent; the same key with another order is refused')

assert.equal((await agent({ ...order, quantity: 500, idempotencyKey: `${idempotencyKey}-big` })).code, 'BAD_QUANTITY')
assert.equal((await agent({ ...order, sku: 'constructor', idempotencyKey: `${idempotencyKey}-sku` })).code, 'UNKNOWN_SKU')
step('guardrail refuses a bad quantity and an unknown product')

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
  body: JSON.stringify({ id: 'x', orderId: created.intentId, status: 'SUCCEEDED', amount: 450, currency: 'EUR' }),
})
assert.equal(forged.status, 401)
assert.equal((await agent({ action: 'status', intentId: created.intentId })).status, 'INITIATED')
step('a webhook with a forged signature is refused and changes nothing')

console.log(`\nTo finish by hand: open ${approved.headers.get('location')}`)
console.log('Pay with Bizum, phone +34500000000 (MONEI test mode). The intent becomes CAPTURED within seconds.')

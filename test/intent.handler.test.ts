import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { verifyToken } from '../src/domain/token'
import { handler } from '../src/handlers/intent'
import { APPROVAL_SECRET, conditionFailed, intent } from './helpers'

const db = mockClient(DynamoDBDocumentClient)
mockClient(SSMClient).on(GetParameterCommand).resolves({ Parameter: { Value: APPROVAL_SECRET } })
beforeEach(() => db.reset())

const cart = [{ sku: 'drip-bag', quantity: 5 }]
const owner = 'shop-page'
const create = (over = {}) => handler({ action: 'create', owner, items: cart, idempotencyKey: 'session-1-cart-a', ...over })

describe('intent handler', () => {
  it('stores a CREATED intent priced by the server and returns a signed approval link', async () => {
    db.on(PutCommand).resolves({})
    const result = await create()
    expect(result).toMatchObject({
      ok: true, status: 'CREATED', total: '4.50', currency: 'EUR',
      lines: [{ sku: 'drip-bag', name: 'Drip coffee bag', quantity: 5, unitPrice: '0.90', amount: '4.50' }],
    })
    const put = db.commandCalls(PutCommand)[0]?.args[0].input
    expect(put?.Item).toMatchObject({ status: 'CREATED', amount: 450, currency: 'EUR' })
    expect(put?.Item?.deleteAfter).toBe(put?.Item?.createdAt + 30 * 86_400) // the table's TTL attribute
    expect(put?.ConditionExpression).toBe('attribute_not_exists(intentId)')
    const token = ('approvalUrl' in result && result.approvalUrl?.replace('https://approval.test/a/', '')) || ''
    expect(verifyToken(APPROVAL_SECRET, token, put?.Item?.createdAt)).toEqual({ intentId: put?.Item?.intentId, expired: false })
  })

  it('ignores a price sent by the caller: only sku and quantity are read', async () => {
    db.on(PutCommand).resolves({})
    const priced = [{ sku: 'drip-bag', quantity: 5, price: 1, unitPrice: 1, amount: 1 }]
    expect(await create({ items: priced, amount: 1, currency: 'USD' })).toMatchObject({ total: '4.50', currency: 'EUR' })
    expect(db.commandCalls(PutCommand)[0]?.args[0].input.Item).toMatchObject({ amount: 450, lines: [{ unitPrice: 90, amount: 450 }] })
  })

  it.each([
    [{ items: [{ sku: 'kettle', quantity: 4 }] }, 'OVER_LIMIT'],
    [{ items: [{ sku: 'nope', quantity: 1 }] }, 'UNKNOWN_SKU'],
    [{ items: [] }, 'EMPTY_CART'],
    [{ items: [{ sku: 'drip-bag', quantity: '2' }] }, 'BAD_REQUEST'], // a string is not coerced into a number
    [{ items: 'drip-bag' }, 'BAD_REQUEST'],
    [{ idempotencyKey: undefined }, 'BAD_REQUEST'],
    [{ owner: undefined }, 'BAD_REQUEST'],
    [{ action: 'refund' }, 'BAD_REQUEST'],
  ])('refuses %j with %s and writes nothing', async (over, code) => {
    expect(await create(over)).toMatchObject({ ok: false, code })
    expect(db.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('refuses an order over the customer\'s budget before it exists, and says what it would cost', async () => {
    expect(await create({ budget: 449 })).toEqual({ ok: false, code: 'OVER_BUDGET', total: '4.50' })
    expect(db.commandCalls(PutCommand)).toHaveLength(0)
    db.on(PutCommand).resolves({})
    expect(await create({ budget: 450 })).toMatchObject({ ok: true, total: '4.50' })
    expect(await create({ budget: 4.5 })).toMatchObject({ ok: false, code: 'BAD_REQUEST' }) // cents are integers
  })

  it('applies an entrance\'s lower order limit, and does not let an entrance raise the shop\'s own', async () => {
    expect(await create({ limit: 449 })).toEqual({ ok: false, code: 'OVER_LIMIT' })
    expect(await create({ items: [{ sku: 'kettle', quantity: 4 }], limit: 100_000 })).toEqual({ ok: false, code: 'OVER_LIMIT' })
    expect(db.commandCalls(PutCommand)).toHaveLength(0)
    db.on(PutCommand).resolves({})
    expect(await create({ limit: 450 })).toMatchObject({ ok: true, total: '4.50' })
  })

  it('withdraws the order a new one replaces, with a write that only an unapproved order passes', async () => {
    db.on(PutCommand).resolves({})
    db.on(UpdateCommand).resolves({})
    expect(await create({ replaces: 'in_old' })).toMatchObject({ ok: true, status: 'CREATED' })
    const update = db.commandCalls(UpdateCommand)[0]?.args[0].input
    expect(update).toMatchObject({ Key: { intentId: 'in_old' }, ConditionExpression: '#status IN (:from0) AND #owner = :owner' })
    expect(update?.ExpressionAttributeValues).toMatchObject({ ':to': 'WITHDRAWN', ':from0': 'CREATED', ':owner': owner })
  })

  it('keeps both orders when the replaced one was approved a moment ago', async () => {
    db.on(PutCommand).resolves({})
    db.on(UpdateCommand).rejects(conditionFailed())
    expect(await create({ replaces: 'in_old' })).toMatchObject({ ok: true, status: 'CREATED' })
  })

  it('withdraw answers with the status the order really has', async () => {
    db.on(UpdateCommand).rejects(conditionFailed()) // it is already INITIATED: the write is refused
    db.on(GetCommand).resolves({ Item: intent('INITIATED') })
    expect(await handler({ action: 'withdraw', owner, intentId: 'in_1' })).toMatchObject({ ok: true, status: 'INITIATED' })
    expect(JSON.stringify(await handler({ action: 'withdraw', owner, intentId: 'in_1' }))).not.toMatch(/approvalUrl/)
  })

  it('the same cart in another order, or split across lines, is still the same cart', async () => {
    db.on(PutCommand).rejects(conditionFailed())
    db.on(GetCommand).resolves({ Item: intent('CREATED') })
    expect(await create({ items: [{ sku: 'drip-bag', quantity: 2 }, { sku: 'drip-bag', quantity: 3 }] })).toMatchObject({ ok: true, intentId: 'in_1' })
  })

  it('a retried call with the same key returns the same intent instead of creating a second one', async () => {
    db.on(PutCommand).resolvesOnce({}).rejects(conditionFailed())
    const first = await create()
    db.on(GetCommand).resolves({ Item: intent('CREATED', { intentId: first.ok ? first.intentId : '' }) })
    expect(await create()).toMatchObject({ intentId: first.ok && first.intentId, status: 'CREATED' })
  })

  it('refuses the same key for a different cart', async () => {
    db.on(PutCommand).rejects(conditionFailed())
    db.on(GetCommand).resolves({ Item: intent('CREATED') }) // the stored cart is 5 drip bags
    expect(await create({ items: [{ sku: 'drip-bag', quantity: 4 }] })).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' })
    expect(await create({ items: [...cart, { sku: 'cookie', quantity: 1 }] })).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' })
  })

  it('reports status without an approval link or a payment URL once the intent has moved on', async () => {
    db.on(GetCommand).resolves({ Item: intent('CAPTURED', { paymentId: 'pay_1', paymentUrl: 'https://secure.monei.com/payments/pay_1' }) })
    const status = await handler({ action: 'status', owner, intentId: 'in_1' })
    expect(status).toMatchObject({ ok: true, intentId: 'in_1', status: 'CAPTURED', total: '4.50', currency: 'EUR' })
    expect(JSON.stringify(status)).not.toMatch(/approvalUrl|secure\.monei\.com|pay_1/)
    db.on(GetCommand).resolves({})
    expect(await handler({ action: 'status', owner, intentId: 'in_404' })).toEqual({ ok: false, code: 'NOT_FOUND' })
  })

  it('hides an order from every entrance but the one it came through', async () => {
    const stranger = 'gateway:gw-1'
    db.on(GetCommand).resolves({ Item: intent('CREATED') }) // owned by the shop page
    db.on(UpdateCommand).rejects(conditionFailed()) // DynamoDB refuses: the owner in the condition does not match
    expect(await handler({ action: 'status', owner: stranger, intentId: 'in_1' })).toEqual({ ok: false, code: 'NOT_FOUND' })
    expect(await handler({ action: 'withdraw', owner: stranger, intentId: 'in_1' })).toEqual({ ok: false, code: 'NOT_FOUND' })
    const write = db.commandCalls(UpdateCommand)[0]?.args[0].input
    expect(write?.ConditionExpression).toBe('#status IN (:from0) AND #owner = :owner')
    expect(write?.ExpressionAttributeValues).toMatchObject({ ':owner': stranger })
  })

  it('gives two entrances that use the same key two different orders', async () => {
    db.on(PutCommand).resolves({})
    const [mine, theirs] = [await create(), await create({ owner: 'gateway:gw-1' })]
    expect(mine.ok && theirs.ok && mine.intentId !== theirs.intentId).toBe(true)
    expect(db.commandCalls(PutCommand)[1]?.args[0].input.Item).toMatchObject({ owner: 'gateway:gw-1' })
  })
})

import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { verifyToken } from '../src/domain/token'
import { handler } from '../src/handlers/intent'
import { APPROVAL_SECRET, conditionFailed, intent } from './helpers'

const db = mockClient(DynamoDBDocumentClient)
mockClient(SSMClient).on(GetParameterCommand).resolves({ Parameter: { Value: APPROVAL_SECRET } })
beforeEach(() => db.reset())

const create = (over = {}) => handler({ action: 'create', sku: 'coffee-250g', quantity: 1, idempotencyKey: 'session-1-cart-a', ...over })

describe('intent handler', () => {
  it('stores a CREATED intent priced by the server and returns a signed approval link', async () => {
    db.on(PutCommand).resolves({})
    const result = await create()
    expect(result).toMatchObject({ ok: true, status: 'CREATED', total: '4.50 EUR' })
    const put = db.commandCalls(PutCommand)[0]?.args[0].input
    expect(put?.Item).toMatchObject({ status: 'CREATED', amount: 450, currency: 'EUR' })
    expect(put?.ConditionExpression).toBe('attribute_not_exists(intentId)')
    const token = 'approvalUrl' in result ? result.approvalUrl.replace('https://approval.test/a/', '') : ''
    expect(verifyToken(APPROVAL_SECRET, token, put?.Item?.createdAt)).toEqual({ intentId: put?.Item?.intentId, expired: false })
  })

  it('ignores a price sent by the caller: only sku and quantity are read', async () => {
    db.on(PutCommand).resolves({})
    expect(await create({ amount: 1, price: 1, currency: 'USD' })).toMatchObject({ total: '4.50 EUR' })
  })

  it.each([
    [{ sku: 'hand-grinder' }, 'OVER_LIMIT'],
    [{ sku: 'nope' }, 'UNKNOWN_SKU'],
    [{ quantity: '2' }, 'BAD_REQUEST'], // a string is not coerced into a number
    [{ idempotencyKey: undefined }, 'BAD_REQUEST'],
    [{ action: 'refund' }, 'BAD_REQUEST'],
  ])('refuses %j with %s and writes nothing', async (over, code) => {
    expect(await create(over)).toEqual({ ok: false, code })
    expect(db.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('a retried call with the same key returns the same intent instead of creating a second one', async () => {
    db.on(PutCommand).resolvesOnce({}).rejects(conditionFailed())
    const first = await create()
    db.on(GetCommand).resolves({ Item: intent('CREATED', { intentId: first.ok ? first.intentId : '' }) })
    expect(await create()).toMatchObject({ intentId: first.ok && first.intentId, status: 'CREATED' })
  })

  it('refuses the same key for a different cart', async () => {
    db.on(PutCommand).rejects(conditionFailed())
    db.on(GetCommand).resolves({ Item: intent('CREATED', { quantity: 2 }) })
    expect(await create()).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' })
  })

  it('reports status without an approval link or a payment URL once the intent has moved on', async () => {
    db.on(GetCommand).resolves({ Item: intent('CAPTURED', { paymentId: 'pay_1', paymentUrl: 'https://secure.monei.com/payments/pay_1' }) })
    expect(await handler({ action: 'status', intentId: 'in_1' })).toEqual(
      { ok: true, intentId: 'in_1', status: 'CAPTURED', description: '1 x Specialty coffee 250 g', total: '4.50 EUR' })
    db.on(GetCommand).resolves({})
    expect(await handler({ action: 'status', intentId: 'in_404' })).toEqual({ ok: false, code: 'NOT_FOUND' })
  })
})

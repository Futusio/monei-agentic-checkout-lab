import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { Context } from 'aws-lambda'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { handler } from '../src/handlers/gateway'
import { conditionFailed, created } from './helpers'

const lambda = mockClient(LambdaClient)
const db = mockClient(DynamoDBDocumentClient)
beforeEach(() => {
  lambda.reset().on(InvokeCommand).resolves({ Payload: Buffer.from(JSON.stringify(created)) as never })
  db.reset().on(UpdateCommand).resolves({})
})

// What AgentCore Gateway puts in the Lambda client context: its own id and "<target>___<tool>".
const context = (custom: object) => ({ clientContext: { custom } }) as unknown as Context
const via = (tool: string) => context({ bedrockAgentCoreToolName: `shop___${tool}`, bedrockAgentCoreGatewayId: 'gw-1' })
const sent = (call = 0) => JSON.parse(lambda.commandCalls(InvokeCommand)[call]?.args[0].input.Payload as string)
const cart = { items: [{ sku: 'drip-bag', quantity: 5 }] }

describe('gateway handler', () => {
  it('lists the products with this entrance\'s own order limit, without touching the shop backend', async () => {
    expect(await handler({}, via('list_products'))).toMatchObject({ currency: 'EUR', limit: '20.00', maxQuantity: 20, note: expect.stringContaining('test mode') })
    expect(lambda.calls()).toHaveLength(0)
    expect(db.calls()).toHaveLength(0)
  })

  it('turns create_order into an intent owned by the gateway, with the lower limit and a key made here', async () => {
    expect(await handler(cart, via('create_order'))).toEqual(created) // approval link included: this agent passes it on
    expect(sent()).toEqual({ ...cart, action: 'create', owner: 'gateway:gw-1', limit: 2000, idempotencyKey: expect.any(String) })
    expect(sent().idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('makes a new key for every call, so an order id cannot be guessed or chosen by the model', async () => {
    await handler({ ...cart, idempotencyKey: 'order-0001' }, via('create_order'))
    await handler({ ...cart, idempotencyKey: 'order-0001' }, via('create_order'))
    expect(sent(0).idempotencyKey).not.toBe('order-0001')
    expect(sent(1).idempotencyKey).not.toBe(sent(0).idempotencyKey)
  })

  it('counts create_order against the entrance\'s daily budget in one conditional write', async () => {
    await handler(cart, via('create_order'))
    const write = db.commandCalls(UpdateCommand)[0]?.args[0].input
    expect(write).toMatchObject({ TableName: 'usage-test', ConditionExpression: 'attribute_not_exists(calls) OR calls < :limit' })
    expect(write?.Key?.day).toMatch(/^gateway-orders:\d{4}-\d{2}-\d{2}$/)
    expect(write?.ExpressionAttributeValues).toMatchObject({ ':one': 1, ':limit': 20 })
  })

  it('refuses create_order once the daily budget is spent, without reaching the shop backend', async () => {
    db.on(UpdateCommand).rejects(conditionFailed())
    expect(await handler(cart, via('create_order'))).toEqual({ ok: false, code: 'DAILY_LIMIT' })
    expect(lambda.calls()).toHaveLength(0)
  })

  it.each([['get_order', 'status'], ['cancel_order', 'withdraw']])('maps %s to %s and does not count it', async (tool, action) => {
    await handler({ intentId: 'in_1' }, via(tool))
    expect(sent()).toEqual({ intentId: 'in_1', action, owner: 'gateway:gw-1' })
    expect(db.calls()).toHaveLength(0)
  })

  it('does not let the model choose the owner, the action or the limit', async () => {
    await handler({ intentId: 'in_1', owner: 'shop-page', action: 'withdraw' }, via('get_order'))
    expect(sent(0)).toMatchObject({ action: 'status', owner: 'gateway:gw-1' })
    await handler({ ...cart, owner: 'shop-page', action: 'status', limit: 15000 }, via('create_order'))
    expect(sent(1)).toMatchObject({ action: 'create', owner: 'gateway:gw-1', limit: 2000 })
  })

  it.each([
    ['an unknown tool', via('refund_order')],
    ['a tool name with no gateway id beside it', context({ bedrockAgentCoreToolName: 'shop___create_order' })],
    ['a direct invoke with no client context', {} as Context],
  ])('refuses %s', async (_name, from) => {
    expect(await handler({ intentId: 'in_1' }, from)).toEqual({ ok: false, code: 'UNKNOWN_TOOL' })
    expect(lambda.calls()).toHaveLength(0)
  })
})

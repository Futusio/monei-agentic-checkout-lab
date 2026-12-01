import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { SQSEvent } from 'aws-lambda'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { handler } from '../src/handlers/consumer'
import { conditionFailed, intent } from './helpers'

const db = mockClient(DynamoDBDocumentClient)
beforeEach(() => db.reset())

const payment = (over = {}) => JSON.stringify({ id: 'pay_1', orderId: 'in_1', status: 'SUCCEEDED', amount: 450, currency: 'EUR', statusCode: 'E000', ...over })
const batch = (...bodies: string[]) => ({ Records: bodies.map((body, i) => ({ messageId: `m${i}`, body })) }) as SQSEvent
const failed = async (event: SQSEvent) => (await handler(event)).batchItemFailures.map((f) => f.itemIdentifier)

describe('consumer', () => {
  it('captures a paid intent with a conditional write', async () => {
    db.on(GetCommand).resolves({ Item: intent('INITIATED', { paymentId: 'pay_1' }) })
    db.on(UpdateCommand).resolves({})
    expect(await failed(batch(payment()))).toEqual([])
    const write = db.commandCalls(UpdateCommand)[0]?.args[0].input
    expect(write?.ConditionExpression).toBe('#status IN (:from0, :from1, :from2)')
    expect(write?.ExpressionAttributeValues).toMatchObject({ ':to': 'CAPTURED', ':paymentId': 'pay_1', ':statusCode': 'E000', ':from0': 'APPROVED' })
  })

  it('acknowledges a duplicate delivery without writing', async () => {
    db.on(GetCommand).resolves({ Item: intent('CAPTURED', { paymentId: 'pay_1' }) })
    expect(await failed(batch(payment(), payment()))).toEqual([])
    expect(db.commandCalls(UpdateCommand)).toHaveLength(0)
  })

  it('acknowledges a stale FAILED that arrives after the capture', async () => {
    db.on(GetCommand).resolves({ Item: intent('CAPTURED', { paymentId: 'pay_1' }) })
    expect(await failed(batch(payment({ status: 'FAILED' })))).toEqual([])
    expect(db.commandCalls(UpdateCommand)).toHaveLength(0)
  })

  it('fails only the bad records of a batch', async () => {
    db.on(GetCommand).resolves({ Item: intent('INITIATED', { paymentId: 'pay_1' }) })
    db.on(UpdateCommand).resolves({})
    const event = batch(payment(), payment({ amount: 45 }), 'not json', payment({ amount: '450' }))
    expect(await failed(event)).toEqual(['m1', 'm2', 'm3'])
    expect(db.commandCalls(UpdateCommand)).toHaveLength(1)
  })

  it.each([
    ['another delivery won the race', conditionFailed()],
    ['DynamoDB is down', new Error('ProvisionedThroughputExceededException')],
  ])('returns the record to the queue when %s', async (_name, error) => {
    db.on(GetCommand).resolves({ Item: intent('INITIATED', { paymentId: 'pay_1' }) })
    db.on(UpdateCommand).rejects(error)
    expect(await failed(batch(payment()))).toEqual(['m0'])
  })
})

import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { transition } from '../src/lib/store'
import { conditionFailed } from './helpers'

const db = mockClient(DynamoDBDocumentClient)
beforeEach(() => db.reset())

// The mock cannot evaluate a condition, so these tests pin the condition we send.
// That DynamoDB honours it is checked on the live stack (README, "Verified").
describe('transition', () => {
  it('sends the allowed source statuses as the write condition', async () => {
    db.on(UpdateCommand).resolves({})
    expect(await transition('in_1', 'APPROVED')).toBe(true)
    const write = db.commandCalls(UpdateCommand)[0]?.args[0].input
    expect(write?.ConditionExpression).toBe('#status IN (:from0)')
    expect(write?.ExpressionAttributeValues).toMatchObject({ ':to': 'APPROVED', ':from0': 'CREATED' })
  })

  it('adds the owner to the condition when the caller is an entrance', async () => {
    db.on(UpdateCommand).resolves({})
    await transition('in_1', 'WITHDRAWN', {}, 'gateway:gw-1')
    const write = db.commandCalls(UpdateCommand)[0]?.args[0].input
    expect(write?.ConditionExpression).toBe('#status IN (:from0) AND #owner = :owner')
    expect(write?.ExpressionAttributeNames).toEqual({ '#status': 'status', '#owner': 'owner' })
    expect(write?.ExpressionAttributeValues).toMatchObject({ ':owner': 'gateway:gw-1' })
  })

  it('reports a failed condition as false and lets every other error through', async () => {
    db.on(UpdateCommand).rejectsOnce(conditionFailed()).rejects(new Error('ThrottlingException'))
    expect(await transition('in_1', 'APPROVED')).toBe(false)
    await expect(transition('in_1', 'APPROVED')).rejects.toThrow('ThrottlingException')
  })
})

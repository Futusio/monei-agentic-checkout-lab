import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { ALLOWED_FROM, type Intent, type Target } from '../domain/intent'
import { env } from './config'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

export const nowSeconds = (): number => Math.floor(Date.now() / 1000)

// "The condition did not hold" is an answer, not a failure. Every other error propagates.
export const held = async (write: Promise<unknown>): Promise<boolean> => {
  try {
    await write
    return true
  } catch (e) {
    if (e instanceof Error && e.name === 'ConditionalCheckFailedException') return false
    throw e
  }
}

// false = an intent with this id already exists.
export const putIntent = (intent: Intent): Promise<boolean> =>
  held(db.send(new PutCommand({ TableName: env('TABLE'), Item: intent, ConditionExpression: 'attribute_not_exists(intentId)' })))

export const getIntent = async (intentId: string): Promise<Intent | undefined> => {
  const { Item } = await db.send(new GetCommand({ TableName: env('TABLE'), Key: { intentId }, ConsistentRead: true }))
  return Item as Intent | undefined // not validated: this code is the table's only writer
}

// The state machine is enforced inside DynamoDB, in one atomic write. Read-then-write in our code
// would let two concurrent callers both pass the check. false = the intent was not in an allowed status.
// With an owner, the same write also refuses an order that came through another entrance.
type Change = { paymentId?: string; paymentUrl?: string; statusCode?: string }
export const transition = (intentId: string, to: Target, set: Change = {}, owner?: string): Promise<boolean> => {
  const from = ALLOWED_FROM[to]
  const extra = Object.entries(set).filter(([, value]) => value !== undefined)
  return held(db.send(new UpdateCommand({
    TableName: env('TABLE'),
    Key: { intentId },
    UpdateExpression: ['SET #status = :to', 'updatedAt = :now', ...extra.map(([key]) => `${key} = :${key}`)].join(', '),
    ConditionExpression: `#status IN (${from.map((_, i) => `:from${i}`).join(', ')})${owner ? ' AND #owner = :owner' : ''}`,
    // "status" and "owner" are DynamoDB reserved words
    ExpressionAttributeNames: { '#status': 'status', ...(owner && { '#owner': 'owner' }) },
    ExpressionAttributeValues: {
      ':to': to,
      ':now': nowSeconds(),
      ...(owner && { ':owner': owner }),
      ...Object.fromEntries(extra.map(([key, value]) => [`:${key}`, value])),
      ...Object.fromEntries(from.map((status, i) => [`:from${i}`, status])),
    },
  })))
}

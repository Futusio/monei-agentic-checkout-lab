import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { env } from './config'
import { held, nowSeconds } from './store'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

export const DAILY_LIMIT = 300 // chat requests per UTC day, for everyone together

// One counter item per day and per scope. Count and check are one conditional write, so parallel requests
// cannot pass the limit together. false = today's budget is spent.
// For the chat the access code keeps strangers out, and this caps the bill if the link leaks.
export const withinBudget = (limit = DAILY_LIMIT, scope = ''): Promise<boolean> => {
  const now = nowSeconds()
  return held(db.send(new UpdateCommand({
    TableName: env('USAGE_TABLE'),
    Key: { day: scope + new Date(now * 1000).toISOString().slice(0, 10) },
    UpdateExpression: 'ADD calls :one SET expiresAt = :expiresAt',
    ConditionExpression: 'attribute_not_exists(calls) OR calls < :limit',
    ExpressionAttributeValues: { ':one': 1, ':limit': limit, ':expiresAt': now + 7 * 86_400 },
  })))
}

import { createHmac } from 'node:crypto'
import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import type { Intent, Status } from '../src/domain/intent'

export const MONEI_KEY = 'pk_test_fake'
export const APPROVAL_SECRET = 'approval-secret-fake'

export const intent = (status: Status, over: Partial<Intent> = {}): Intent => ({
  intentId: 'in_1', status, sku: 'coffee-250g', quantity: 1, description: '1 x Specialty coffee 250 g',
  amount: 450, currency: 'EUR', createdAt: 0, updatedAt: 0, ...over,
})

// A Lambda Function URL request, reduced to the fields the handlers read.
export const urlEvent = (method: string, rawPath: string, over: Partial<APIGatewayProxyEventV2> = {}) =>
  ({ rawPath, headers: {}, isBase64Encoded: false, requestContext: { domainName: 'approval.test', http: { method } }, ...over }) as APIGatewayProxyEventV2

// What DynamoDB throws when a ConditionExpression does not hold.
export const conditionFailed = (): Error => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' })

// MONEI's scheme, per its docs: HMAC-SHA256 over "<timestamp>.<raw body>", keyed with the account API key.
export const moneiSignature = (body: string, key = MONEI_KEY, t = 1_796_148_858): string =>
  `t=${t},v1=${createHmac('sha256', key).update(`${t}.${body}`).digest('hex')}`

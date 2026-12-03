import { createHmac } from 'node:crypto'
import type Anthropic from '@anthropic-ai/sdk'
import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import type { Intent, Status } from '../src/domain/intent'

export const MONEI_KEY = 'pk_test_fake'
export const APPROVAL_SECRET = 'approval-secret-fake'
export const ACCESS_CODE = 'access-code-fake'

export const intent = (status: Status, over: Partial<Intent> = {}): Intent => ({
  intentId: 'in_1', owner: 'shop-page', status, description: 'Coffee shop order: 5 items',
  lines: [{ sku: 'drip-bag', name: 'Drip coffee bag', quantity: 5, unitPrice: 90, amount: 450 }],
  amount: 450, currency: 'EUR', createdAt: 0, updatedAt: 0, deleteAfter: 2_592_000, ...over,
})

// A Lambda Function URL request, reduced to the fields the handlers read.
export const urlEvent = (method: string, rawPath: string, over: Partial<APIGatewayProxyEventV2> = {}) =>
  ({ rawPath, headers: {}, isBase64Encoded: false, requestContext: { domainName: 'approval.test', http: { method } }, ...over }) as APIGatewayProxyEventV2

// What DynamoDB throws when a ConditionExpression does not hold.
export const conditionFailed = (): Error => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' })

// MONEI's scheme, per its docs: HMAC-SHA256 over "<timestamp>.<raw body>", keyed with the account API key.
export const moneiSignature = (body: string, key = MONEI_KEY, t = 1_796_148_858): string =>
  `t=${t},v1=${createHmac('sha256', key).update(`${t}.${body}`).digest('hex')}`

// What the model can answer with: text, or a request to run one of our tools.
export const says = (text: string) => ({ content: [{ type: 'text', text }] }) as Anthropic.Message
export const calls = (name: string, input: unknown, id = 'tu_1') => ({ content: [{ type: 'tool_use', id, name, input }] }) as Anthropic.Message

// What the intent Lambda answers to a create: a priced order and the approval link.
export const APPROVAL_LINK = 'https://approval.test/a/in_1.1.signature'
export const created = {
  ok: true as const, intentId: 'in_1', status: 'CREATED' as const,
  lines: [{ sku: 'drip-bag', name: 'Drip coffee bag', quantity: 5, unitPrice: '0.90', amount: '4.50' }],
  total: '4.50', currency: 'EUR', approvalUrl: APPROVAL_LINK,
}

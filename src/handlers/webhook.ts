import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda'
import { env } from '../lib/config'
import { monei } from '../lib/monei'

const sqs = new SQSClient({})

// What the consumer acts on. A callback also carries the payer's phone, email and IP: those stop here,
// so they are never stored in the queue or, for 14 days, in the DLQ.
const KEEP = ['id', 'orderId', 'status', 'amount', 'currency', 'statusCode']

// MONEI's side. Public URL; the signature over the raw body is the only credential.
// It does one thing: authenticate, drop personal data and enqueue. A slow or broken database cannot make MONEI's callback fail.
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  // The signature covers the exact bytes MONEI sent, so verify the raw string, never a re-serialised object.
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '')
  const client = await monei() // outside the try: an SSM outage must be a 5xx (MONEI retries), not a 401

  let payment: Record<string, unknown> | null
  try {
    payment = client.verifySignature(raw, event.headers['monei-signature'] ?? '') // returns the verified body, parsed
  } catch {
    return { statusCode: 401, body: 'invalid signature' }
  }

  // An authentic callback with a field missing is queued as it is: the consumer cannot parse it, and it ends in the DLQ for a human.
  const minimal = Object.fromEntries(KEEP.map((key) => [key, payment?.[key]]))
  await sqs.send(new SendMessageCommand({ QueueUrl: env('QUEUE_URL'), MessageBody: JSON.stringify(minimal) }))
  return { statusCode: 200, body: 'ok' }
}

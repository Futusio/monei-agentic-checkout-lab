import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda'
import { env } from '../lib/config'
import { monei } from '../lib/monei'

const sqs = new SQSClient({})

// MONEI's side. Public URL; the signature over the raw body is the only credential.
// It does one thing: authenticate and enqueue. A slow or broken database cannot make MONEI's callback fail.
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  // The signature covers the exact bytes MONEI sent, so verify the raw string, never a re-serialised object.
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '')
  const client = await monei() // outside the try: an SSM outage must be a 5xx (MONEI retries), not a 401

  try {
    client.verifySignature(raw, event.headers['monei-signature'] ?? '')
  } catch {
    return { statusCode: 401, body: 'invalid signature' }
  }

  await sqs.send(new SendMessageCommand({ QueueUrl: env('QUEUE_URL'), MessageBody: raw }))
  return { statusCode: 200, body: 'ok' }
}

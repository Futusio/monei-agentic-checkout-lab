import { readFileSync } from 'node:fs'
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { handler } from '../src/handlers/webhook'
import { MONEI_KEY, moneiSignature, urlEvent } from './helpers'

// A real callback captured from MONEI test mode (account id and IP scrubbed), re-signed with a fake key.
const body = readFileSync(new URL('./fixtures/payment-succeeded.json', import.meta.url), 'utf8')
const post = (raw: string, signature?: string, over = {}) =>
  handler(urlEvent('POST', '/', { body: raw, headers: signature ? { 'monei-signature': signature } : {}, ...over }))

const ssm = mockClient(SSMClient)
const sqs = mockClient(SQSClient)
beforeEach(() => {
  sqs.reset()
  sqs.on(SendMessageCommand).resolves({})
  ssm.on(GetParameterCommand).resolves({ Parameter: { Value: MONEI_KEY } })
})

describe('webhook', () => {
  it('enqueues the exact bytes of a correctly signed callback', async () => {
    expect(await post(body, moneiSignature(body))).toMatchObject({ statusCode: 200 })
    expect(sqs.commandCalls(SendMessageCommand)[0]?.args[0].input).toEqual({ QueueUrl: 'https://sqs.test/queue', MessageBody: body })
  })

  it('accepts a base64-encoded body', async () => {
    const encoded = Buffer.from(body).toString('base64')
    expect(await post(encoded, moneiSignature(body), { isBase64Encoded: true })).toMatchObject({ statusCode: 200 })
  })

  it.each([
    ['one digit of the amount changed', body.replace('"amount": 450', '"amount": 451'), moneiSignature(body)],
    ['signed with another key', body, moneiSignature(body, 'pk_test_attacker')],
    ['no signature header', body, undefined],
    ['malformed header', body, 'v1=deadbeef'],
  ])('answers 401 and enqueues nothing: %s', async (_name, raw, signature) => {
    expect(await post(raw, signature)).toMatchObject({ statusCode: 401 })
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0)
  })

  it('fails loudly when the queue is down, so MONEI retries instead of losing the event', async () => {
    sqs.on(SendMessageCommand).rejects(new Error('SQS unavailable'))
    await expect(post(body, moneiSignature(body))).rejects.toThrow('SQS unavailable')
  })
})

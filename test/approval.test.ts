import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { signToken } from '../src/domain/token'
import { handler } from '../src/handlers/approval'
import { nowSeconds } from '../src/lib/store'
import { APPROVAL_SECRET, conditionFailed, intent, urlEvent } from './helpers'

// The MONEI client is replaced whole: these tests are about our flow, not about MONEI's SDK.
const createPayment = vi.fn()
vi.mock('../src/lib/monei', () => ({ monei: async () => ({ payments: { create: createPayment } }) }))

const db = mockClient(DynamoDBDocumentClient)
mockClient(SSMClient).on(GetParameterCommand).resolves({ Parameter: { Value: APPROVAL_SECRET } })

const path = `/a/${signToken(APPROVAL_SECRET, 'in_1', nowSeconds())}`
const expiredPath = `/a/${signToken(APPROVAL_SECRET, 'in_1', nowSeconds() - 3600)}`
const targets = () => db.commandCalls(UpdateCommand).map((call) => call.args[0].input.ExpressionAttributeValues?.[':to'])

beforeEach(() => {
  db.reset()
  db.on(GetCommand).resolves({ Item: intent('CREATED') })
  db.on(UpdateCommand).resolves({})
  createPayment.mockReset().mockResolvedValue({ id: 'pay_1', nextAction: { redirectUrl: 'https://secure.monei.com/payments/pay_1' } })
})

describe('approval page', () => {
  it('GET shows the purchase and changes nothing', async () => {
    const response = await handler(urlEvent('GET', path))
    expect(response).toMatchObject({ statusCode: 200, headers: { 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' } })
    const { body } = response as { body: string }
    expect(body).toContain('4.50 EUR')
    expect(body).toContain('Pay to Corner Coffee')
    expect(body).toContain('test mode')
    expect(body).toContain('<td>5 x Drip coffee bag</td><td>4.50</td>')
    expect(targets()).toEqual([])
    expect(createPayment).not.toHaveBeenCalled()
  })

  it.each([
    ['forged', '/a/in_1.9999999999.AAAA'],
    ['missing', '/'],
  ])('answers 403 to a %s token without touching the table', async (_name, badPath) => {
    expect(await handler(urlEvent('POST', badPath))).toMatchObject({ statusCode: 403 })
    expect(db.calls()).toHaveLength(0)
  })

  it('an expired link cannot approve, but still shows the result to the human coming back from MONEI', async () => {
    expect(await handler(urlEvent('POST', expiredPath))).toMatchObject({ statusCode: 403 })
    expect(targets()).toEqual([])
    db.on(GetCommand).resolves({ Item: intent('CAPTURED') })
    const response = (await handler(urlEvent('GET', expiredPath))) as { statusCode: number; body: string }
    expect(response.statusCode).toBe(200)
    expect(response.body).toContain('CAPTURED')
  })

  it('POST approves, creates the MONEI payment from the stored amount and redirects the human to it', async () => {
    const response = await handler(urlEvent('POST', path))
    expect(response).toMatchObject({ statusCode: 303, headers: { location: 'https://secure.monei.com/payments/pay_1' } })
    expect(targets()).toEqual(['APPROVED', 'INITIATED'])
    expect(db.commandCalls(UpdateCommand)[1]?.args[0].input.ExpressionAttributeValues).toMatchObject(
      { ':paymentId': 'pay_1', ':paymentUrl': 'https://secure.monei.com/payments/pay_1' })
    expect(createPayment).toHaveBeenCalledWith(expect.objectContaining(
      { amount: 450, currency: 'EUR', orderId: 'in_1', callbackUrl: 'https://webhook.test/', completeUrl: `https://approval.test${path}` }))
    const { expireAt } = createPayment.mock.calls[0]![0] as { expireAt: number }
    expect(expireAt - nowSeconds()).toBeGreaterThan(29 * 60) // not MONEI's default of 7 days
    expect(expireAt - nowSeconds()).toBeLessThanOrEqual(30 * 60)
  })

  it('a failed payment keeps the link to its payment page, a payment that was never created has none', async () => {
    db.on(GetCommand).resolves({ Item: intent('FAILED', { paymentUrl: 'https://secure.monei.com/payments/pay_1' }) })
    expect(((await handler(urlEvent('GET', path))) as { body: string }).body).toContain('Try the payment again')
    db.on(GetCommand).resolves({ Item: intent('FAILED') })
    expect(((await handler(urlEvent('GET', path))) as { body: string }).body).not.toContain('<a class="pay"')
  })

  it('a second Approve creates no second payment and lands on the page that links to the first one', async () => {
    db.on(UpdateCommand).resolvesOnce({}).resolvesOnce({}).rejects(conditionFailed())
    await handler(urlEvent('POST', path))
    expect(await handler(urlEvent('POST', path))).toMatchObject({ statusCode: 303, headers: { location: path } })
    expect(createPayment).toHaveBeenCalledTimes(1)

    db.on(GetCommand).resolves({ Item: intent('INITIATED', { paymentUrl: 'https://secure.monei.com/payments/pay_1' }) })
    const response = (await handler(urlEvent('GET', path))) as { headers: Record<string, string>; body: string }
    expect(response.body).toContain('href="https://secure.monei.com/payments/pay_1"')
    expect(response.headers.refresh).toBe('3') // reloads until the webhook settles the intent
  })

  it.each([
    ['MONEI is down', () => createPayment.mockRejectedValue(new Error('503 from MONEI'))],
    ['MONEI answers without a payment page', () => createPayment.mockResolvedValue({ id: 'pay_1' })],
  ])('closes the intent as FAILED when %s', async (_name, arrange) => {
    arrange()
    expect(await handler(urlEvent('POST', path))).toMatchObject({ statusCode: 502 })
    expect(targets()).toEqual(['APPROVED', 'FAILED'])
  })

  it('escapes what it renders', async () => {
    db.on(GetCommand).resolves({ Item: intent('CREATED', { lines: [{ sku: 'x', name: '<script>alert(1)</script>', quantity: 1, unitPrice: 450, amount: 450 }] }) })
    const response = (await handler(urlEvent('GET', path))) as { body: string }
    expect(response.body).not.toContain('<script>')
    expect(response.body).toContain('&lt;script&gt;')
  })
})

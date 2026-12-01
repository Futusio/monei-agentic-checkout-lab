import { describe, expect, it } from 'vitest'
import type { Intent, Status } from '../src/domain/intent'
import { decide, type PaymentEvent } from '../src/domain/reconcile'

const intent = (status: Status, over: Partial<Intent> = {}): Intent => ({
  intentId: 'in_1', status, sku: 'coffee-250g', quantity: 1, description: '1 x coffee',
  amount: 450, currency: 'EUR', createdAt: 0, updatedAt: 0, paymentId: 'pay_1', ...over,
})
const event = (status: string, over: Partial<PaymentEvent> = {}): PaymentEvent => ({
  id: 'pay_1', orderId: 'in_1', status, amount: 450, currency: 'EUR', ...over,
})

describe('decide', () => {
  it.each([
    ['INITIATED', 'SUCCEEDED', 'CAPTURED'],
    ['APPROVED', 'SUCCEEDED', 'CAPTURED'], // webhook beat our INITIATED write
    ['FAILED', 'SUCCEEDED', 'CAPTURED'], // payer retried after a decline
    ['INITIATED', 'FAILED', 'FAILED'],
    ['INITIATED', 'CANCELED', 'CANCELED'],
    ['INITIATED', 'EXPIRED', 'EXPIRED'],
  ] as const)('%s + MONEI %s -> %s', (status, monei, to) =>
    expect(decide(intent(status), event(monei))).toEqual({ do: 'transition', to }))

  it.each([
    ['INITIATED', 'PENDING'], // not a final MONEI status
    ['INITIATED', 'AUTHORIZED'],
    ['CAPTURED', 'PAID_OUT'], // MONEI settled with the merchant: not our business
    ['CAPTURED', 'SUCCEEDED'], // duplicate delivery
    ['CAPTURED', 'FAILED'], // out of order: the older event arrives last
    ['CAPTURED', 'EXPIRED'],
  ] as const)('%s + MONEI %s is acknowledged and changes nothing', (status, monei) =>
    expect(decide(intent(status), event(monei)).do).toBe('ignore'))

  it.each([
    ['no intent for the orderId', undefined, event('SUCCEEDED')],
    ['amount differs', intent('INITIATED'), event('SUCCEEDED', { amount: 45 })],
    ['currency differs', intent('INITIATED'), event('SUCCEEDED', { currency: 'USD' })],
    ['another payment id', intent('INITIATED'), event('SUCCEEDED', { id: 'pay_2' })],
    ['paid but never approved', intent('CREATED', { paymentId: undefined }), event('SUCCEEDED')],
    ['paid after expiry', intent('EXPIRED'), event('SUCCEEDED')],
    ['a refund, which is not modelled', intent('CAPTURED'), event('REFUNDED')],
    ['a status we have never seen', intent('INITIATED'), event('SOMETHING_NEW')],
    ['a status named like an Object method', intent('INITIATED'), event('constructor')],
  ] as const)('rejects to the DLQ: %s', (_name, current, p) => expect(decide(current, p).do).toBe('reject'))
})

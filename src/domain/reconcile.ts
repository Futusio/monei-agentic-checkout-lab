import { canTransition, type Intent, type Target } from './intent'

export type PaymentEvent = { id: string; orderId: string; status: string; amount: number; currency: string }
export type Decision =
  | { do: 'transition'; to: Target }
  | { do: 'ignore'; why: string } // acknowledge, change nothing
  | { do: 'reject'; why: string } // retrying will not help: goes to the DLQ and pages a human

// A Map, not an object literal: FROM_MONEI['constructor'] on an object would be a function, not undefined.
const FROM_MONEI = new Map<string, Target>([
  ['SUCCEEDED', 'CAPTURED'],
  ['FAILED', 'FAILED'],
  ['CANCELED', 'CANCELED'],
  ['EXPIRED', 'EXPIRED'],
])
// Steps before the result, and the later payout to the merchant: nothing for the intent to do.
const NO_ACTION = new Set(['PENDING', 'PENDING_PROCESSING', 'AUTHORIZED', 'PAID_OUT'])

// Pure: what one MONEI payment event means for the intent as it is right now.
export const decide = (intent: Intent | undefined, p: PaymentEvent): Decision => {
  const to = FROM_MONEI.get(p.status)
  if (!to) {
    if (NO_ACTION.has(p.status)) return { do: 'ignore', why: `MONEI status ${p.status} needs no action` }
    // REFUNDED, PARTIALLY_REFUNDED, or a status MONEI adds later. Refunds are not modelled: a human must look.
    return { do: 'reject', why: `MONEI status ${p.status} is not handled` }
  }
  if (!intent) return { do: 'reject', why: 'no intent for this orderId' }
  if (intent.paymentId && intent.paymentId !== p.id) return { do: 'reject', why: 'a different payment for this intent' }
  if (to === 'CAPTURED' && (p.amount !== intent.amount || p.currency !== intent.currency))
    return { do: 'reject', why: 'paid amount differs from the approved amount' }
  if (intent.status === to) return { do: 'ignore', why: 'duplicate delivery' }
  if (canTransition(intent.status, to)) return { do: 'transition', to }
  // A late FAILED after CAPTURED is noise. Money taken for an intent that cannot be captured is not.
  return to === 'CAPTURED'
    ? { do: 'reject', why: `paid, but intent is ${intent.status}` }
    : { do: 'ignore', why: `stale: intent is already ${intent.status}` }
}

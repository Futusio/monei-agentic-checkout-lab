import type { Quote } from './guardrail'

export const STATUSES = ['CREATED', 'APPROVED', 'INITIATED', 'CAPTURED', 'FAILED', 'CANCELED', 'EXPIRED'] as const
export type Status = (typeof STATUSES)[number]
export type Target = Exclude<Status, 'CREATED'> // an intent starts as CREATED; nothing moves into it

export type Intent = Quote & {
  intentId: string
  status: Status
  createdAt: number
  updatedAt: number
  paymentId?: string // MONEI payment id, set once the payment exists
  paymentUrl?: string // MONEI's hosted page for it. Shown on the approval page only, never returned to the agent
  statusCode?: string // MONEI result code, e.g. E000
}

// Target status -> statuses it may be entered from. Everything not listed is refused.
export const ALLOWED_FROM: Record<Status, readonly Status[]> = {
  CREATED: [],
  APPROVED: ['CREATED'],
  INITIATED: ['APPROVED'],
  // APPROVED: the webhook can arrive before our own INITIATED write.
  // FAILED: the payer may retry on MONEI's page after a decline; money taken always wins.
  CAPTURED: ['APPROVED', 'INITIATED', 'FAILED'],
  FAILED: ['APPROVED', 'INITIATED'],
  CANCELED: ['APPROVED', 'INITIATED'],
  EXPIRED: ['APPROVED', 'INITIATED'],
}

export const canTransition = (from: Status, to: Status): boolean => ALLOWED_FROM[to].includes(from)

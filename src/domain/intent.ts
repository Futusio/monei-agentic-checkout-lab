import type { Quote } from './guardrail'

export const STATUSES = ['CREATED', 'APPROVED', 'INITIATED', 'CAPTURED', 'FAILED', 'CANCELED', 'EXPIRED', 'WITHDRAWN'] as const
export type Status = (typeof STATUSES)[number]
export type Target = Exclude<Status, 'CREATED'> // an intent starts as CREATED; nothing moves into it

export type Intent = Quote & {
  intentId: string
  owner: string // the entrance the order came through. Only that entrance can read, replace or withdraw it
  status: Status
  createdAt: number
  updatedAt: number
  deleteAfter: number // DynamoDB removes the row after this time (TTL). A demo keeps nothing for long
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
  // The agent took the order back, or replaced it, before anyone approved. From CREATED only: no payment exists yet.
  WITHDRAWN: ['CREATED'],
}

export const canTransition = (from: Status, to: Status): boolean => ALLOWED_FROM[to].includes(from)

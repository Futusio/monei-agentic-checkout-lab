import { describe, expect, it } from 'vitest'
import { canTransition, STATUSES, type Status } from '../src/domain/intent'

// The whole state machine, written out by hand. The test compares all 64 pairs against it.
const LEGAL = new Set([
  'CREATED>APPROVED',
  'APPROVED>INITIATED',
  'APPROVED>CAPTURED', 'INITIATED>CAPTURED', 'FAILED>CAPTURED',
  'APPROVED>FAILED', 'INITIATED>FAILED',
  'APPROVED>CANCELED', 'INITIATED>CANCELED',
  'APPROVED>EXPIRED', 'INITIATED>EXPIRED',
  'CREATED>WITHDRAWN',
])
const pairs = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as [Status, Status]))

describe('intent state machine', () => {
  it.each(pairs)('%s -> %s', (from, to) => expect(canTransition(from, to)).toBe(LEGAL.has(`${from}>${to}`)))

  it.each(['CAPTURED', 'CANCELED', 'EXPIRED', 'WITHDRAWN'] as const)('nothing leaves %s', (from) =>
    expect(STATUSES.filter((to) => canTransition(from, to))).toEqual([]))

  it('money never moves before a human approved: an unapproved order can only be approved or withdrawn', () =>
    expect(STATUSES.filter((to) => canTransition('CREATED', to))).toEqual(['APPROVED', 'WITHDRAWN']))
})

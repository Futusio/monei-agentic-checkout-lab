import { describe, expect, it } from 'vitest'
import { signToken, TTL_SECONDS, verifyToken } from '../src/domain/token'

const SECRET = 'test-secret'
const NOW = 1_800_000_000
const token = signToken(SECRET, 'in_abc', NOW)

describe('approval token', () => {
  it('round-trips the intent id', () => expect(verifyToken(SECRET, token, NOW)).toEqual({ intentId: 'in_abc', expired: false }))

  it('expires, and still says whose it was', () => {
    expect(verifyToken(SECRET, token, NOW + TTL_SECONDS - 1)?.expired).toBe(false)
    expect(verifyToken(SECRET, token, NOW + TTL_SECONDS)).toEqual({ intentId: 'in_abc', expired: true })
  })

  it.each([
    ['another secret', () => signToken('other-secret', 'in_abc', NOW)],
    ['intent id swapped', () => token.replace('in_abc', 'in_xyz')],
    ['expiry extended', () => token.replace(String(NOW + TTL_SECONDS), String(NOW + 10 * TTL_SECONDS))],
    ['signature truncated', () => token.slice(0, -1)],
    ['extra segment', () => `${token}.x`],
    ['empty', () => ''],
    ['garbage', () => 'not-a-token'],
  ])('refuses: %s', (_name, forge) => expect(verifyToken(SECRET, forge(), NOW)).toBeUndefined())
})

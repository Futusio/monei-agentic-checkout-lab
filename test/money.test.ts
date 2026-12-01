import { describe, expect, it } from 'vitest'
import { toDecimalString } from '../src/domain/money'

describe('toDecimalString', () => {
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [450, '4.50'],
    [1050, '10.50'],
    [100000, '1000.00'],
  ])('%i cents -> %s', (minor, text) => expect(toDecimalString(minor)).toBe(text))

  it.each([10.5, -1, Number.NaN, 2 ** 53])('refuses %s: not an amount in cents', (bad) =>
    expect(() => toDecimalString(bad)).toThrow(RangeError))

  it('is why amounts are integers', () => expect(0.1 + 0.2).not.toBe(0.3))
})

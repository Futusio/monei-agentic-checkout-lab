import { describe, expect, it } from 'vitest'
import { check, LIMIT } from '../src/domain/guardrail'

describe('guardrail', () => {
  it('prices the purchase from the catalog', () =>
    expect(check('coffee-250g', 3)).toEqual({
      ok: true,
      quote: { sku: 'coffee-250g', quantity: 3, description: '3 x Specialty coffee 250 g', amount: 1350, currency: 'EUR' },
    }))

  it.each([
    ['no-such-sku', 1, 'UNKNOWN_SKU'],
    ['constructor', 1, 'UNKNOWN_SKU'], // would hit Object.prototype if the catalog were a plain object
    ['__proto__', 1, 'UNKNOWN_SKU'],
    ['coffee-250g', 0, 'BAD_QUANTITY'],
    ['coffee-250g', -1, 'BAD_QUANTITY'],
    ['coffee-250g', 1.5, 'BAD_QUANTITY'],
    ['coffee-250g', Number.NaN, 'BAD_QUANTITY'],
    ['coffee-250g', 11, 'BAD_QUANTITY'],
    ['hand-grinder', 1, 'OVER_LIMIT'],
    ['coffee-250g', 4, 'OVER_LIMIT'], // 1800 > 1500
  ])('%s x %s -> %s', (sku, quantity, code) => expect(check(sku, quantity)).toEqual({ ok: false, code }))

  it('the limit is inclusive: exactly LIMIT passes, one unit more does not', () => {
    const atLimit = check('filter-papers', 3)
    expect(atLimit).toMatchObject({ ok: true, quote: { amount: LIMIT } })
    expect(check('filter-papers', 4)).toEqual({ ok: false, code: 'OVER_LIMIT' })
  })
})

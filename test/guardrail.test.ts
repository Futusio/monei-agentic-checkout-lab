import { describe, expect, it } from 'vitest'
import { catalog } from '../src/domain/catalog'
import { check, LIMIT } from '../src/domain/guardrail'

describe('guardrail', () => {
  it('prices every line and the total from the catalog', () =>
    expect(check([{ sku: 'cookie', quantity: 13 }, { sku: 'drip-bag', quantity: 3 }, { sku: 'chocolate', quantity: 2 }])).toEqual({
      ok: true,
      quote: {
        lines: [ // catalog order, not request order
          { sku: 'drip-bag', name: 'Drip coffee bag', quantity: 3, unitPrice: 90, amount: 270 },
          { sku: 'chocolate', name: 'Dark chocolate 70 %', quantity: 2, unitPrice: 280, amount: 560 },
          { sku: 'cookie', name: 'Almond cookie', quantity: 13, unitPrice: 60, amount: 780 },
        ],
        description: 'Coffee shop order: 18 items',
        amount: 1610,
        currency: 'EUR',
      },
    }))

  it('merges a product named twice into one line', () =>
    expect(check([{ sku: 'cookie', quantity: 2 }, { sku: 'cookie', quantity: 3 }])).toMatchObject(
      { ok: true, quote: { lines: [{ sku: 'cookie', quantity: 5, amount: 300 }], amount: 300 } }))

  it.each([
    [[], 'EMPTY_CART', undefined],
    [[{ sku: 'no-such-sku', quantity: 1 }], 'UNKNOWN_SKU', 'no-such-sku'],
    [[{ sku: 'constructor', quantity: 1 }], 'UNKNOWN_SKU', 'constructor'], // would hit Object.prototype if the catalog were a plain object
    [[{ sku: '__proto__', quantity: 1 }], 'UNKNOWN_SKU', '__proto__'],
    [[{ sku: 'cookie', quantity: 1 }, { sku: 'nope', quantity: 1 }], 'UNKNOWN_SKU', 'nope'], // one bad line refuses the whole cart
    [[{ sku: 'cookie', quantity: 0 }], 'BAD_QUANTITY', 'cookie'],
    [[{ sku: 'cookie', quantity: -1 }], 'BAD_QUANTITY', 'cookie'],
    [[{ sku: 'cookie', quantity: 1.5 }], 'BAD_QUANTITY', 'cookie'],
    [[{ sku: 'cookie', quantity: Number.NaN }], 'BAD_QUANTITY', 'cookie'],
    [[{ sku: 'cookie', quantity: 21 }], 'BAD_QUANTITY', 'cookie'],
    [[{ sku: 'cookie', quantity: 20 }, { sku: 'cookie', quantity: 1 }], 'BAD_QUANTITY', 'cookie'], // the per-product cap survives splitting
    [[{ sku: 'kettle', quantity: 4 }], 'OVER_LIMIT', undefined], // 180.00 > 150.00
    [[{ sku: 'kettle', quantity: 2 }, { sku: 'hand-grinder', quantity: 2 }], 'OVER_LIMIT', undefined], // each line is fine, the total is not
  ])('%j -> %s', (items, code, sku) => expect(check(items)).toEqual({ ok: false, code, ...(sku ? { sku } : {}) }))

  it('the limit is inclusive: exactly LIMIT passes, one cent more does not', () => {
    const atLimit = [{ sku: 'kettle', quantity: 3 }, { sku: 'milk-jug', quantity: 1 }, { sku: 'cookie', quantity: 5 }] // 135.00 + 12.00 + 3.00
    expect(check(atLimit)).toMatchObject({ ok: true, quote: { amount: LIMIT } })
    expect(check([...atLimit, { sku: 'cookie', quantity: 1 }])).toEqual({ ok: false, code: 'OVER_LIMIT' })
  })

  it('every catalog price is a positive whole number of cents', () => {
    for (const [, product] of catalog) expect(Number.isInteger(product.price) && product.price > 0).toBe(true)
  })
})

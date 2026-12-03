import { catalog, CURRENCY } from './catalog'
import { toDecimalString } from './money'

export const LIMIT = 15000 // cents per order an agent may request. An entrance may set a lower one for its callers
export const MAX_QUANTITY = 20 // per product

export type Item = { sku: string; quantity: number }
export type Line = Item & { name: string; unitPrice: number; amount: number }
export type Quote = { lines: Line[]; description: string; amount: number; currency: string }
export type Verdict =
  | { ok: true; quote: Quote }
  | { ok: false; code: 'EMPTY_CART' | 'UNKNOWN_SKU' | 'BAD_QUANTITY' | 'OVER_LIMIT'; sku?: string }

// The agent says only what to buy. Prices, line totals and the order total come from server data, never from the model.
export const check = (items: Item[], limit = LIMIT): Verdict => {
  const wanted = new Map<string, number>() // the same product named twice is one line
  for (const { sku, quantity } of items) {
    if (!catalog.has(sku)) return { ok: false, code: 'UNKNOWN_SKU', sku }
    if (!Number.isInteger(quantity) || quantity < 1) return { ok: false, code: 'BAD_QUANTITY', sku }
    wanted.set(sku, (wanted.get(sku) ?? 0) + quantity)
  }
  if (wanted.size === 0) return { ok: false, code: 'EMPTY_CART' }

  // Walk the catalog, not the request: the same cart always yields the same lines in the same order.
  const lines: Line[] = []
  for (const [sku, product] of catalog) {
    const quantity = wanted.get(sku)
    if (quantity === undefined) continue
    if (quantity > MAX_QUANTITY) return { ok: false, code: 'BAD_QUANTITY', sku }
    lines.push({ sku, quantity, name: product.name, unitPrice: product.price, amount: product.price * quantity })
  }
  const amount = lines.reduce((sum, line) => sum + line.amount, 0)
  if (amount > limit) return { ok: false, code: 'OVER_LIMIT' }
  const units = lines.reduce((sum, line) => sum + line.quantity, 0)
  const description = `Coffee shop order: ${units} item${units === 1 ? '' : 's'}`
  return { ok: true, quote: { lines, description, amount, currency: CURRENCY } }
}

// The stack holds a MONEI test key. An agent that cannot see this would warn its human about a real charge.
export const TEST_MODE = 'Demo shop in MONEI test mode: no real money moves.'
const TEST_PAYMENT = 'Pay with test card 4444 4444 4444 4422, expiry 12/34, CVC 123, or Bizum +34500000000 for totals under 5 EUR.'

// The payee. The human must see the same name here, on MONEI's payment page and on the bank's screen.
export const SELLER = 'Corner Coffee'

// What the shop tells anyone who asks. The page and an outside agent get the same answer.
export const SHOP = {
  seller: SELLER,
  note: `${TEST_MODE} ${TEST_PAYMENT}`,
  currency: CURRENCY,
  limit: toDecimalString(LIMIT),
  maxQuantity: MAX_QUANTITY,
  products: [...catalog].map(([sku, product]) => ({ sku, name: product.name, price: toDecimalString(product.price) })),
}

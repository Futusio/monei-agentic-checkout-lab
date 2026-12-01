import { catalog, CURRENCY } from './catalog'

export const LIMIT = 1500 // cents per purchase an agent may request
export const MAX_QUANTITY = 10

export type Quote = { sku: string; quantity: number; description: string; amount: number; currency: string }
export type Verdict =
  | { ok: true; quote: Quote }
  | { ok: false; code: 'UNKNOWN_SKU' | 'BAD_QUANTITY' | 'OVER_LIMIT' }

// The agent says only what to buy. Price, currency and total come from server data, never from the model.
export const check = (sku: string, quantity: number): Verdict => {
  const product = catalog.get(sku)
  if (!product) return { ok: false, code: 'UNKNOWN_SKU' }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return { ok: false, code: 'BAD_QUANTITY' }
  const amount = product.price * quantity
  if (amount > LIMIT) return { ok: false, code: 'OVER_LIMIT' }
  return { ok: true, quote: { sku, quantity, description: `${quantity} x ${product.name}`, amount, currency: CURRENCY } }
}

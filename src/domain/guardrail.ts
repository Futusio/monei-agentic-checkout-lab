import { catalog, CURRENCY } from './catalog'

export const LIMIT = 15000 // cents per order an agent may request
export const MAX_QUANTITY = 20 // per product

export type Item = { sku: string; quantity: number }
export type Line = Item & { name: string; unitPrice: number; amount: number }
export type Quote = { lines: Line[]; description: string; amount: number; currency: string }
export type Verdict =
  | { ok: true; quote: Quote }
  | { ok: false; code: 'EMPTY_CART' | 'UNKNOWN_SKU' | 'BAD_QUANTITY' | 'OVER_LIMIT'; sku?: string }

// The agent says only what to buy. Prices, line totals and the order total come from server data, never from the model.
export const check = (items: Item[]): Verdict => {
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
  if (amount > LIMIT) return { ok: false, code: 'OVER_LIMIT' }
  const units = lines.reduce((sum, line) => sum + line.quantity, 0)
  return { ok: true, quote: { lines, description: `Coffee shop order: ${units} item${units === 1 ? '' : 's'}`, amount, currency: CURRENCY } }
}

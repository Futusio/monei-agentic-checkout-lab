export type Product = { name: string; price: number } // price in cents

export const CURRENCY = 'EUR'

// A Map, not an object literal: catalog['constructor'] on an object finds Object's own method.
export const catalog = new Map<string, Product>([
  ['coffee-250g', { name: 'Specialty coffee 250 g', price: 450 }],
  ['filter-papers', { name: 'Filter papers x100', price: 500 }],
  ['hand-grinder', { name: 'Hand grinder', price: 3900 }],
])

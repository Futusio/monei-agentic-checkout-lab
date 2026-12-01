export type Product = { name: string; price: number } // price in cents

export const CURRENCY = 'EUR'

// A Map, not an object literal: catalog['constructor'] on an object finds Object's own method.
// Its order is the order of lines in every order.
export const catalog = new Map<string, Product>([
  ['espresso-blend-250g', { name: 'Espresso blend 250 g', price: 890 }],
  ['ethiopia-250g', { name: 'Ethiopia Guji 250 g', price: 1150 }],
  ['colombia-250g', { name: 'Colombia Huila 250 g', price: 1050 }],
  ['decaf-250g', { name: 'Decaf Colombia 250 g', price: 990 }],
  ['drip-bag', { name: 'Drip coffee bag', price: 90 }],
  ['filter-papers', { name: 'Filter papers x100', price: 450 }],
  ['dripper', { name: 'Pour-over dripper', price: 1900 }],
  ['glass-server', { name: 'Glass server 600 ml', price: 1600 }],
  ['hand-grinder', { name: 'Hand grinder', price: 3900 }],
  ['kettle', { name: 'Gooseneck kettle 0.9 l', price: 4500 }],
  ['scale', { name: 'Coffee scale with timer', price: 2400 }],
  ['milk-jug', { name: 'Milk jug 350 ml', price: 1200 }],
  ['espresso-cup', { name: 'Espresso cup 80 ml', price: 650 }],
  ['chocolate', { name: 'Dark chocolate 70 %', price: 280 }],
  ['cookie', { name: 'Almond cookie', price: 60 }],
])

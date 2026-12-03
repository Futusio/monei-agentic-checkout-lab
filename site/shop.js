// The shop page. It talks to one backend, the chat Lambda, and holds the whole conversation in this tab:
// nothing is stored.
// Every piece of text from the server is put on the page with textContent, never as HTML.
const api = window.SHOP.api
const $ = (id) => document.getElementById(id)
const el = (tag, text, className = '') => Object.assign(document.createElement(tag), { textContent: text, className })

// How a product looks is the page's business, not the shop's API: sku -> [icon, colour group].
const LOOK = {
  'espresso-blend-250g': ['beans', 'coffee'],
  'ethiopia-250g': ['beans', 'coffee'],
  'colombia-250g': ['beans', 'coffee'],
  'decaf-250g': ['beans', 'coffee'],
  'drip-bag': ['drip', 'coffee'],
  'filter-papers': ['filter', 'gear'],
  dripper: ['dripper', 'gear'],
  'glass-server': ['server', 'gear'],
  'hand-grinder': ['grinder', 'gear'],
  kettle: ['kettle', 'gear'],
  scale: ['scale', 'gear'],
  'milk-jug': ['jug', 'gear'],
  'espresso-cup': ['cup', 'gear'],
  chocolate: ['chocolate', 'sweet'],
  cookie: ['cookie', 'sweet'],
}
const SVG = 'http://www.w3.org/2000/svg'
const icon = (name) => {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('class', 'icon')
  const use = document.createElementNS(SVG, 'use')
  use.setAttribute('href', `#i-${name}`)
  svg.append(use)
  return svg
}
const tile = (sku) => {
  const [name, group] = Object.hasOwn(LOOK, sku) ? LOOK[sku] : ['beans', 'coffee']
  const box = el('span', '', `tile ${group}`)
  box.append(icon(name))
  return box
}

// The access code comes after # in the link. A browser never sends that part to a server,
// so the static host does not see it.
let code = decodeURIComponent(location.hash.slice(1))
const turns = [] // { role, text }
let order // the latest order; the only place the approval link lives
let watchUntil = 0

const call = async (method, path, body) => {
  const headers = body ? { 'content-type': 'application/json', 'x-demo-code': code } : {}
  const response = await fetch(api + path, { method, headers, body: body && JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}

const say = (role, text) => {
  $('chat').append(el('li', text, role))
  $('chat').scrollTop = $('chat').scrollHeight
}

// --- catalog: public, no code needed. Cards only: the page has no way to add a product by hand. ---
const cards = new Map() // sku -> its card
const showCatalog = async () => {
  const { body: shop } = await call('GET', '/catalog')
  for (const product of shop.products) {
    const card = el('li')
    const price = el('span', `${product.price} ${shop.currency}`, 'price')
    card.append(tile(product.sku), el('span', product.name, 'name'), price)
    cards.set(product.sku, card)
    $('catalog').append(card)
  }
  $('limits').textContent = `Up to ${shop.maxQuantity} of one product and ${shop.limit} ${shop.currency} per order. `
    + 'The shop enforces this, not the assistant.'
}

// Marks on the catalog what the assistant put in the cart.
const markPicked = (lines) => {
  const picked = new Map(lines.map((line) => [line.sku, line.quantity]))
  for (const [sku, card] of cards) {
    card.querySelector('.badge')?.remove()
    card.classList.toggle('picked', picked.has(sku))
    if (!picked.has(sku)) continue
    const badge = el('span', '', 'badge')
    badge.append(icon('spark'), `× ${picked.get(sku)}`)
    card.append(badge)
  }
}

// --- order panel ---
const LABELS = {
  CREATED: 'Waiting for your approval',
  APPROVED: 'Approved. Waiting for the payment',
  INITIATED: 'Approved. Waiting for the payment',
  CAPTURED: 'Paid',
  FAILED: 'Payment failed. You can try again on the payment page',
  CANCELED: 'Canceled',
  EXPIRED: 'Expired',
  WITHDRAWN: 'Removed',
}
const FINAL = new Set(['CAPTURED', 'CANCELED', 'EXPIRED', 'WITHDRAWN'])

const showOrder = (next) => {
  // A status reply carries no link, so the link of the same order is kept.
  const approvalUrl = next.approvalUrl ?? (order?.intentId === next.intentId ? order.approvalUrl : undefined)
  if (order?.intentId !== next.intentId) watchUntil = Date.now() + 20 * 60_000
  order = { ...next, approvalUrl }

  $('lines').replaceChildren(...order.lines.map((line) => {
    const row = el('li')
    const amount = el('span', `${line.amount} ${order.currency}`, 'amount')
    row.append(tile(line.sku), el('span', `${line.quantity} × ${line.name}`), amount)
    return row
  }))
  markPicked(order.lines)
  $('total').textContent = `${order.total} ${order.currency}`
  $('status').textContent = LABELS[order.status] ?? order.status
  $('status').className = order.status === 'CAPTURED' ? 'paid' : FINAL.has(order.status) ? 'dead' : ''

  // Only an https link from our backend becomes a button. javascript: or anything else is ignored.
  const link = !FINAL.has(order.status) && approvalUrl?.startsWith('https://') ? approvalUrl : undefined
  $('approve').hidden = !link
  if (link) $('approve').href = link
  $('approve').textContent = order.status === 'CREATED' ? 'Approve and pay' : 'Open the payment page'
  $('order').hidden = false
  $('empty').hidden = true
}

// The assistant cleared the cart: back to the empty state.
const clearOrder = () => {
  order = undefined
  markPicked([])
  $('order').hidden = true
  $('empty').hidden = false
}

// The page asks the shop for the status, not the assistant: no model call, no cost,
// no room to be told a wrong status.
setInterval(async () => {
  if (!order || FINAL.has(order.status) || Date.now() > watchUntil || document.hidden) return
  const { body } = await call('POST', '/status', { intentId: order.intentId }).catch(() => ({ body: {} }))
  if (body.ok && body.intentId === order?.intentId) showOrder(body)
}, 3000)

// --- chat ---
const ERRORS = {
  401: 'The access code is missing or wrong.',
  429: 'The demo has reached its daily limit. Please come back tomorrow.',
}

// requestId is made once per message. "Try again" reuses it, and the shop turns it into the order's
// idempotency key, so a request whose answer was lost cannot create a second order.
const send = async (requestId) => {
  $('send').disabled = true
  const wait = el('li', 'Putting your order together…', 'wait')
  $('chat').append(wait)
  $('chat').scrollTop = $('chat').scrollHeight
  try {
    const messages = turns.slice(-39) // the backend accepts 40 turns, starting with the customer's
    while (messages[0].role !== 'user') messages.shift()
    const { status, body } = await call('POST', '/chat', { requestId, intentId: order?.intentId, messages })
    wait.remove()
    if (status !== 200) throw status
    turns.push({ role: 'assistant', text: body.reply })
    say('assistant', body.reply)
    if (body.order?.status === 'WITHDRAWN') clearOrder()
    else if (body.order) showOrder(body.order)
  } catch (problem) {
    wait.remove()
    const line = el('li', `${ERRORS[problem] ?? 'The assistant is unavailable.'} `, 'error')
    const retry = el('button', 'Try again')
    retry.onclick = () => {
      line.remove()
      send(requestId)
    }
    line.append(retry)
    $('chat').append(line)
    if (problem === 401) $('gate').hidden = false
  }
  $('send').disabled = false
}

$('form').onsubmit = (event) => {
  event.preventDefault()
  const text = $('input').value.trim()
  if (!text || $('send').disabled) return
  $('input').value = ''
  turns.push({ role: 'user', text })
  say('user', text)
  send(crypto.randomUUID())
}
// Ready-made requests. They go through the assistant like any typed text: still no way around it.
for (const idea of $('ideas').children) {
  idea.onclick = () => {
    $('input').value = idea.textContent
    $('form').requestSubmit()
  }
}
$('input').onkeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    $('form').requestSubmit()
  }
}

$('gate').onsubmit = (event) => {
  event.preventDefault()
  code = $('code').value.trim()
  $('gate').hidden = true
}
$('gate').hidden = Boolean(code)

showCatalog().catch(() => say('error', 'The shop is unavailable.'))

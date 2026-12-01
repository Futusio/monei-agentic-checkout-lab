// The shop page. It talks to one backend, the chat Lambda, and holds the whole conversation in this tab: nothing is stored.
// Every piece of text from the server is put on the page with textContent, never as HTML.
const api = window.SHOP.api
const $ = (id) => document.getElementById(id)
const el = (tag, text, className = '') => Object.assign(document.createElement(tag), { textContent: text, className })

// The access code comes after # in the link. A browser never sends that part to a server, so GitHub Pages does not see it.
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

// --- catalog: public, no code needed ---
const showCatalog = async () => {
  const { body: shop } = await call('GET', '/catalog')
  for (const product of shop.products) {
    const button = el('button')
    button.type = 'button'
    button.append(el('span', product.name), el('span', `${product.price} ${shop.currency}`))
    button.onclick = () => {
      $('input').value += `${$('input').value ? ', ' : ''}1 ${product.name}`
      $('input').focus()
    }
    const item = el('li')
    item.append(button)
    $('catalog').append(item)
  }
  $('limits').textContent = `The shop accepts up to ${shop.maxQuantity} of one product and ${shop.limit} ${shop.currency} per order. The shop enforces this, not the assistant.`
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
}
const FINAL = new Set(['CAPTURED', 'CANCELED', 'EXPIRED'])

const showOrder = (next) => {
  // A status reply carries no link, so the link of the same order is kept.
  const approvalUrl = next.approvalUrl ?? (order?.intentId === next.intentId ? order.approvalUrl : undefined)
  if (order?.intentId !== next.intentId) watchUntil = Date.now() + 20 * 60_000
  order = { ...next, approvalUrl }

  $('lines').replaceChildren(...order.lines.map((line) => {
    const row = el('tr')
    row.append(el('td', `${line.quantity} x ${line.name}`), el('td', `${line.amount} ${order.currency}`))
    return row
  }))
  $('total').textContent = `${order.total} ${order.currency}`
  $('status').textContent = LABELS[order.status] ?? order.status
  $('status').className = order.status === 'CAPTURED' ? 'paid' : FINAL.has(order.status) ? 'dead' : ''

  // Only an https link from our backend becomes a button. javascript: or anything else is ignored.
  const link = !FINAL.has(order.status) && approvalUrl?.startsWith('https://') ? approvalUrl : undefined
  $('approve').hidden = !link
  if (link) $('approve').href = link
  $('approve').textContent = order.status === 'CREATED' ? 'Approve and pay' : 'Open the payment page'
  $('order').hidden = false
}

// The page asks the shop for the status, not the assistant: no model call, no cost, no room to be told a wrong status.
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
  try {
    const messages = turns.slice(-39) // the backend accepts 40 turns, starting with the customer's
    while (messages[0].role !== 'user') messages.shift()
    const { status, body } = await call('POST', '/chat', { requestId, intentId: order?.intentId, messages })
    if (status !== 200) throw status
    turns.push({ role: 'assistant', text: body.reply })
    say('assistant', body.reply)
    if (body.order) showOrder(body.order)
  } catch (problem) {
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

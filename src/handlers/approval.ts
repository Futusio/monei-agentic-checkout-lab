import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda'
import type { Intent, Status } from '../domain/intent'
import { SELLER, TEST_MODE } from '../domain/guardrail'
import { toDecimalString } from '../domain/money'
import { verifyToken } from '../domain/token'
import { env, secret } from '../lib/config'
import { escape, page } from '../lib/html'
import { monei } from '../lib/monei'
import { getIntent, nowSeconds, transition } from '../lib/store'

const HEADLINE: Record<Status, string> = {
  CREATED: 'Approve this purchase',
  APPROVED: 'Starting the payment',
  INITIATED: 'Waiting for the payment',
  CAPTURED: 'Payment received',
  FAILED: 'Payment failed',
  CANCELED: 'Payment canceled',
  EXPIRED: 'Payment expired',
  WITHDRAWN: 'This order was replaced or removed',
}
const FORM = '<form method="post"><button>Approve and pay</button></form>'
// MONEI keeps an unpaid payment open for 7 days by default. An order approved for a few minutes must not stay payable for a week.
const PAYMENT_TTL = 30 * 60
const time = (seconds: number): string => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`

// GET only shows. Mail scanners and link previews fetch URLs; a GET that approved would let them spend money.
const show = (intent: Intent): APIGatewayProxyResultV2 => {
  const lines = intent.lines.map((line) =>
    `<tr><td>${line.quantity} x ${escape(line.name)}</td><td>${toDecimalString(line.amount)}</td></tr>`).join('')
  const rows: [string, string | undefined][] = [
    ['Status', intent.status],
    ['Order', intent.intentId],
    ['Payment', intent.paymentId],
    ['Result code', intent.statusCode],
    ['Created', time(intent.createdAt)],
    ['Updated', time(intent.updatedAt)],
  ]
  const details = rows.filter(([, value]) => value).map(([name, value]) => `<dt>${name}</dt><dd>${escape(value!)}</dd>`).join('')
  const payable = (intent.status === 'INITIATED' || intent.status === 'FAILED') && intent.paymentUrl
  const label = intent.status === 'FAILED' ? 'Try the payment again' : 'Continue to payment'
  const action = intent.status === 'CREATED' ? FORM
    : payable ? `<a class="pay" href="${escape(intent.paymentUrl!)}">${label}</a>` : ''
  // Still open: the result arrives by webhook a few seconds after the human returns, so the page reloads itself.
  const open = intent.status === 'APPROVED' || intent.status === 'INITIATED'
  const total = `${toDecimalString(intent.amount)} ${escape(intent.currency)}`
  // Seller, lines and total sit on one screen with the button: what the human agrees to pay, and to whom.
  const body = `<h1>${HEADLINE[intent.status]}</h1><p class="payee">Pay to ${escape(SELLER)}. Total, taxes included:</p>
<p class="total">${total}</p><table>${lines}</table><dl>${details}</dl>${action}<p class="note">${TEST_MODE}</p>`
  return page(200, body, open ? 3 : undefined)
}

// The human's side. Public URL; the signed token in the path is the only credential.
export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const token = event.rawPath.replace(/^\/a\//, '')
  const link = verifyToken(await secret('APPROVAL_SECRET_PARAM'), token, nowSeconds())
  const intent = link ? await getIntent(link.intentId) : undefined
  // An expired link can no longer approve. It still shows the result: MONEI sends the human back here after paying.
  if (!intent || (link?.expired && intent.status === 'CREATED')) {
    return page(403, '<p>This approval link is invalid or has expired.</p>')
  }

  if (event.requestContext.http.method !== 'POST') return show(intent)

  // Only one request can move CREATED -> APPROVED, so a double click creates one payment.
  // The loser is sent back to GET, which shows how far the winner got and links to its payment page.
  if (!(await transition(intent.intentId, 'APPROVED'))) return { statusCode: 303, headers: { location: event.rawPath } }

  try {
    const here = `https://${event.requestContext.domainName}${event.rawPath}`
    const payment = await (await monei()).payments.create({
      amount: intent.amount,
      currency: intent.currency,
      orderId: intent.intentId, // our key on MONEI's side: the webhook finds the intent by it
      description: intent.description,
      expireAt: nowSeconds() + PAYMENT_TTL,
      callbackUrl: env('WEBHOOK_URL'),
      completeUrl: here,
      failUrl: here,
      cancelUrl: here,
    })
    const paymentUrl = payment.nextAction?.redirectUrl
    if (!payment.id || !paymentUrl) throw new Error('MONEI returned no payment page')
    await transition(intent.intentId, 'INITIATED', { paymentId: payment.id, paymentUrl })
    return { statusCode: 303, headers: { location: paymentUrl, 'referrer-policy': 'no-referrer' } }
  } catch (error) {
    // Nobody received a payment page, so nobody can pay: closing the intent is safe even if MONEI did create it.
    console.error(JSON.stringify({ msg: 'payment not started', intentId: intent.intentId, error: String(error) }))
    await transition(intent.intentId, 'FAILED', { statusCode: 'NOT_STARTED' })
    return page(502, '<p>The payment could not be started. Ask the agent to start a new purchase.</p>')
  }
}

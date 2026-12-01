import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type Ask, type Backend, converse, withoutLink } from '../src/domain/agent'
import { APPROVAL_LINK, calls, created, says } from './helpers'

// The model and the intent Lambda are both scripted: these tests are about what our loop does between them.
const ask = vi.fn<Ask>()
const backend = vi.fn<Backend>()
const requestId = '7f0c1f0e-6d1c-4c58-9a57-2f1f3c0b8a11'
const turns = [{ role: 'user' as const, text: '5 drip bags please' }]
const cart = [{ sku: 'drip-bag', quantity: 5 }]
const toolResults = () => JSON.stringify(ask.mock.calls.at(-1)?.[0].messages.at(-1)?.content)

beforeEach(() => {
  ask.mockReset()
  backend.mockReset().mockResolvedValue(created)
})

describe('agent loop', () => {
  it('returns a plain answer without touching the shop', async () => {
    ask.mockResolvedValueOnce(says('We have fifteen products.'))
    expect(await converse(ask, backend, { turns, requestId })).toEqual({ reply: 'We have fifteen products.', order: undefined })
    expect(backend).not.toHaveBeenCalled()
  })

  it('runs create_order, gives the order with its link to the browser and the order without it to the model', async () => {
    ask.mockResolvedValueOnce(calls('create_order', { items: cart })).mockResolvedValueOnce(says('Your order is ready to approve.'))
    const outcome = await converse(ask, backend, { turns, requestId })

    expect(backend).toHaveBeenCalledExactlyOnceWith({ action: 'create', items: cart, idempotencyKey: `${requestId}:0` })
    expect(outcome).toEqual({ reply: 'Your order is ready to approve.', order: created })
    expect(outcome.order).toHaveProperty('approvalUrl', APPROVAL_LINK)
    // Everything the model was ever sent, across both rounds: no link, no token.
    expect(JSON.stringify(ask.mock.calls)).not.toMatch(/approvalUrl|approval\.test|signature/)
    expect(toolResults()).toContain('"total\\":\\"4.50\\"')
  })

  it('withoutLink drops the approval link and nothing else', () => {
    const { approvalUrl: _link, ...rest } = created
    expect(withoutLink(created)).toEqual(rest)
    expect(withoutLink({ ok: false, code: 'OVER_LIMIT' })).toEqual({ ok: false, code: 'OVER_LIMIT' })
  })

  it('offers the model no way to name a price', async () => {
    ask.mockResolvedValueOnce(says('ok'))
    await converse(ask, backend, { turns, requestId })
    const schemas = JSON.stringify(ask.mock.calls[0]?.[0].tools?.map((tool) => 'input_schema' in tool && tool.input_schema))
    expect(schemas).toContain('"sku"')
    expect(schemas).not.toMatch(/price|amount|total|currency|discount/i)
  })

  it('passes a refusal back to the model as an error and returns no order', async () => {
    backend.mockResolvedValueOnce({ ok: false, code: 'OVER_LIMIT' })
    ask.mockResolvedValueOnce(calls('create_order', { items: [{ sku: 'kettle', quantity: 4 }] })).mockResolvedValueOnce(says('That is over the limit.'))
    expect(await converse(ask, backend, { turns, requestId })).toEqual({ reply: 'That is over the limit.', order: undefined })
    expect(ask.mock.calls[1]?.[0].messages.at(-1)?.content).toMatchObject([{ type: 'tool_result', tool_use_id: 'tu_1', is_error: true }])
    expect(toolResults()).toContain('OVER_LIMIT')
  })

  it('gives every order created in one request its own idempotency key', async () => {
    ask.mockResolvedValueOnce(calls('create_order', { items: cart })).mockResolvedValueOnce(calls('create_order', { items: cart }, 'tu_2')).mockResolvedValueOnce(says('done'))
    await converse(ask, backend, { turns, requestId })
    expect(backend.mock.calls.map(([payload]) => (payload as { idempotencyKey: string }).idempotencyKey)).toEqual([`${requestId}:0`, `${requestId}:1`])
  })

  it('reads the status of the order the browser named, or of the one just created', async () => {
    const paid = { ...created, status: 'CAPTURED' as const, approvalUrl: undefined }
    backend.mockResolvedValue(paid)
    ask.mockResolvedValueOnce(calls('get_order_status', {})).mockResolvedValueOnce(says('It is paid.'))
    expect(await converse(ask, backend, { turns, requestId, intentId: 'in_1' })).toMatchObject({ order: { status: 'CAPTURED' } })
    expect(backend).toHaveBeenCalledExactlyOnceWith({ action: 'status', intentId: 'in_1' })
  })

  it.each([
    ['get_order_status', 'NO_ORDER'], // nothing was ordered yet
    ['refund_order', 'UNKNOWN_TOOL'],
  ])('answers %s with %s without calling the shop', async (tool, code) => {
    ask.mockResolvedValueOnce(calls(tool, {})).mockResolvedValueOnce(says('sorry'))
    await converse(ask, backend, { turns, requestId })
    expect(backend).not.toHaveBeenCalled()
    expect(toolResults()).toContain(code)
  })

  it('leaves a malformed tool call to the guardrail instead of crashing', async () => {
    backend.mockResolvedValueOnce({ ok: false, code: 'BAD_REQUEST' })
    ask.mockResolvedValueOnce(calls('create_order', null)).mockResolvedValueOnce(says('sorry'))
    await converse(ask, backend, { turns, requestId })
    expect(backend).toHaveBeenCalledWith({ action: 'create', items: undefined, idempotencyKey: `${requestId}:0` })
  })

  it('stops a model that never stops calling tools', async () => {
    ask.mockResolvedValue(calls('get_order_status', {}))
    expect((await converse(ask, backend, { turns, requestId })).reply).toMatch(/could not finish/)
    expect(ask).toHaveBeenCalledTimes(4)
  })
})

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

  it('sends the customer\'s budget to the shop and retries smaller when the shop says OVER_BUDGET', async () => {
    backend.mockResolvedValueOnce({ ok: false, code: 'OVER_BUDGET', total: '7.00' }).mockResolvedValueOnce(created)
    ask.mockResolvedValueOnce(calls('create_order', { items: [{ sku: 'chocolate', quantity: 2 }, ...cart], budget_cents: 500 }))
      .mockResolvedValueOnce(calls('create_order', { items: cart, budget_cents: 500 }, 'tu_2')).mockResolvedValueOnce(says('Done, 4.50.'))
    expect((await converse(ask, backend, { turns, requestId })).order).toMatchObject({ total: '4.50' })
    expect(backend.mock.calls.map(([payload]) => (payload as { budget: number }).budget)).toEqual([500, 500])
    expect(JSON.stringify(ask.mock.calls[1]?.[0].messages[2]?.content)).toContain('7.00') // the first tool result: the model learns by how much it missed
  })

  it('a new order replaces the one on the page, and a second one in the same request replaces the first', async () => {
    backend.mockResolvedValueOnce({ ...created, approvalUrl: undefined }) // the status read
      .mockResolvedValueOnce({ ...created, intentId: 'in_2' }).mockResolvedValueOnce({ ...created, intentId: 'in_3' })
    ask.mockResolvedValueOnce(calls('create_order', { items: cart })).mockResolvedValueOnce(calls('create_order', { items: cart }, 'tu_2')).mockResolvedValueOnce(says('done'))
    await converse(ask, backend, { turns, requestId, intentId: 'in_1' })
    expect(backend.mock.calls.slice(1).map(([payload]) => (payload as { replaces: string }).replaces)).toEqual(['in_1', 'in_2'])
  })

  it('clear_order withdraws the order the page shows, never one the model names', async () => {
    backend.mockResolvedValueOnce({ ...created, approvalUrl: undefined }).mockResolvedValueOnce({ ...created, status: 'WITHDRAWN', approvalUrl: undefined })
    ask.mockResolvedValueOnce(calls('clear_order', { intentId: 'in_someone_else' })).mockResolvedValueOnce(says('Cleared.'))
    expect((await converse(ask, backend, { turns, requestId, intentId: 'in_1' })).order).toMatchObject({ intentId: 'in_1', status: 'WITHDRAWN' })
    expect(backend).toHaveBeenLastCalledWith({ action: 'withdraw', intentId: 'in_1' })
  })

  it('clear_order with nothing on the page does not call the shop', async () => {
    ask.mockResolvedValueOnce(calls('clear_order', {})).mockResolvedValueOnce(says('Nothing to clear.'))
    await converse(ask, backend, { turns, requestId })
    expect(backend).not.toHaveBeenCalled()
    expect(toolResults()).toContain('NO_ORDER')
  })

  it('gives every order created in one request its own idempotency key', async () => {
    ask.mockResolvedValueOnce(calls('create_order', { items: cart })).mockResolvedValueOnce(calls('create_order', { items: cart }, 'tu_2')).mockResolvedValueOnce(says('done'))
    await converse(ask, backend, { turns, requestId })
    expect(backend.mock.calls.map(([payload]) => (payload as { idempotencyKey: string }).idempotencyKey)).toEqual([`${requestId}:0`, `${requestId}:1`])
  })

  it('tells the model which order is on the page, read from the shop and not from the browser', async () => {
    backend.mockResolvedValueOnce({ ...created, approvalUrl: undefined })
    ask.mockResolvedValueOnce(says('You have 5 drip bags waiting.'))
    await converse(ask, backend, { turns, requestId, intentId: 'in_1' })
    expect(backend).toHaveBeenCalledExactlyOnceWith({ action: 'status', intentId: 'in_1' })
    expect(ask.mock.calls[0]?.[0].system).toMatch(/status CREATED:\n- 5 x drip-bag\ncreate_order replaces it/)
  })

  it('tells the model that an order past approval cannot be changed', async () => {
    backend.mockResolvedValueOnce({ ...created, status: 'CAPTURED' as const, approvalUrl: undefined })
    ask.mockResolvedValueOnce(says('It is paid.'))
    await converse(ask, backend, { turns, requestId, intentId: 'in_1' })
    expect(ask.mock.calls[0]?.[0].system).toMatch(/status CAPTURED:[^]*cannot be changed/)
  })

  it('says nothing about an order when the browser names none or an unknown one', async () => {
    backend.mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND' })
    ask.mockResolvedValue(says('ok'))
    await converse(ask, backend, { turns, requestId, intentId: 'in_gone' })
    await converse(ask, backend, { turns, requestId })
    expect(ask.mock.calls.map(([request]) => request.system).join()).not.toMatch(/on the customer's page/)
  })

  it('treats a withdrawn order as an empty page', async () => {
    backend.mockResolvedValueOnce({ ...created, status: 'WITHDRAWN', approvalUrl: undefined }).mockResolvedValueOnce(created)
    ask.mockResolvedValueOnce(calls('create_order', { items: cart })).mockResolvedValueOnce(says('done'))
    await converse(ask, backend, { turns, requestId, intentId: 'in_1' })
    expect(ask.mock.calls[0]?.[0].system).not.toMatch(/on the customer's page/)
    expect(backend.mock.calls[1]?.[0]).toMatchObject({ action: 'create', replaces: undefined })
  })

  it('answers a tool it does not have with UNKNOWN_TOOL without calling the shop', async () => {
    ask.mockResolvedValueOnce(calls('refund_order', {})).mockResolvedValueOnce(says('sorry'))
    await converse(ask, backend, { turns, requestId })
    expect(backend).not.toHaveBeenCalled()
    expect(toolResults()).toContain('UNKNOWN_TOOL')
  })

  it('leaves a malformed tool call to the guardrail instead of crashing', async () => {
    backend.mockResolvedValueOnce({ ok: false, code: 'BAD_REQUEST' })
    ask.mockResolvedValueOnce(calls('create_order', null)).mockResolvedValueOnce(says('sorry'))
    await converse(ask, backend, { turns, requestId })
    expect(backend).toHaveBeenCalledWith({ action: 'create', items: undefined, idempotencyKey: `${requestId}:0` })
  })

  it('stops a model that never stops calling tools', async () => {
    ask.mockResolvedValue(calls('refund_order', {}))
    expect((await converse(ask, backend, { turns, requestId })).reply).toMatch(/could not finish/)
    expect(ask).toHaveBeenCalledTimes(4)
  })
})

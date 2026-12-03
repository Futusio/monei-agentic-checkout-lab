import type { SQSBatchResponse, SQSEvent } from 'aws-lambda'
import { z } from 'zod'
import { decide } from '../domain/reconcile'
import { getIntent, transition } from '../lib/store'

// Only the fields we act on. The rest of the payment (phone, IP, ...) is never parsed or logged.
const Payment = z.object({
  id: z.string(),
  orderId: z.string(),
  status: z.string(),
  amount: z.number().int(),
  currency: z.string(),
  statusCode: z.string().nullish(),
})

const apply = async (body: string): Promise<void> => {
  const payment = Payment.parse(JSON.parse(body))
  const decision = decide(await getIntent(payment.orderId), payment)
  console.log(JSON.stringify({ intentId: payment.orderId, paymentId: payment.id, monei: payment.status, ...decision }))
  if (decision.do === 'reject') throw new Error(decision.why)
  if (decision.do === 'ignore') return
  const facts = { paymentId: payment.id, statusCode: payment.statusCode ?? undefined }
  const moved = await transition(payment.orderId, decision.to, facts)
  // Another delivery changed the intent between our read and our write. Retry: decide() will see the new state.
  if (!moved) throw new Error('intent changed concurrently')
}

// Each record succeeds or fails alone. A failed one returns to the queue, and after 5 receives lands in the DLQ.
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = []
  for (const record of event.Records) {
    try {
      await apply(record.body)
    } catch (error) {
      console.error(JSON.stringify({ msg: 'record failed', messageId: record.messageId, error: String(error) }))
      batchItemFailures.push({ itemIdentifier: record.messageId })
    }
  }
  return { batchItemFailures }
}

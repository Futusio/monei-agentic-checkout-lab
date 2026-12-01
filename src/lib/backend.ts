import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import type { Backend } from '../domain/agent'
import { env } from './config'

const lambda = new LambdaClient({})

// The intent Lambda has no public URL. chat reaches it with IAM, and its role may invoke that one function only.
export const backend: Backend = async (payload) => {
  const result = await lambda.send(new InvokeCommand({ FunctionName: env('INTENT_FUNCTION'), Payload: JSON.stringify(payload) }))
  if (result.FunctionError || !result.Payload) throw new Error(`intent function failed: ${result.FunctionError ?? 'empty reply'}`)
  return JSON.parse(Buffer.from(result.Payload).toString('utf8'))
}

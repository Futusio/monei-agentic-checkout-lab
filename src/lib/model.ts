import Anthropic from '@anthropic-ai/sdk'
import type { Ask } from '../domain/agent'
import { env, secret } from './config'

// timeout and maxRetries are set so that 4 rounds fit inside the Lambda timeout (60 s). The SDK default is 10 minutes.
export const ask: Ask = async (request) => {
  const client = new Anthropic({ apiKey: await secret('ANTHROPIC_KEY_PARAM'), timeout: 12_000, maxRetries: 0 })
  return client.messages.create({ model: env('MODEL'), max_tokens: 600, ...request })
}

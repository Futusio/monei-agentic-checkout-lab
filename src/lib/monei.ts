import { Monei } from '@monei-js/node-sdk'
import { secret } from './config'

// The SDK sets no HTTP timeout. Without one a slow MONEI would outlive the Lambda (10 s),
// which would be killed before it could close the intent.
export const monei = async (): Promise<Monei> => new Monei(await secret('MONEI_KEY_PARAM'), { timeout: 5000 })

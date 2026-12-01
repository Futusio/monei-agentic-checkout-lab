import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'

const ssm = new SSMClient({})
const TTL_MS = 5 * 60_000 // a rotated secret is picked up within 5 minutes, without a redeploy
const cache = new Map<string, { at: number; value: Promise<string> }>()

export const env = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`missing env var ${name}`)
  return value
}

// Secrets live in SSM, not in env vars: env vars show up in the console and in Terraform state.
// Module scope outlives one invocation, so a warm Lambda asks SSM once per TTL, not once per request.
export const secret = (paramEnvVar: string): Promise<string> => {
  const Name = env(paramEnvVar)
  const hit = cache.get(Name)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const value = ssm.send(new GetParameterCommand({ Name, WithDecryption: true })).then((r) => {
    if (!r.Parameter?.Value) throw new Error(`empty SSM parameter ${Name}`)
    return r.Parameter.Value
  })
  value.catch(() => cache.delete(Name)) // do not cache a failure
  cache.set(Name, { at: Date.now(), value })
  return value
}

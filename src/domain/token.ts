import { createHmac, timingSafeEqual } from 'node:crypto'

export const TTL_SECONDS = 15 * 60

const mac = (secret: string, payload: string): string =>
  createHmac('sha256', secret).update(payload).digest('base64url')

// Stateless approval link: "<intentId>.<expiresAt>.<hmac>". Nothing to store, nothing to leak from the table.
export const signToken = (secret: string, intentId: string, now: number): string => {
  const payload = `${intentId}.${now + TTL_SECONDS}`
  return `${payload}.${mac(secret, payload)}`
}

// undefined = forged or malformed. An expired token is still genuine: what it may do is the caller's decision.
export const verifyToken = (secret: string, token: string, now: number): { intentId: string; expired: boolean } | undefined => {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  const [intentId, expiresAt, signature] = parts as [string, string, string]
  const expected = Buffer.from(mac(secret, `${intentId}.${expiresAt}`))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  return { intentId, expired: Number(expiresAt) <= now }
}

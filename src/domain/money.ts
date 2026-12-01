// Money is integer minor units (cents) from the catalog to MONEI. A float never touches an amount.
export const toDecimalString = (minor: number): string => {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new RangeError(`not minor units: ${minor}`)
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`
}

import { createHash, createPublicKey } from 'node:crypto'

try {
  const pin = process.env.VITE_OFFLINE_PERMIT_PUBLIC_KEY ?? ''
  if (!/^[A-Za-z0-9_-]+$/.test(pin) || pin.length > 128) throw new Error()
  const der = Buffer.from(pin, 'base64url')
  if (der.toString('base64url') !== pin) throw new Error()
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
      !key.export({ format: 'der', type: 'spki' }).equals(der)) throw new Error()
  console.log(createHash('sha256').update(der).digest('hex'))
} catch {
  console.error('Expected a canonical base64url P-256 DER SPKI public key.')
  process.exitCode = 1
}

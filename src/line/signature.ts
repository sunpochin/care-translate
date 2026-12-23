const toBase64 = (bytes: ArrayBuffer): string => {
  const binary = String.fromCharCode(...new Uint8Array(bytes))
  return btoa(binary)
}

const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return mismatch === 0
}

export const verifyLineSignature = async (
  rawBody: string,
  signatureHeader: string | null,
  channelSecret: string
): Promise<boolean> => {
  if (!signatureHeader) return false
  if (!channelSecret) return false

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )

  const signatureBytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody))
  const expected = toBase64(signatureBytes)

  return timingSafeEqual(expected, signatureHeader)
}

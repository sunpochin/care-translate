import { describe, it, expect } from "vitest"
import { verifyLineSignature } from "../../src/line/signature"

const CHANNEL_SECRET = "test-channel-secret"

const computeValidSignature = async (rawBody: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(CHANNEL_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const bytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

describe("verifyLineSignature", () => {
  it("accepts a correctly signed body", async () => {
    const rawBody = JSON.stringify({ events: [] })
    const signature = await computeValidSignature(rawBody)

    const result = await verifyLineSignature(rawBody, signature, CHANNEL_SECRET)

    expect(result).toBe(true)
  })

  it("rejects a missing signature header", async () => {
    const rawBody = JSON.stringify({ events: [] })

    const result = await verifyLineSignature(rawBody, null, CHANNEL_SECRET)

    expect(result).toBe(false)
  })

  it("rejects a tampered body", async () => {
    const rawBody = JSON.stringify({ events: [] })
    const signature = await computeValidSignature(rawBody)
    const tamperedBody = JSON.stringify({ events: [{ type: "message" }] })

    const result = await verifyLineSignature(tamperedBody, signature, CHANNEL_SECRET)

    expect(result).toBe(false)
  })

  it("rejects an empty body with a stale signature", async () => {
    const signature = await computeValidSignature("something")

    const result = await verifyLineSignature("", signature, CHANNEL_SECRET)

    expect(result).toBe(false)
  })

  it("fails closed instead of throwing when the channel secret is misconfigured as empty", async () => {
    const rawBody = JSON.stringify({ events: [] })
    const signature = await computeValidSignature(rawBody)

    const result = await verifyLineSignature(rawBody, signature, "")

    expect(result).toBe(false)
  })
})

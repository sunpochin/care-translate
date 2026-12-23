import { describe, it, expect } from "vitest"
import app from "../../src/index"

describe("GET /health", () => {
  it("returns ok status without requiring any env bindings", async () => {
    const response = await app.request("/health")

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ ok: true, service: "indo-tw-translate-bot" })
  })
})

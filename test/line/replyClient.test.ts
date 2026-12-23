import { describe, it, expect, vi, afterEach } from "vitest"
import { replyMessage } from "../../src/line/replyClient"

describe("replyMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends the exact JSON shape LINE's Reply API expects", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await replyMessage("reply-token-1", "halo", "test-access-token")

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]

    expect(url).toBe("https://api.line.me/v2/bot/message/reply")
    expect(init.method).toBe("POST")
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer test-access-token"
    })
    expect(JSON.parse(init.body as string)).toEqual({
      replyToken: "reply-token-1",
      messages: [{ type: "text", text: "halo" }]
    })
  })

  it("returns true when LINE responds ok", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))

    const result = await replyMessage("reply-token-1", "halo", "test-access-token")

    expect(result).toBe(true)
  })

  it("returns false when LINE responds with a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }))

    const result = await replyMessage("reply-token-1", "halo", "test-access-token")

    expect(result).toBe(false)
  })
})

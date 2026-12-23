import { describe, it, expect, vi, afterEach } from "vitest"
import { pushMessage } from "../../src/line/pushClient"

describe("pushMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends the exact JSON shape LINE's Push API expects", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await pushMessage("U-alert-user", "halo", "test-access-token")

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]

    expect(url).toBe("https://api.line.me/v2/bot/message/push")
    expect(init.method).toBe("POST")
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer test-access-token"
    })
    expect(JSON.parse(init.body as string)).toEqual({
      to: "U-alert-user",
      messages: [{ type: "text", text: "halo" }]
    })
  })

  it("returns true when LINE responds ok", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))

    const result = await pushMessage("U-alert-user", "halo", "test-access-token")

    expect(result).toBe(true)
  })

  it("returns false when LINE responds with a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }))

    const result = await pushMessage("U-alert-user", "halo", "test-access-token")

    expect(result).toBe(false)
  })
})

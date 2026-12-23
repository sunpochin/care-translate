import { describe, it, expect, vi, afterEach } from "vitest"
import { fetchAudioContent, fetchPhotoContent } from "../../src/line/contentClient"

describe("fetchAudioContent", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("fetches from the correct endpoint with the auth header", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Map([["content-type", "audio/x-m4a"]]),
      arrayBuffer: async () => bytes.buffer
    })
    vi.stubGlobal("fetch", fetchSpy)

    await fetchAudioContent("msg-1", "test-access-token")

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api-data.line.me/v2/bot/message/msg-1/content")
    expect(init.headers).toEqual({ Authorization: "Bearer test-access-token" })
  })

  it("returns base64-encoded content and normalizes m4a to audio/aac", async () => {
    const bytes = new Uint8Array([72, 101, 108, 108, 111]) // "Hello"
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map([["content-type", "audio/x-m4a"]]),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result).not.toBeNull()
    expect(result!.mimeType).toBe("audio/aac")
    expect(atob(result!.base64Data)).toBe("Hello")
  })

  it("passes through a content-type Gemini already recognizes, stripping charset params", async () => {
    const bytes = new Uint8Array([1])
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map([["content-type", "audio/aac; charset=binary"]]),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result!.mimeType).toBe("audio/aac")
  })

  it("defaults to audio/aac when there is no content-type header", async () => {
    const bytes = new Uint8Array([1])
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map(),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result!.mimeType).toBe("audio/aac")
  })

  it("correctly encodes content larger than one chunk without stack overflow", async () => {
    const bytes = new Uint8Array(20000).fill(65) // larger than the 8192 chunk size
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map([["content-type", "audio/aac"]]),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result).not.toBeNull()
    const decoded = atob(result!.base64Data)
    expect(decoded.length).toBe(20000)
  })

  it("returns null when LINE responds with a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result).toBeNull()
  })

  it("returns null without throwing when fetch itself throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network error")))

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result).toBeNull()
  })
})

describe("fetchPhotoContent", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("fetches from the correct endpoint with the auth header", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Map([["content-type", "image/jpeg"]]),
      arrayBuffer: async () => bytes.buffer
    })
    vi.stubGlobal("fetch", fetchSpy)

    await fetchPhotoContent("msg-2", "test-access-token")

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api-data.line.me/v2/bot/message/msg-2/content")
    expect(init.headers).toEqual({ Authorization: "Bearer test-access-token" })
  })

  it("returns base64-encoded content with the content-type from LINE", async () => {
    const bytes = new Uint8Array([72, 101, 108, 108, 111]) // "Hello"
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map([["content-type", "image/jpeg"]]),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result).not.toBeNull()
    expect(result!.mimeType).toBe("image/jpeg")
    expect(atob(result!.base64Data)).toBe("Hello")
  })

  it("strips charset params from the content-type", async () => {
    const bytes = new Uint8Array([1])
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map([["content-type", "image/png; charset=binary"]]),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result!.mimeType).toBe("image/png")
  })

  it("defaults to image/jpeg when there is no content-type header", async () => {
    const bytes = new Uint8Array([1])
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map(),
        arrayBuffer: async () => bytes.buffer
      })
    )

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result!.mimeType).toBe("image/jpeg")
  })

  it("returns null when LINE responds with a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result).toBeNull()
  })

  it("returns null without throwing when fetch itself throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network error")))

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result).toBeNull()
  })
})

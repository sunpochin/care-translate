// 檔案用途：驗證 LINE 內容下載的逾時與大小上限，確保卡住或超大的檔案會被放棄並回 null。
// 所在層：test/line，contentClient 的 focused 單元測試；基本取檔行為仍在 contentClient.test.ts。
// 主要關聯：測試 src/line/contentClient.ts 的 CONTENT_FETCH_TIMEOUT_MS／MAX_CONTENT_BYTES；
//           回 null 時由 audioHandler／photoHandler 回覆既有的「無法取得」提示。

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import {
  CONTENT_FETCH_TIMEOUT_MS,
  MAX_CONTENT_BYTES,
  fetchAudioContent,
  fetchPhotoContent
} from "../../src/line/contentClient"

const loggedTypes = (): string[] =>
  vi.mocked(console.log).mock.calls.map((call) => JSON.parse(String(call[0])).type as string)

// 用真正的 Response + ReadableStream，才能驗證「邊讀邊數」而不是只靠 Content-Length。
const streamingResponse = (chunkSize: number, chunkCount: number, headers: HeadersInit = {}) => {
  let sent = 0
  const cancel = vi.fn()
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunkCount) {
        controller.close()
        return
      }
      sent++
      controller.enqueue(new Uint8Array(chunkSize))
    },
    cancel
  })
  return { response: new Response(stream, { status: 200, headers }), cancel, sentCount: () => sent }
}

describe("LINE content download limits", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("passes an AbortSignal to fetch so the download can be cancelled", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))
    vi.stubGlobal("fetch", fetchSpy)

    await fetchAudioContent("msg-1", "test-access-token")

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("returns null and logs a timeout when LINE never responds", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              const error = new Error("The operation was aborted")
              error.name = "AbortError"
              reject(error)
            })
          })
      )
    )

    const pending = fetchPhotoContent("msg-2", "test-access-token")
    await vi.advanceTimersByTimeAsync(CONTENT_FETCH_TIMEOUT_MS)

    expect(await pending).toBeNull()
    expect(loggedTypes()).toContain("photo_content_fetch_timeout")
  })

  it("rejects content whose Content-Length already exceeds the limit without reading it", async () => {
    const { response, sentCount } = streamingResponse(1024, 4, {
      "content-length": String(MAX_CONTENT_BYTES + 1),
      "content-type": "image/jpeg"
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result).toBeNull()
    expect(loggedTypes()).toContain("photo_content_too_large")
    // 只允許 stream 預先拉的少量 chunk，代表沒有把整個 body 讀完。
    expect(sentCount()).toBeLessThan(4)
  })

  it("stops streaming once the body grows past the limit even without Content-Length", async () => {
    const chunkSize = 1024 * 1024
    const chunkCount = 64 // 64 MB，若沒有串流上限會整包讀進記憶體
    const { response, cancel, sentCount } = streamingResponse(chunkSize, chunkCount, {
      "content-type": "audio/aac"
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result).toBeNull()
    expect(loggedTypes()).toContain("audio_content_too_large")
    expect(cancel).toHaveBeenCalled()
    expect(sentCount()).toBeLessThan(chunkCount)
  })

  it("still accepts content right at the limit", async () => {
    const { response } = streamingResponse(MAX_CONTENT_BYTES / 4, 4, {
      "content-type": "audio/aac"
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))

    const result = await fetchAudioContent("msg-1", "test-access-token")

    expect(result).not.toBeNull()
    expect(result!.mimeType).toBe("audio/aac")
  })

  it("enforces the limit when the response has no stream body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Map([["content-type", "image/jpeg"]]),
        arrayBuffer: async () => new ArrayBuffer(MAX_CONTENT_BYTES + 1)
      })
    )

    const result = await fetchPhotoContent("msg-2", "test-access-token")

    expect(result).toBeNull()
    expect(loggedTypes()).toContain("photo_content_too_large")
  })
})

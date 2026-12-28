// 檔案用途：驗證 Google Cloud Translation v2 adapter 的契約宣告、語言對照、header/payload、錯誤與逾時處理及隱私界線。
// 所在層：test/translate/providers，對應 src/translate/providers/googleTranslate.ts；全部使用 mock fetch，不打真實 API。
// 主要關聯：保護 caregiverTone: false 與 pricing: {}，確保此 adapter 不會誤進正式回覆或計費流程，但可供 benchmark 直接呼叫。

import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../../src/config/env"
import {
  GOOGLE_TRANSLATE_ENDPOINT,
  GOOGLE_TRANSLATE_TIMEOUT_MS,
  googleTranslateProvider,
  mapLanguageModeToGooglePair
} from "../../../src/translate/providers/googleTranslate"

const ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key",
  GOOGLE_TRANSLATE_API_KEY: "google-translate-secret-key"
}

const getFirstRequest = (fetchSpy: ReturnType<typeof vi.fn>) => {
  const call = fetchSpy.mock.calls[0]
  if (!call) throw new Error("expected fetch to be called")
  const url = String(call[0])
  const init: RequestInit = call[1] ?? {}
  return { url, init }
}

const readHeader = (headers: HeadersInit | undefined, name: string): string | undefined => {
  if (!headers) return undefined
  // 用標準 Headers 正規化所有合法 HeadersInit 形狀（含 Iterable tuple），避免物件索引型別斷言。
  return new Headers(headers).get(name) ?? undefined
}

describe("mapLanguageModeToGooglePair", () => {
  it("把 zh 對應為 zh-TW → id、id 對應為 id → zh-TW，unknown 回 null", () => {
    expect(mapLanguageModeToGooglePair("zh")).toEqual({ source: "zh-TW", target: "id" })
    expect(mapLanguageModeToGooglePair("id")).toEqual({ source: "id", target: "zh-TW" })
    expect(mapLanguageModeToGooglePair("unknown")).toBeNull()
  })
})

describe("googleTranslateProvider", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("宣告穩定 id、caregiverTone: false、尚未定價，且不支援語音與照片", () => {
    expect(googleTranslateProvider.id).toBe("google_translate")
    expect(googleTranslateProvider.capabilities.caregiverTone).toBe(false)
    expect(googleTranslateProvider.pricing).toEqual({})
    expect(googleTranslateProvider.transcribeAudio).toBeUndefined()
    expect(googleTranslateProvider.recognizePhoto).toBeUndefined()
  })

  it("只有在 GOOGLE_TRANSLATE_API_KEY 去除空白後非空時才算已設定", () => {
    expect(googleTranslateProvider.isConfigured(ENV)).toBe(true)
    expect(
      googleTranslateProvider.isConfigured({ ...ENV, GOOGLE_TRANSLATE_API_KEY: undefined })
    ).toBe(false)
    expect(googleTranslateProvider.isConfigured({ ...ENV, GOOGLE_TRANSLATE_API_KEY: "" })).toBe(
      false
    )
    expect(googleTranslateProvider.isConfigured({ ...ENV, GOOGLE_TRANSLATE_API_KEY: "   " })).toBe(
      false
    )
  })

  it("中文輸入送出 zh-TW → id、用 header 傳 key、明確指定 format: text，並回傳 trimmed 譯文", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { translations: [{ translatedText: "  Apakah nenek sudah minum obat?  " }] }
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await googleTranslateProvider.translateText?.(
      { mode: "zh", text: "阿嬤今天吃藥了嗎", logLabel: "benchmark" },
      ENV
    )

    expect(result).toBe("Apakah nenek sudah minum obat?")
    const { url, init } = getFirstRequest(fetchSpy)
    expect(url).toBe(GOOGLE_TRANSLATE_ENDPOINT)
    // 金鑰必須放 header，不得出現在 URL query string。
    expect(url).not.toContain("google-translate-secret-key")
    expect(readHeader(init.headers, "X-Goog-Api-Key")).toBe("google-translate-secret-key")
    expect(readHeader(init.headers, "Content-Type")).toBe("application/json; charset=utf-8")
    expect(init.method).toBe("POST")
    expect(JSON.parse(String(init.body))).toEqual({
      q: "阿嬤今天吃藥了嗎",
      source: "zh-TW",
      target: "id",
      format: "text"
    })
  })

  it("印尼文輸入送出 id → zh-TW", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { translations: [{ translatedText: "阿嬤已經吃藥了" }] }
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await googleTranslateProvider.translateText?.(
      { mode: "id", text: "Nenek sudah minum obat", logLabel: "benchmark" },
      ENV
    )

    expect(result).toBe("阿嬤已經吃藥了")
    const { init } = getFirstRequest(fetchSpy)
    expect(JSON.parse(String(init.body))).toEqual({
      q: "Nenek sudah minum obat",
      source: "id",
      target: "zh-TW",
      format: "text"
    })
  })

  it("缺金鑰或輸入全空白時回 null，不送出任何請求", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)

    await expect(
      googleTranslateProvider.translateText?.(
        { mode: "zh", text: "阿嬤吃藥了嗎", logLabel: "benchmark" },
        { ...ENV, GOOGLE_TRANSLATE_API_KEY: "  " }
      )
    ).resolves.toBeNull()
    await expect(
      googleTranslateProvider.translateText?.(
        { mode: "zh", text: "   ", logLabel: "benchmark" },
        ENV
      )
    ).resolves.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("mode 為 unknown 時不猜測方向、不送出請求，並留下不含原文的 log", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)

    await expect(
      googleTranslateProvider.translateText?.(
        { mode: "unknown", text: "500 mg 👍", logLabel: "benchmark" },
        ENV
      )
    ).resolves.toBeNull()

    expect(fetchSpy).not.toHaveBeenCalled()
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("google_translate_unsupported_mode")
    expect(logged).not.toContain("500 mg")
  })

  it("HTTP 錯誤時回 null 並記錄 status，不 throw 也不外洩原文或金鑰", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403 }))

    await expect(
      googleTranslateProvider.translateText?.(
        { mode: "zh", text: "阿嬤血壓藥吃半顆", logLabel: "benchmark" },
        ENV
      )
    ).resolves.toBeNull()

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain('"type":"google_translate_api_error"')
    expect(logged).toContain('"status":403')
    expect(logged).not.toContain("阿嬤血壓藥吃半顆")
    expect(logged).not.toContain("google-translate-secret-key")
  })

  it("空回應或格式異常的 JSON 回 null，不 throw 也不外洩原文", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const emptyBodies = [
      {},
      { data: {} },
      { data: { translations: [] } },
      { data: { translations: [{ translatedText: "   " }] } },
      { data: { translations: [{ translatedText: 123 }] } }
    ]

    for (const body of emptyBodies) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => body
        })
      )
      await expect(
        googleTranslateProvider.translateText?.(
          { mode: "zh", text: "敏感照護內容", logLabel: "benchmark" },
          ENV
        )
      ).resolves.toBeNull()
    }

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("google_translate_empty_response")
    expect(logged).not.toContain("敏感照護內容")
  })

  it("請求逾時會觸發 AbortController 並回 null，記錄 google_translate_timeout 且不外洩原文", async () => {
    vi.useFakeTimers()
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const error = new Error("aborted")
              error.name = "AbortError"
              reject(error)
            })
          })
      )
    )

    const promise = googleTranslateProvider.translateText?.(
      { mode: "zh", text: "敏感逾時測試內容", logLabel: "benchmark" },
      ENV
    )
    await vi.advanceTimersByTimeAsync(GOOGLE_TRANSLATE_TIMEOUT_MS)

    await expect(promise).resolves.toBeNull()
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("google_translate_timeout")
    expect(logged).not.toContain("敏感逾時測試內容")
  })

  it("網路例外時回 null 並記 google_translate_fetch_error，不外洩例外訊息與原文", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("socket leak 敏感原文")))

    await expect(
      googleTranslateProvider.translateText?.(
        { mode: "zh", text: "敏感原文", logLabel: "benchmark" },
        ENV
      )
    ).resolves.toBeNull()

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("google_translate_fetch_error")
    expect(logged).not.toContain("socket leak")
    expect(logged).not.toContain("敏感原文")
  })
})

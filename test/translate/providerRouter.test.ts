// 檔案用途：驗證 provider router 的選路順序、fallback、最壞成本預估、失敗語意與語氣能力過濾。
// 所在層：test/translate，對應 src/translate/providerRouter.ts；用假 provider 注入 registry，不打任何外部 API。
// 主要關聯：這裡的保證被 src/routes/webhook.ts（回覆）與 src/billing/metering.ts（扣量）依賴。

import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../src/config/env"
import { createCircuitBreaker } from "../../src/translate/circuitBreaker"
import type { ProviderCallOptions, TranslationProvider } from "../../src/translate/provider"
import {
  createProviderRouter,
  getProviderCircuitSnapshot,
  getProviderCircuitState,
  getTranslationProvider,
  resetProviderCircuitBreaker,
  resolveProviderChain,
  supportsTask,
  TRANSLATION_PROVIDERS
} from "../../src/translate/providerRouter"
import { geminiProvider } from "../../src/translate/providers/gemini"
import { googleTranslateProvider } from "../../src/translate/providers/googleTranslate"
import { openaiProvider } from "../../src/translate/providers/openai"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key"
}
const WITH_OPENAI: Env = { ...BASE_ENV, OPENAI_API_KEY: "openai-key" }
const WITH_ALL_KEYS: Env = {
  ...WITH_OPENAI,
  GOOGLE_TRANSLATE_API_KEY: "google-translate-key"
}

const AUDIO = { mimeType: "audio/x-m4a", base64Data: "AQID" }
const PHOTO = { mimeType: "image/jpeg", base64Data: "AQID" }

// 假 provider：id 必須沿用真實 id，因為選路順序表是以 id 寫死的。
const fakeGemini = (overrides: Partial<TranslationProvider> = {}): TranslationProvider => ({
  id: "gemini",
  capabilities: { caregiverTone: true },
  pricing: { text: 1, photo: 5, audio: { segmentMs: 30_000, unitsPerSegment: 5, maxUnits: 10 } },
  isConfigured: (env) => Boolean(env.GEMINI_API_KEY),
  translateText: vi.fn(async () => "hasil gemini"),
  transcribeAudio: vi.fn(async () => "逐字稿"),
  recognizePhoto: vi.fn(async () => "辨識原文：藥單"),
  ...overrides
})

const fakeOpenAI = (overrides: Partial<TranslationProvider> = {}): TranslationProvider => ({
  id: "openai",
  capabilities: { caregiverTone: true },
  pricing: { text: 3 },
  isConfigured: (env) => Boolean(env.OPENAI_API_KEY),
  translateText: vi.fn(async () => "hasil openai"),
  ...overrides
})

describe("provider router", () => {
  afterEach(() => {
    resetProviderCircuitBreaker()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe("真實 registry 的選路結果（與改版前行為一致）", () => {
    it("文字沒有 OPENAI_API_KEY 時只走 Gemini；有 key 時 OpenAI 優先、Gemini 殿後", () => {
      expect(resolveProviderChain("text", BASE_ENV).map((p) => p.id)).toEqual(["gemini"])
      expect(resolveProviderChain("text", WITH_OPENAI).map((p) => p.id)).toEqual([
        "openai",
        "gemini"
      ])
    })

    it("語音與照片即使有 OPENAI_API_KEY 也只走 Gemini", () => {
      expect(resolveProviderChain("audio", WITH_OPENAI).map((p) => p.id)).toEqual(["gemini"])
      expect(resolveProviderChain("photo", WITH_OPENAI).map((p) => p.id)).toEqual(["gemini"])
    })

    it("registry 收錄三家；只有 openai 與 gemini 可負責最終照護譯文，google_translate 維持 caregiverTone: false 且未定價", () => {
      expect(TRANSLATION_PROVIDERS.map((p) => p.id)).toEqual([
        "openai",
        "gemini",
        "google_translate"
      ])
      expect(getTranslationProvider("openai").capabilities.caregiverTone).toBe(true)
      expect(getTranslationProvider("gemini").capabilities.caregiverTone).toBe(true)
      expect(getTranslationProvider("google_translate").capabilities.caregiverTone).toBe(false)
      expect(getTranslationProvider("google_translate").pricing).toEqual({})
    })

    it("即使設了 GOOGLE_TRANSLATE_API_KEY，正式流量選路與預估價也不會納入 google_translate", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: false, status: 500 })
      vi.stubGlobal("fetch", fetchSpy)

      expect(resolveProviderChain("text", WITH_ALL_KEYS).map((p) => p.id)).toEqual([
        "openai",
        "gemini"
      ])
      expect(resolveProviderChain("audio", WITH_ALL_KEYS).map((p) => p.id)).toEqual(["gemini"])
      expect(resolveProviderChain("photo", WITH_ALL_KEYS).map((p) => p.id)).toEqual(["gemini"])

      const router = createProviderRouter([
        fakeOpenAI({ translateText: vi.fn(async () => null) }),
        fakeGemini({ translateText: vi.fn(async () => null) }),
        googleTranslateProvider
      ])
      expect(router.estimateTaskUnits("text", WITH_ALL_KEYS)).toBe(3)
      await expect(
        router.runTextTranslation("text", "zh", "阿嬤吃藥了嗎", WITH_ALL_KEYS, {
          alertOnExhausted: false
        })
      ).resolves.toEqual({ ok: false, text: null, providerId: null })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(() => router.priceTask("text", "google_translate")).toThrow(/no price/)
    })

    it("OpenAI 只支援文字任務，Gemini 三種都支援，google_translate 因未定價而不進可派發任務", () => {
      const [openai, gemini, googleTranslate] = TRANSLATION_PROVIDERS
      expect(supportsTask(openai!, "text")).toBe(true)
      expect(supportsTask(openai!, "audio")).toBe(false)
      expect(supportsTask(openai!, "photo")).toBe(false)
      expect(supportsTask(gemini!, "text")).toBe(true)
      expect(supportsTask(gemini!, "audio")).toBe(true)
      expect(supportsTask(gemini!, "photo")).toBe(true)
      expect(supportsTask(googleTranslate!, "text")).toBe(false)
      expect(supportsTask(googleTranslate!, "audio")).toBe(false)
      expect(supportsTask(googleTranslate!, "photo")).toBe(false)
    })
  })

  describe("估價與計價", () => {
    it("預檢取 chain 內最貴者：有 OpenAI key 的文字估 3，沒有則估 1", () => {
      const router = createProviderRouter([fakeOpenAI(), fakeGemini()])
      expect(router.estimateTaskUnits("text", BASE_ENV)).toBe(1)
      expect(router.estimateTaskUnits("text", WITH_OPENAI)).toBe(3)
      expect(router.estimateTaskUnits("audio", WITH_OPENAI, 45_000)).toBe(10)
      expect(router.estimateTaskUnits("photo", WITH_OPENAI)).toBe(5)
    })

    it("沒有任何可用 provider 時預估 0：後面不會有人成功、也不會有人被扣量", () => {
      const router = createProviderRouter([fakeOpenAI(), fakeGemini()])
      expect(router.estimateTaskUnits("text", { ...BASE_ENV, GEMINI_API_KEY: "" })).toBe(0)
    })

    it("查不到價格時退回 0 而不是 undefined，即使 pricing 在兩次讀取之間變動", () => {
      let reads = 0
      const flakyPricingProvider: TranslationProvider = {
        id: "gemini",
        capabilities: { caregiverTone: true },
        get pricing() {
          reads++
          // 第一次讀取（selectTask 過濾）有標價才會進 chain；第二次讀取（估價）卻查不到，
          // 模擬「有標價才進 chain，但估價時查不到」這種防禦分支。
          return reads === 1 ? { text: 1 } : {}
        },
        isConfigured: () => true,
        translateText: vi.fn(async () => "hasil")
      }
      const router = createProviderRouter([fakeOpenAI(), flakyPricingProvider])

      expect(router.estimateTaskUnits("text", BASE_ENV)).toBe(0)
    })

    it("結帳依實際成功的 provider 計價；沒標價的組合直接丟錯而不是記成 0", () => {
      const router = createProviderRouter([fakeOpenAI(), fakeGemini()])
      expect(router.priceTask("text", "openai")).toBe(3)
      expect(router.priceTask("text", "gemini")).toBe(1)
      expect(router.priceTask("audio", "gemini", 31_000)).toBe(10)
      expect(() => router.priceTask("photo", "openai")).toThrow(/no price/)
    })
  })

  describe("執行與 fallback", () => {
    it("OpenAI 成功就直接回，不再呼叫 Gemini，且結果帶 openai 作為扣量依據", async () => {
      const gemini = fakeGemini()
      const router = createProviderRouter([fakeOpenAI(), gemini])

      const outcome = await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", WITH_OPENAI)

      expect(outcome).toEqual({ ok: true, text: "hasil openai", providerId: "openai" })
      expect(gemini.translateText).not.toHaveBeenCalled()
    })

    it("OpenAI 回 null 時 fallback 到 Gemini，結果帶 gemini 讓扣量用便宜的單價", async () => {
      const router = createProviderRouter([
        fakeOpenAI({ translateText: vi.fn(async () => null) }),
        fakeGemini()
      ])

      const outcome = await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", WITH_OPENAI)

      expect(outcome).toEqual({ ok: true, text: "hasil gemini", providerId: "gemini" })
    })

    it("全部失敗時回 ok:false 且沒有 providerId，呼叫端型別上就拿不到可扣量的來源", async () => {
      const router = createProviderRouter([
        fakeOpenAI({ translateText: vi.fn(async () => null) }),
        fakeGemini({ translateText: vi.fn(async () => null) })
      ])

      const outcome = await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", WITH_OPENAI)

      expect(outcome).toEqual({ ok: false, text: null, providerId: null })
    })

    // 2026-09-19 事故：兩家都截斷、都乖乖回 null，不是例外，所以舊程式一聲不吭，
    // 維運端要等使用者自己在 LINE 上發現翻譯壞掉。全數失敗必須主動告警。
    it("全部失敗時主動告警並記 translation_chain_exhausted，不再靜默降級", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
      vi.stubGlobal("fetch", fetchSpy)

      const router = createProviderRouter([
        fakeOpenAI({ translateText: vi.fn(async () => null) }),
        fakeGemini({ translateText: vi.fn(async () => null) })
      ])

      await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", {
        ...WITH_OPENAI,
        ALERT_LINE_USER_ID: "U-dev"
      })

      const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
      expect(logged).toContain('"type":"translation_chain_exhausted","detail":"text"')

      const pushCall = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/push")
      )
      expect(pushCall).toBeDefined()
      const pushBody = JSON.parse((pushCall![1] as RequestInit).body as string)
      expect(pushBody.messages[0].text).toContain("翻譯全數失敗")
      // 告警不得外洩照護訊息內容，只帶步驟標籤。
      expect(pushBody.messages[0].text).not.toContain("阿嬤今天吃藥了嗎")
    })

    it("沒設定 ALERT_LINE_USER_ID 時不推播告警，但仍留下 log", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
      vi.stubGlobal("fetch", fetchSpy)

      // registry 仍要放 openai：resolveProviderChain 會依 id 查表，缺項是程式錯誤而不是「沒設 key」。
      // BASE_ENV 沒有 OPENAI_API_KEY，所以實際 chain 只有 Gemini。
      const router = createProviderRouter([
        fakeOpenAI(),
        fakeGemini({ translateText: vi.fn(async () => null) })
      ])

      await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", BASE_ENV)

      const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
      expect(logged).toContain("translation_chain_exhausted")
      expect(fetchSpy.mock.calls.some((call) => (call[0] as string).includes("message/push"))).toBe(
        false
      )
    })

    it("adapter 違約 throw 時當成失敗繼續 fallback，不讓例外炸出去害使用者收不到道歉", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const router = createProviderRouter([
        fakeOpenAI({
          translateText: vi.fn(async () => {
            throw new Error("boom")
          })
        }),
        fakeGemini()
      ])

      const outcome = await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", WITH_OPENAI)

      expect(outcome).toEqual({ ok: true, text: "hasil gemini", providerId: "gemini" })
      const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
      expect(logged).toContain("openai_call_failed")
      expect(logged).not.toContain("boom")
    })

    it("語音的翻譯步驟走 audio chain 而不是 text chain：有 OpenAI key 也只問 Gemini", async () => {
      const openai = fakeOpenAI()
      const gemini = fakeGemini()
      const router = createProviderRouter([openai, gemini])

      const outcome = await router.runTextTranslation(
        "audio",
        "zh",
        "阿嬤今天吃藥了嗎",
        WITH_OPENAI
      )

      expect(outcome.providerId).toBe("gemini")
      expect(openai.translateText).not.toHaveBeenCalled()
      expect(gemini.translateText).toHaveBeenCalledWith(
        { mode: "zh", text: "阿嬤今天吃藥了嗎", logLabel: "audio_translation" },
        WITH_OPENAI,
        expect.objectContaining({ onFailure: expect.any(Function) })
      )
    })

    it("語音逐字稿與照片辨識各自呼叫對應操作並帶回 providerId", async () => {
      const gemini = fakeGemini()
      const router = createProviderRouter([fakeOpenAI(), gemini])

      await expect(router.runAudioTranscription(AUDIO, BASE_ENV)).resolves.toEqual({
        ok: true,
        text: "逐字稿",
        providerId: "gemini"
      })
      expect(gemini.transcribeAudio).toHaveBeenCalledWith(
        { audio: AUDIO },
        BASE_ENV,
        expect.objectContaining({ onFailure: expect.any(Function) })
      )

      await expect(router.runPhotoRecognition(PHOTO, BASE_ENV)).resolves.toEqual({
        ok: true,
        text: "辨識原文：藥單",
        providerId: "gemini"
      })
      expect(gemini.recognizePhoto).toHaveBeenCalledWith(
        { photo: PHOTO },
        BASE_ENV,
        expect.objectContaining({ onFailure: expect.any(Function) })
      )
    })

    it("沿用既有 log 事件名，wrangler tail 的觀察方式不用改", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const router = createProviderRouter([fakeOpenAI(), fakeGemini()])

      await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", BASE_ENV)

      const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
      expect(logged).toContain("gemini_call_start")
      expect(logged).toContain("gemini_call_end")
      expect(logged).not.toContain("阿嬤今天吃藥了嗎")
    })
  })

  describe("能力過濾", () => {
    it("不能負責最終照護譯文的 provider 會被跳過並留 log，不會直接回覆使用者", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const machineOnly = fakeOpenAI({ capabilities: { caregiverTone: false } })
      const router = createProviderRouter([machineOnly, fakeGemini()])

      expect(router.resolveProviderChain("text", WITH_OPENAI).map((p) => p.id)).toEqual(["gemini"])
      expect(router.estimateTaskUnits("text", WITH_OPENAI)).toBe(1)

      const outcome = await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", WITH_OPENAI)
      expect(outcome.providerId).toBe("gemini")
      expect(machineOnly.translateText).not.toHaveBeenCalled()
      const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
      expect(logged).toContain("translation_provider_skipped")
    })

    it("沒設定 key 的 provider 不進 chain，也不會被呼叫", async () => {
      const openai = fakeOpenAI()
      const router = createProviderRouter([openai, fakeGemini()])

      const outcome = await router.runTextTranslation("text", "zh", "阿嬤今天吃藥了嗎", BASE_ENV)

      expect(outcome.providerId).toBe("gemini")
      expect(openai.translateText).not.toHaveBeenCalled()
    })

    it("有標價但缺操作、或有操作但沒標價，都不算支援該任務", () => {
      const pricedButNoOperation = fakeGemini({ transcribeAudio: undefined })
      const operationButNoPrice = fakeGemini({ pricing: { text: 1 } })

      expect(supportsTask(pricedButNoOperation, "audio")).toBe(false)
      expect(supportsTask(operationButNoPrice, "photo")).toBe(false)
      expect(
        createProviderRouter([fakeOpenAI(), pricedButNoOperation]).resolveProviderChain(
          "audio",
          BASE_ENV
        )
      ).toEqual([])
    })

    it("選路順序表裡的 id 若沒在注入的 registry 裡，直接 throw 而不是靜默跳過", () => {
      const router = createProviderRouter([fakeGemini()])

      expect(() => router.resolveProviderChain("text", WITH_OPENAI)).toThrow(
        "unknown translation provider: openai"
      )
    })

    it("chain 為空時回 ok:false 並記錄 unavailable，而不是 throw", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const router = createProviderRouter([fakeOpenAI(), fakeGemini()])

      const outcome = await router.runPhotoRecognition(PHOTO, { ...BASE_ENV, GEMINI_API_KEY: "" })

      expect(outcome).toEqual({ ok: false, text: null, providerId: null })
      const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
      expect(logged).toContain("translation_provider_unavailable")
    })

    it("轉接 onFailure 勾點，並在 provider 拋出例外或熔斷開啟時回報對應類別", async () => {
      const failures: { providerId: string; kind?: string }[] = []
      const router = createProviderRouter([
        fakeOpenAI({
          translateText: vi.fn(async (_req, _env, options?: ProviderCallOptions) => {
            options?.onFailure?.("api_error")
            return null
          })
        }),
        fakeGemini({
          translateText: vi.fn(async () => {
            throw new Error("boom")
          })
        })
      ])

      const outcome = await router.runTextTranslation("text", "zh", "你好", WITH_OPENAI, {
        alertOnExhausted: false,
        onFailure: (failure) => failures.push(failure)
      })

      expect(outcome).toEqual({ ok: false, text: null, providerId: null })
      expect(failures).toEqual([
        { providerId: "openai", kind: "api_error" },
        { providerId: "gemini", kind: "thrown" }
      ])

      // 驗證熔斷開啟時跳過 provider 仍會回報 circuit_open，讓金絲雀不會靜默落入 unknown。
      const openFailures: { providerId: string; kind?: string }[] = []
      const breaker = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 })
      breaker.recordFailure("openai", "timeout")
      const openRouter = createProviderRouter(
        [
          fakeOpenAI({ translateText: vi.fn(async () => "ok") }),
          fakeGemini({ translateText: vi.fn(async () => null) })
        ],
        { circuitBreaker: breaker }
      )
      await openRouter.runTextTranslation("text", "zh", "你好", WITH_OPENAI, {
        alertOnExhausted: false,
        onFailure: (failure) => openFailures.push(failure)
      })
      expect(openFailures).toEqual([
        { providerId: "openai", kind: "circuit_open" },
        { providerId: "gemini", kind: undefined }
      ])
    })
  })

  describe("熔斷器整合", () => {
    it("主要 provider 連續發生 timeout／429／503 達門檻後跳脫，冷卻期內直接跳過秒切 fallback", async () => {
      let now = 1_000
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const failures = ["timeout", "rate_limit", "service_unavailable"] as const
      let callCount = 0
      const openaiTranslate = vi.fn(
        async (_req, _env, options?: ProviderCallOptions): Promise<string | null> => {
          const kind = failures[callCount++]
          if (kind) {
            options?.onFailure?.(kind)
            return null
          }
          return "hasil openai"
        }
      )
      const gemini = fakeGemini()
      const router = createProviderRouter(
        [fakeOpenAI({ translateText: openaiTranslate }), gemini],
        {
          circuitBreaker: createCircuitBreaker({
            failureThreshold: 3,
            cooldownMs: 30_000,
            now: () => now
          })
        }
      )

      for (let i = 0; i < 3; i++) {
        const outcome = await router.runTextTranslation(
          "text",
          "zh",
          "敏感照護訊息原文",
          WITH_OPENAI
        )
        expect(outcome).toEqual({ ok: true, text: "hasil gemini", providerId: "gemini" })
      }
      expect(openaiTranslate).toHaveBeenCalledTimes(3)
      expect(router.getCircuitState("openai")).toBe("open")
      // 預估價仍依設定看最壞成本，避免冷卻滿由 OpenAI 探測成功時預檢只看低價卻扣高價。
      expect(router.estimateTaskUnits("text", WITH_OPENAI)).toBe(3)

      now = 20_000
      const skipped = await router.runTextTranslation("text", "zh", "敏感照護訊息原文", WITH_OPENAI)
      expect(skipped).toEqual({ ok: true, text: "hasil gemini", providerId: "gemini" })
      expect(openaiTranslate).toHaveBeenCalledTimes(3)

      const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
      expect(logged).toContain("provider_circuit_opened")
      expect(logged).toContain("provider_circuit_skipped")
      expect(logged).not.toContain("敏感照護訊息原文")
    })

    it("冷卻期滿進入半開探測：成功即關閉恢復，再遇可跳脫失敗則重啟冷卻", async () => {
      let now = 0
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      let nextResult: { text: string | null; kind?: "rate_limit" | "timeout" } = {
        text: null,
        kind: "timeout"
      }
      const openaiTranslate = vi.fn(
        async (_req, _env, options?: ProviderCallOptions): Promise<string | null> => {
          if (nextResult.text) return nextResult.text
          if (nextResult.kind) options?.onFailure?.(nextResult.kind)
          return null
        }
      )
      const router = createProviderRouter(
        [fakeOpenAI({ translateText: openaiTranslate }), fakeGemini()],
        {
          circuitBreaker: createCircuitBreaker({
            failureThreshold: 2,
            cooldownMs: 10_000,
            now: () => now
          })
        }
      )

      await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(router.getCircuitState("openai")).toBe("open")

      // 第一次半開探測仍遇 429：重啟冷卻。
      now = 10_000
      nextResult = { text: null, kind: "rate_limit" }
      const reopenedOutcome = await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(reopenedOutcome.providerId).toBe("gemini")
      expect(router.getCircuitState("openai")).toBe("open")
      expect(router.getCircuitSnapshot("openai").openedAt).toBe(10_000)

      // 未滿新冷卻期前仍跳過 OpenAI。
      now = 19_999
      await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(openaiTranslate).toHaveBeenCalledTimes(3)

      // 第二次半開探測成功：關閉恢復，下一筆繼續走 OpenAI。
      now = 20_000
      nextResult = { text: "recovered openai" }
      const recovered = await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(recovered).toEqual({ ok: true, text: "recovered openai", providerId: "openai" })
      expect(router.getCircuitState("openai")).toBe("closed")

      const afterRecovery = await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(afterRecovery).toEqual({ ok: true, text: "recovered openai", providerId: "openai" })
      expect(openaiTranslate).toHaveBeenCalledTimes(5)

      const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
      expect(logged).toContain("provider_circuit_half_open")
      expect(logged).toContain("openai:rate_limit:reopened")
      expect(logged).toContain("provider_circuit_closed")
    })

    it("half-open 探測進行中，併發請求直接跳過走 fallback 而不是重複探測", async () => {
      let now = 0
      let resolveProbe: ((value: string | null) => void) | undefined
      const openaiTranslate = vi.fn(
        async (_req, _env, options?: ProviderCallOptions): Promise<string | null> => {
          if (now === 0) {
            options?.onFailure?.("timeout")
            return null
          }
          return new Promise<string | null>((resolve) => {
            resolveProbe = resolve
          })
        }
      )
      const router = createProviderRouter(
        [fakeOpenAI({ translateText: openaiTranslate }), fakeGemini()],
        {
          circuitBreaker: createCircuitBreaker({
            failureThreshold: 1,
            cooldownMs: 10_000,
            now: () => now
          })
        }
      )

      await router.runTextTranslation("text", "zh", "觸發熔斷", WITH_OPENAI)
      expect(router.getCircuitState("openai")).toBe("open")

      now = 10_000
      const probePromise = router.runTextTranslation("text", "zh", "第一筆探測", WITH_OPENAI)
      const concurrentOutcome = await router.runTextTranslation(
        "text",
        "zh",
        "第二筆併發",
        WITH_OPENAI
      )
      expect(concurrentOutcome).toEqual({ ok: true, text: "hasil gemini", providerId: "gemini" })
      expect(openaiTranslate).toHaveBeenCalledTimes(2)

      resolveProbe?.("probe ok")
      await expect(probePromise).resolves.toEqual({
        ok: true,
        text: "probe ok",
        providerId: "openai"
      })
      expect(router.getCircuitState("openai")).toBe("closed")
    })

    it("所有 provider 都處於熔斷冷卻時直接降級回 ok:false，不打外部呼叫且不外洩原文", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
      vi.stubGlobal("fetch", fetchSpy)

      const openaiTranslate = vi.fn(
        async (_req, _env, options?: ProviderCallOptions): Promise<string | null> => {
          options?.onFailure?.("rate_limit")
          return null
        }
      )
      const geminiTranslate = vi.fn(
        async (_req, _env, options?: ProviderCallOptions): Promise<string | null> => {
          options?.onFailure?.("service_unavailable")
          return null
        }
      )
      const router = createProviderRouter(
        [
          fakeOpenAI({ translateText: openaiTranslate }),
          fakeGemini({ translateText: geminiTranslate })
        ],
        {
          circuitBreaker: createCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 })
        }
      )

      const envWithAlert: Env = { ...WITH_OPENAI, ALERT_LINE_USER_ID: "U-dev" }
      await router.runTextTranslation("text", "zh", "不可外洩原文", envWithAlert)
      expect(router.getCircuitState("openai")).toBe("open")
      expect(router.getCircuitState("gemini")).toBe("open")

      const degraded = await router.runTextTranslation("text", "zh", "不可外洩原文", envWithAlert)
      expect(degraded).toEqual({ ok: false, text: null, providerId: null })
      expect(openaiTranslate).toHaveBeenCalledTimes(1)
      expect(geminiTranslate).toHaveBeenCalledTimes(1)

      const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
      expect(logged).toContain('"type":"translation_all_circuits_open","detail":"text"')
      expect(logged).toContain('"type":"translation_chain_exhausted","detail":"text"')
      expect(logged).not.toContain("不可外洩原文")
    })

    it("adapter 違約拋出 AbortError 時視為 timeout 累計熔斷，且不外洩錯誤訊息", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const router = createProviderRouter(
        [
          fakeOpenAI({
            translateText: vi.fn(async () => {
              const err = new Error("secret upstream detail")
              err.name = "AbortError"
              throw err
            })
          }),
          fakeGemini()
        ],
        { circuitBreaker: createCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 }) }
      )

      const outcome = await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(outcome.providerId).toBe("gemini")
      expect(router.getCircuitState("openai")).toBe("open")

      const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
      expect(logged).toContain("openai:timeout")
      expect(logged).not.toContain("secret upstream detail")
    })

    it("串接真實 OpenAI／Gemini adapter：429／503 才跳脫，400 不會誤關 provider", async () => {
      const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes("api.openai.com")) {
          return { ok: false, status: 429 }
        }
        return {
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "hasil dari gemini" }] } }]
          })
        }
      })
      vi.stubGlobal("fetch", fetchSpy)

      const router = createProviderRouter([openaiProvider, geminiProvider], {
        circuitBreaker: createCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 })
      })

      await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(router.getCircuitState("openai")).toBe("open")
      const openAICallsBeforeSkip = fetchSpy.mock.calls.filter((c) =>
        String(c[0]).includes("api.openai.com")
      ).length
      expect(openAICallsBeforeSkip).toBe(2)

      const skippedOutcome = await router.runTextTranslation("text", "zh", "測試", WITH_OPENAI)
      expect(skippedOutcome).toEqual({
        ok: true,
        text: "hasil dari gemini",
        providerId: "gemini"
      })
      const openAICallsAfterSkip = fetchSpy.mock.calls.filter((c) =>
        String(c[0]).includes("api.openai.com")
      ).length
      expect(openAICallsAfterSkip).toBe(2)

      // 400 非暫時性錯誤不得讓 Gemini 跳脫。
      fetchSpy.mockImplementation(async () => ({ ok: false, status: 400 }))
      await router.runTextTranslation("text", "zh", "測試", BASE_ENV)
      await router.runTextTranslation("text", "zh", "測試", BASE_ENV)
      expect(router.getCircuitState("gemini")).toBe("closed")
    })

    it("模組層級 reset helper 可清除 defaultRouter 的熔斷狀態", () => {
      expect(getProviderCircuitState("openai")).toBe("closed")
      expect(getProviderCircuitSnapshot("gemini").consecutiveFailures).toBe(0)
      resetProviderCircuitBreaker()
      expect(getProviderCircuitState("gemini")).toBe("closed")
    })
  })

  describe("極短窗對話上下文轉傳", () => {
    it("有上下文時將 context 傳給 provider，空陣列時省略 context 欄位", async () => {
      const gemini = fakeGemini()
      const router = createProviderRouter([fakeOpenAI(), gemini])
      const context = [{ source: "那罐藍色的", translation: "Botol yang biru." }]

      await router.runTextTranslation("text", "zh", "飯後吃半顆", BASE_ENV, { context })
      expect(gemini.translateText).toHaveBeenNthCalledWith(
        1,
        { mode: "zh", text: "飯後吃半顆", logLabel: "text", context },
        BASE_ENV,
        expect.objectContaining({ onFailure: expect.any(Function) })
      )

      await router.runTextTranslation("text", "zh", "飯後吃半顆", BASE_ENV, { context: [] })
      expect(gemini.translateText).toHaveBeenNthCalledWith(
        2,
        { mode: "zh", text: "飯後吃半顆", logLabel: "text" },
        BASE_ENV,
        expect.objectContaining({ onFailure: expect.any(Function) })
      )
    })
  })
})

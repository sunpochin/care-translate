// 檔案用途：驗證「每則訊息都可能觸發」的告警呼叫端都經過節流——同一類故障在視窗內只推播一則。
// 所在層：test/ops，橫跨 src/webhook 三條 handler 的 catch、src/webhook/replyWithAlert.ts 與 src/translate/providerRouter.ts。
// 主要關聯：src/ops/alert.ts 的 sendThrottledAlert；上游（LINE、provider、D1）一壞每則訊息都會進這些路徑，
// 不節流會把 LINE 官方帳號月推播額度燒光，之後金流等真正要人工處理的告警反而發不出去。

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"

// 讓三條 handler 在第一行就丟例外，穩定走進 catch；其餘 quota 函式維持原實作。
vi.mock("../../src/auth/quota", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/auth/quota")>()
  return {
    ...original,
    rememberOwnerGroup: vi.fn(async () => {
      throw new Error("simulated upstream outage")
    })
  }
})

import { processTextEvent } from "../../src/webhook/textHandler"
import { processPhotoEvent } from "../../src/webhook/photoHandler"
import { processAudioEvent } from "../../src/webhook/audioHandler"
import { replyTextWithAlert } from "../../src/webhook/replyWithAlert"
import { createProviderRouter } from "../../src/translate/providerRouter"
import type { TranslationProvider } from "../../src/translate/provider"

const memoryKv = () => {
  const store = new Map<string, string>()
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value)
    },
    delete: async (key: string) => {
      store.delete(key)
    }
  } as unknown as KVNamespace
}

const buildEnv = (): Env => ({
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "access-token",
  GEMINI_API_KEY: "gemini-key",
  ALERT_LINE_USER_ID: "U-dev",
  BOT_KV: memoryKv()
})

let fetchSpy: ReturnType<typeof vi.fn>
const pushTexts = (): string[] =>
  fetchSpy.mock.calls
    .filter((call) => String(call[0]).includes("message/push"))
    .map((call) => JSON.parse((call[1] as RequestInit).body as string).messages[0].text as string)

describe("節流後的告警呼叫端", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined)
    // 回覆一律失敗、推播一律成功：模擬「回覆壞了但告警通道還活著」，才能數出實際推播了幾則。
    fetchSpy = vi.fn(async (url: unknown) =>
      String(url).includes("message/reply") ? { ok: false, status: 500 } : { ok: true, status: 200 }
    )
    vi.stubGlobal("fetch", fetchSpy)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("三條 handler 的 catch 各自節流：重複故障只推一則，不同類別互不吞掉", async () => {
    const env = buildEnv()
    for (let i = 0; i < 3; i++) {
      await processTextEvent({ replyToken: "r", messageId: `t${i}`, userId: "U1", text: "hi" }, env)
      await processPhotoEvent({ replyToken: "r", messageId: `p${i}`, userId: "U1" }, env)
      await processAudioEvent({ replyToken: "r", messageId: `a${i}`, userId: "U1" }, env)
    }

    const texts = pushTexts()
    expect(texts.filter((t) => t.includes("文字訊息處理失敗"))).toHaveLength(1)
    expect(texts.filter((t) => t.includes("照片訊息處理失敗"))).toHaveLength(1)
    expect(texts.filter((t) => t.includes("語音訊息處理失敗"))).toHaveLength(1)
  })

  it("回覆失敗告警以 alertReason 分鍵節流", async () => {
    const env = buildEnv()
    for (let i = 0; i < 3; i++) {
      await replyTextWithAlert("r", "譯文", env, "回覆使用者失敗（文字訊息）")
    }
    await replyTextWithAlert("r", "譯文", env, "回覆使用者失敗（語音訊息）")

    const texts = pushTexts()
    expect(texts.filter((t) => t.includes("回覆使用者失敗（文字訊息）"))).toHaveLength(1)
    expect(texts.filter((t) => t.includes("回覆使用者失敗（語音訊息）"))).toHaveLength(1)
  })

  it("翻譯 chain 全數失敗的告警依 step 節流", async () => {
    const failing: TranslationProvider = {
      id: "gemini",
      capabilities: { caregiverTone: true },
      pricing: {
        text: 1,
        photo: 5,
        audio: { segmentMs: 30_000, unitsPerSegment: 5, maxUnits: 10 }
      },
      isConfigured: () => true,
      translateText: vi.fn(async () => null),
      transcribeAudio: vi.fn(async () => null),
      recognizePhoto: vi.fn(async () => null)
    }
    const openai: TranslationProvider = {
      id: "openai",
      capabilities: { caregiverTone: true },
      pricing: { text: 3 },
      isConfigured: () => false,
      translateText: vi.fn(async () => null)
    }
    const router = createProviderRouter([openai, failing])
    const env = buildEnv()

    for (let i = 0; i < 3; i++) {
      await router.runTextTranslation("text", "zh", "測試訊息", env)
    }

    expect(pushTexts().filter((t) => t.includes("翻譯全數失敗（text）"))).toHaveLength(1)
  })
})

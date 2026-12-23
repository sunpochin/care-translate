// 檔案用途：驗證翻譯金絲雀的判定規則、重試、告警去重與恢復通知，以及它不會碰到看護那條路徑。
// 所在層：test/ops，對應 src/ops/canary.ts；用 mock fetch，不打真實 API。
// 主要關聯：金絲雀是 2026-09-19 事故的「主動偵測」防線——mock 測試擋改壞，金絲雀擋外部失效。

import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../src/config/env"
import {
  CANARY_MESSAGE,
  evaluateCanaryTranslation,
  runTranslationCanary
} from "../../src/ops/canary"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key",
  ALERT_LINE_USER_ID: "U-dev"
}

// 一份「長度夠、關鍵數字都在」的假譯文，代表健康狀態。
const HEALTHY_TRANSLATION =
  "Hari Senin depan tanggal 10/06 saya akan sampai di rumah nenek sekitar pukul 12:30 siang, " +
  "sorenya saya ingin mengantar beliau ke poli endokrin dan metabolisme."

const stubFetch = (geminiText: string | null, onCall?: (url: string) => void) => {
  const fetchSpy = vi.fn().mockImplementation((url: string) => {
    onCall?.(url)
    if (url.includes("generativelanguage.googleapis.com")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          candidates: geminiText
            ? [{ content: { parts: [{ text: geminiText }] } }]
            : [{ finishReason: "MAX_TOKENS", content: {} }]
        })
      })
    }
    return Promise.resolve({ ok: true, json: async () => ({}) })
  })
  vi.stubGlobal("fetch", fetchSpy)
  return fetchSpy
}

// 極簡 KV 替身：金絲雀只用到 get／put／delete。
const createKV = (initial?: string) => {
  const store = new Map<string, string>()
  if (initial) store.set("canary:text_translation_failing", initial)
  return {
    store,
    binding: {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => void store.set(key, value)),
      delete: vi.fn(async (key: string) => void store.delete(key))
    } as unknown as KVNamespace
  }
}

const pushCalls = (fetchSpy: ReturnType<typeof vi.fn>) =>
  fetchSpy.mock.calls.filter((call) => (call[0] as string).includes("message/push"))

const pushText = (call: unknown[]): string =>
  JSON.parse((call[1] as RequestInit).body as string).messages[0].text

describe("evaluateCanaryTranslation", () => {
  it("完整譯文算健康", () => {
    expect(evaluateCanaryTranslation(HEALTHY_TRANSLATION)).toEqual({ healthy: true })
  })

  it("空字串與純空白算故障", () => {
    expect(evaluateCanaryTranslation(null)).toEqual({
      healthy: false,
      reason: "empty_translation"
    })
    expect(evaluateCanaryTranslation("   ")).toEqual({
      healthy: false,
      reason: "empty_translation"
    })
  })

  it("被截斷的半句話算故障——這正是 2026-09-19 事故的輸出樣子", () => {
    const result = evaluateCanaryTranslation("Hari Senin depan tanggal 10/06 saya")
    expect(result.healthy).toBe(false)
    expect(result.healthy === false && result.reason).toContain("too_short")
  })

  it("長度夠但關鍵日期／時間不見了也算故障，不是只看非空字串", () => {
    const droppedNumbers =
      "Minggu depan saya akan ke rumah nenek dan mengantar beliau ke dokter, " +
      "lalu keesokan harinya ke poli jantung seperti biasa ya."
    const result = evaluateCanaryTranslation(droppedNumbers)
    expect(result.healthy).toBe(false)
    expect(result.healthy === false && result.reason).toContain("missing:10/06")
  })
})

describe("runTranslationCanary", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("金絲雀用的是長訊息，不是短句——短句在事故當天一路都是好的", () => {
    expect(CANARY_MESSAGE.length).toBeGreaterThan(60)
    expect(CANARY_MESSAGE.split("\n").length).toBeGreaterThanOrEqual(3)
  })

  it("翻譯正常時不推播告警，也絕不呼叫 LINE reply（看護不會看到金絲雀）", async () => {
    const urls: string[] = []
    const fetchSpy = stubFetch(HEALTHY_TRANSLATION, (url) => urls.push(url))
    const kv = createKV()

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding })

    expect(result).toEqual({ healthy: true })
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(urls.some((url) => url.includes("message/reply"))).toBe(false)
  })

  it("單次失敗會先重試，第二次成功就不告警（不把一時抖動當事故）", async () => {
    let call = 0
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        call++
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates:
              call === 1
                ? [{ finishReason: "MAX_TOKENS", content: {} }]
                : [{ content: { parts: [{ text: HEALTHY_TRANSLATION }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: createKV().binding })

    expect(result).toEqual({ healthy: true })
    expect(pushCalls(fetchSpy)).toHaveLength(0)
  })

  it("連續兩次失敗才告警，訊息點明看護可能收不到譯文", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV()

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding })

    expect(result.healthy).toBe(false)
    const pushes = pushCalls(fetchSpy)
    expect(pushes).toHaveLength(1)
    expect(pushText(pushes[0]!)).toContain("翻譯功能異常")
    expect(pushText(pushes[0]!)).toContain("看護")
    // 狀態要記下來，下一輪才知道「已經告警過了」
    expect(kv.store.get("canary:text_translation_failing")).toBe("1")
  })

  it("故障持續期間不再重複推播，避免每小時轟炸一次", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV("1")

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding })

    expect(pushCalls(fetchSpy)).toHaveLength(0)
  })

  // Codex review on #84（P1）：告警送不出去時，舊版仍然把狀態記成「已告警」，
  // 之後每小時都被去重擋掉，直到 24 小時 TTL 過期——等於偵測到了卻沒有人會知道。
  // 最要命的是這兩件事高度相關：LINE token 過期時，翻譯與告警推播會「一起」失敗。
  it("告警推播失敗時不得記成已告警，下一輪必須重試（否則偵測到也等於沒偵測到）", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ candidates: [{ finishReason: "MAX_TOKENS", content: {} }] })
        })
      }
      // LINE push 失敗（例如 access token 過期）
      return Promise.resolve({ ok: false, status: 401, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV()

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding })

    expect(pushCalls(fetchSpy).length).toBeGreaterThan(0)
    // 沒送達就不能記成已告警，否則下一輪會被自己的去重擋掉
    expect(kv.store.has("canary:text_translation_failing")).toBe(false)
  })

  it("沒設 ALERT_LINE_USER_ID 時同樣不記成已告警：secret 補上後要立刻告警", async () => {
    stubFetch(null)
    const kv = createKV()

    await runTranslationCanary({ ...BASE_ENV, ALERT_LINE_USER_ID: undefined, BOT_KV: kv.binding })

    expect(kv.store.has("canary:text_translation_failing")).toBe(false)
  })

  it("告警成功送達才記成已告警", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV()

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding })

    expect(pushCalls(fetchSpy)).toHaveLength(1)
    expect(kv.store.get("canary:text_translation_failing")).toBe("1")
  })

  it("從故障恢復時補一則「已恢復」，並清掉狀態", async () => {
    const fetchSpy = stubFetch(HEALTHY_TRANSLATION)
    const kv = createKV("1")

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding })

    const pushes = pushCalls(fetchSpy)
    expect(pushes).toHaveLength(1)
    expect(pushText(pushes[0]!)).toContain("已恢復")
    expect(kv.store.has("canary:text_translation_failing")).toBe(false)
  })

  it("沒有 BOT_KV 時仍然會告警：讀不到狀態寧可多講一次，也不要靜音", async () => {
    const fetchSpy = stubFetch(null)

    await runTranslationCanary(BASE_ENV)

    expect(pushCalls(fetchSpy)).toHaveLength(1)
  })

  it("CANARY_ENABLED 設成 false 時直接跳過，不打真實 API、不碰 KV", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV()

    const result = await runTranslationCanary({
      ...BASE_ENV,
      CANARY_ENABLED: "false",
      BOT_KV: kv.binding
    })

    expect(result).toEqual({ healthy: true })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(kv.binding.get).not.toHaveBeenCalled()
    expect(kv.binding.put).not.toHaveBeenCalled()
  })

  it("沒設 ALERT_LINE_USER_ID 時明確記 log，讓這個維運缺口看得見", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    stubFetch(HEALTHY_TRANSLATION)

    await runTranslationCanary({ ...BASE_ENV, ALERT_LINE_USER_ID: undefined })

    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("canary_alert_channel_unconfigured")
  })
})

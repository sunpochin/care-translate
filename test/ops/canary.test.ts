// 檔案用途：驗證翻譯金絲雀的判定規則、退避重試、瞬斷與持續錯誤分流、KV 連續失敗計數、降級與恢復通知。
// 所在層：test/ops，對應 src/ops/canary.ts；用 mock fetch，不打真實 API。
// 主要關聯：金絲雀是 2026-09-19 事故的「主動偵測」防線——mock 測試擋改壞，金絲雀擋外部失效且不洗版誤報。

import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../src/config/env"
import { getCanaryFailureThreshold } from "../../src/config/env"
import {
  CANARY_MESSAGE,
  CANARY_RETRY_DELAY_MS,
  CANARY_STATE_KEY,
  evaluateCanaryTranslation,
  runTranslationCanary
} from "../../src/ops/canary"
import { resetProviderCircuitBreaker } from "../../src/translate/providerRouter"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key",
  ALERT_LINE_USER_ID: "U-dev"
}

const FAST_OPTIONS = {
  sleep: async () => undefined,
  now: () => "2026-12-29T00:00:00.000Z"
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
  if (initial !== undefined) store.set(CANARY_STATE_KEY, initial)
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

const geminiResponse = (text: string) => ({
  ok: true,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] })
})

const parseStoredState = (kv: ReturnType<typeof createKV>) => {
  const raw = kv.store.get(CANARY_STATE_KEY)
  return raw ? JSON.parse(raw) : undefined
}

describe("getCanaryFailureThreshold", () => {
  it("預設為 2，正整數可覆蓋，無效值退回 2", () => {
    expect(getCanaryFailureThreshold(BASE_ENV)).toBe(2)
    expect(getCanaryFailureThreshold({ ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "3" })).toBe(3)
    expect(getCanaryFailureThreshold({ ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "1" })).toBe(1)
    expect(getCanaryFailureThreshold({ ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "0" })).toBe(2)
    expect(getCanaryFailureThreshold({ ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "-1" })).toBe(2)
    expect(getCanaryFailureThreshold({ ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "2.5" })).toBe(2)
    expect(getCanaryFailureThreshold({ ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "abc" })).toBe(2)
  })
})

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
    resetProviderCircuitBreaker()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("金絲雀用的是長訊息，不是短句——短句在事故當天一路都是好的", () => {
    expect(CANARY_MESSAGE.length).toBeGreaterThan(60)
    expect(CANARY_MESSAGE.split("\n").length).toBeGreaterThanOrEqual(3)
  })

  it("翻譯正常時不推播告警，不碰無謂刪除，也絕不呼叫 LINE reply", async () => {
    const urls: string[] = []
    const fetchSpy = stubFetch(HEALTHY_TRANSLATION, (url) => urls.push(url))
    const kv = createKV()

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(result).toEqual({ healthy: true })
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(urls.some((url) => url.includes("message/reply"))).toBe(false)
    expect(kv.binding.delete).not.toHaveBeenCalled()
  })

  it("單輪第一次失敗會退避 2 秒後重試，第二次成功就不告警", async () => {
    const sleep = vi.fn(async () => undefined)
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

    const result = await runTranslationCanary(
      { ...BASE_ENV, BOT_KV: createKV().binding },
      { ...FAST_OPTIONS, sleep }
    )

    expect(result).toEqual({ healthy: true })
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(CANARY_RETRY_DELAY_MS)
    expect(pushCalls(fetchSpy)).toHaveLength(0)
  })

  it("單輪兩次都發生暫時性 429 時先壓下告警並記錄連續失敗 1 次", async () => {
    vi.useFakeTimers()
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 429 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV()

    const promise = runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    await vi.runAllTimersAsync()
    const result = await promise
    vi.useRealTimers()

    expect(result.healthy).toBe(false)
    expect(result.healthy === false && result.reason).toContain("transient:gemini:rate_limit")
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(parseStoredState(kv)).toEqual({
      version: 1,
      consecutiveFailures: 1,
      alerted: false,
      lastReason: "provider_chain_failed:transient:gemini:rate_limit",
      lastKind: "transient",
      updatedAt: "2026-12-29T00:00:00.000Z"
    })
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("canary_failure_suppressed")
  })

  it("單次瞬斷被壓下後下一輪恢復健康時安靜清除 KV，不送假恢復通知", async () => {
    const kv = createKV(
      JSON.stringify({
        version: 1,
        consecutiveFailures: 1,
        alerted: false,
        lastReason: "provider_chain_failed:transient:gemini:http_503",
        lastKind: "transient",
        updatedAt: "2026-12-28T23:00:00.000Z"
      })
    )
    const fetchSpy = stubFetch(HEALTHY_TRANSLATION)

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(result).toEqual({ healthy: true })
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(kv.store.has(CANARY_STATE_KEY)).toBe(false)
  })

  it("暫時性失敗連續兩輪（跨小時 503 → 逾時）才推播告警並標記 alerted", async () => {
    const kv = createKV(
      JSON.stringify({
        version: 1,
        consecutiveFailures: 1,
        alerted: false,
        lastReason: "provider_chain_failed:transient:gemini:http_503",
        lastKind: "transient",
        updatedAt: "2026-12-28T23:00:00.000Z"
      })
    )
    const abortError = new Error("aborted")
    abortError.name = "AbortError"
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.reject(abortError)
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(result.healthy).toBe(false)
    const pushes = pushCalls(fetchSpy)
    expect(pushes).toHaveLength(1)
    expect(pushText(pushes[0]!)).toContain("連續 2 次排程失敗")
    expect(pushText(pushes[0]!)).toContain("timeout")
    expect(parseStoredState(kv)).toMatchObject({
      version: 1,
      consecutiveFailures: 2,
      alerted: true,
      lastKind: "transient"
    })
  })

  it("支援自訂 CANARY_FAILURE_THRESHOLD=3，前兩輪瞬斷都壓下、第三輪才告警", async () => {
    const envWithThreshold: Env = { ...BASE_ENV, CANARY_FAILURE_THRESHOLD: "3" }
    const kv = createKV()
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 502 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await runTranslationCanary({ ...envWithThreshold, BOT_KV: kv.binding }, FAST_OPTIONS)
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(parseStoredState(kv).consecutiveFailures).toBe(1)

    await runTranslationCanary({ ...envWithThreshold, BOT_KV: kv.binding }, FAST_OPTIONS)
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(parseStoredState(kv).consecutiveFailures).toBe(2)

    await runTranslationCanary({ ...envWithThreshold, BOT_KV: kv.binding }, FAST_OPTIONS)
    expect(pushCalls(fetchSpy)).toHaveLength(1)
    expect(parseStoredState(kv)).toMatchObject({ consecutiveFailures: 3, alerted: true })
  })

  it("設定／授權錯誤（HTTP 401）立即告警且不浪費重試次數", async () => {
    const sleep = vi.fn(async () => undefined)
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 401 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV()

    const result = await runTranslationCanary(
      { ...BASE_ENV, BOT_KV: kv.binding },
      { ...FAST_OPTIONS, sleep }
    )

    expect(result.healthy).toBe(false)
    expect(sleep).not.toHaveBeenCalled()
    const geminiCalls = fetchSpy.mock.calls.filter((call) =>
      String(call[0]).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCalls).toHaveLength(1)
    expect(pushCalls(fetchSpy)).toHaveLength(1)
    expect(pushText(pushCalls(fetchSpy)[0]!)).toContain("持續／設定錯誤")
    expect(parseStoredState(kv)).toMatchObject({
      consecutiveFailures: 1,
      alerted: true,
      lastKind: "permanent"
    })
  })

  it("沒有設定任何可用 provider 時立即告警且不打外部 API", async () => {
    const fetchSpy = stubFetch(HEALTHY_TRANSLATION)
    const kv = createKV()

    const result = await runTranslationCanary(
      { ...BASE_ENV, GEMINI_API_KEY: "", BOT_KV: kv.binding },
      FAST_OPTIONS
    )

    expect(result).toEqual({ healthy: false, reason: "no_provider_configured" })
    expect(
      fetchSpy.mock.calls.some((call) =>
        String(call[0]).includes("generativelanguage.googleapis.com")
      )
    ).toBe(false)
    expect(pushCalls(fetchSpy)).toHaveLength(1)
    expect(pushText(pushCalls(fetchSpy)[0]!)).toContain("no_provider_configured")
  })

  it("鏈內混合設定失效（OpenAI 401）與瞬斷（Gemini 429）時保守歸類為瞬斷並於首輪壓下", async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.openai.com")) return Promise.resolve({ ok: false, status: 401 })
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 429 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV()

    const promise = runTranslationCanary(
      { ...BASE_ENV, OPENAI_API_KEY: "openai-key", BOT_KV: kv.binding },
      FAST_OPTIONS
    )
    await vi.runAllTimersAsync()
    const result = await promise
    vi.useRealTimers()

    expect(result.healthy).toBe(false)
    expect(result.healthy === false && result.reason).toContain("transient")
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(parseStoredState(kv)).toMatchObject({
      consecutiveFailures: 1,
      alerted: false,
      lastKind: "transient"
    })
  })

  it("單輪兩次都截斷（MAX_TOKENS，同 2026-09-19 事故形狀）立即告警，訊息點明看護可能收不到譯文", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV()

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(result.healthy).toBe(false)
    const pushes = pushCalls(fetchSpy)
    expect(pushes).toHaveLength(1)
    expect(pushText(pushes[0]!)).toContain("翻譯功能異常")
    expect(pushText(pushes[0]!)).toContain("看護")
    expect(parseStoredState(kv)).toMatchObject({
      version: 1,
      consecutiveFailures: 1,
      alerted: true,
      lastKind: "output_invalid"
    })
  })

  it("故障持續期間不再重複推播，也不重寫 KV 以保留 24 小時 TTL", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV(
      JSON.stringify({
        version: 1,
        consecutiveFailures: 2,
        alerted: true,
        lastReason: "provider_chain_failed:transient:gemini:http_503",
        lastKind: "transient",
        updatedAt: "2026-12-28T23:00:00.000Z"
      })
    )

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(pushCalls(fetchSpy)).toHaveLength(0)
    expect(kv.binding.put).not.toHaveBeenCalled()
  })

  it("向下相容舊版 KV 字串 '1'：故障中不重複推播，恢復後補送「已恢復」並清除狀態", async () => {
    const failFetch = stubFetch(null)
    const kv = createKV("1")

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    expect(pushCalls(failFetch)).toHaveLength(0)

    const recoverFetch = stubFetch(HEALTHY_TRANSLATION)
    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    expect(pushCalls(recoverFetch)).toHaveLength(1)
    expect(pushText(pushCalls(recoverFetch)[0]!)).toContain("已恢復")
    expect(kv.store.has(CANARY_STATE_KEY)).toBe(false)
  })

  // Codex review on #84（P1）：告警送不出去時不得記成已告警；升級後仍保留 consecutiveFailures，
  // 讓下一輪（一小時後）直接重試推播，不必重新累計門檻。
  it("達標時告警推播失敗：保留連續失敗次數並維持 alerted=false，下一輪直接重試", async () => {
    const kv = createKV(
      JSON.stringify({
        version: 1,
        consecutiveFailures: 1,
        alerted: false,
        lastReason: "provider_chain_failed:transient:gemini:http_503",
        lastKind: "transient",
        updatedAt: "2026-12-28T23:00:00.000Z"
      })
    )
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 500 })
      }
      return Promise.resolve({ ok: false, status: 401, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(pushCalls(fetchSpy).length).toBeGreaterThan(0)
    expect(parseStoredState(kv)).toMatchObject({
      consecutiveFailures: 2,
      alerted: false,
      lastKind: "transient"
    })
  })

  it("沒設 ALERT_LINE_USER_ID 時同樣不記成已告警：secret 補上後要立刻告警", async () => {
    stubFetch(null)
    const kv = createKV()

    await runTranslationCanary(
      { ...BASE_ENV, ALERT_LINE_USER_ID: undefined, BOT_KV: kv.binding },
      FAST_OPTIONS
    )

    expect(parseStoredState(kv)).toMatchObject({ alerted: false, consecutiveFailures: 1 })
  })

  it("從故障恢復時補一則「已恢復」，並清掉狀態", async () => {
    const fetchSpy = stubFetch(HEALTHY_TRANSLATION)
    const kv = createKV(
      JSON.stringify({
        version: 1,
        consecutiveFailures: 2,
        alerted: true,
        lastReason: "provider_chain_failed:transient:gemini:http_503",
        lastKind: "transient",
        updatedAt: "2026-12-28T23:00:00.000Z"
      })
    )

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    const pushes = pushCalls(fetchSpy)
    expect(pushes).toHaveLength(1)
    expect(pushText(pushes[0]!)).toContain("已恢復")
    expect(kv.store.has(CANARY_STATE_KEY)).toBe(false)
  })

  it("恢復通知送不出去時仍清除故障狀態並記 log，避免下一次新事故被靜音", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve(geminiResponse(HEALTHY_TRANSLATION))
      }
      return Promise.resolve({ ok: false, status: 500 })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV("1")

    await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(kv.store.has(CANARY_STATE_KEY)).toBe(false)
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("canary_recovery_delivery_failed")
  })

  it("沒有 BOT_KV 時仍然會告警並記錄 canary_state_read_failed：讀不到狀態寧可多講一次，也不要靜音", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 500 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await runTranslationCanary(BASE_ENV, FAST_OPTIONS)

    expect(pushCalls(fetchSpy)).toHaveLength(1)
    expect(pushText(pushCalls(fetchSpy)[0]!)).toContain("KV 狀態不可用")
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("canary_state_read_failed")
  })

  it("provider 因熔斷開啟被跳過時仍分類為 transient（circuit_open），不靜默落入 unknown", async () => {
    vi.useFakeTimers()
    const kv = createKV()
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 503 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    // 第 1 輪失敗 2 次 + 第 2 輪第 1 次失敗後累計達門檻 3 觸發熔斷，第 2 輪第 2 次會回報 circuit_open。
    const first = runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    await vi.runAllTimersAsync()
    await first
    const second = runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    await vi.runAllTimersAsync()
    const result = await second
    vi.useRealTimers()

    expect(result.healthy).toBe(false)
    expect(result.healthy === false && result.reason).toBe(
      "provider_chain_failed:transient:gemini:circuit_open"
    )
    expect(parseStoredState(kv)).toMatchObject({ lastKind: "transient", alerted: true })
  })

  it("KV 讀取拋錯時降級不炸裂，記 log 並 fail-loud 告警", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 500 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV()
    kv.binding.get = vi.fn(async () => {
      throw new Error("kv read failed")
    })

    await expect(
      runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    ).resolves.toMatchObject({ healthy: false })

    expect(pushCalls(fetchSpy)).toHaveLength(1)
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("canary_state_read_failed")
  })

  it("KV 寫入拋錯時降級不炸裂，記 log 且單輪瞬斷仍壓下告警", async () => {
    vi.useFakeTimers()
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 429 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const kv = createKV()
    kv.binding.put = vi.fn(async () => {
      throw new Error("kv write failed")
    })

    const promise = runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)
    await vi.runAllTimersAsync()
    const result = await promise
    vi.useRealTimers()

    expect(result.healthy).toBe(false)
    expect(pushCalls(fetchSpy)).toHaveLength(0)
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("canary_state_write_failed")
  })

  it("KV 內容損毀時記 log，恢復健康後自動刪除損毀資料", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    stubFetch(HEALTHY_TRANSLATION)
    const kv = createKV("{bad-json")

    const result = await runTranslationCanary({ ...BASE_ENV, BOT_KV: kv.binding }, FAST_OPTIONS)

    expect(result).toEqual({ healthy: true })
    expect(kv.store.has(CANARY_STATE_KEY)).toBe(false)
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("canary_state_parse_failed")
  })

  it("CANARY_ENABLED 設成 false 時直接跳過，不打真實 API、不碰 KV", async () => {
    const fetchSpy = stubFetch(null)
    const kv = createKV()

    const result = await runTranslationCanary(
      {
        ...BASE_ENV,
        CANARY_ENABLED: "false",
        BOT_KV: kv.binding
      },
      FAST_OPTIONS
    )

    expect(result).toEqual({ healthy: true })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(kv.binding.get).not.toHaveBeenCalled()
    expect(kv.binding.put).not.toHaveBeenCalled()
  })

  it("沒設 ALERT_LINE_USER_ID 時明確記 log，讓這個維運缺口看得見", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    stubFetch(HEALTHY_TRANSLATION)

    await runTranslationCanary({ ...BASE_ENV, ALERT_LINE_USER_ID: undefined }, FAST_OPTIONS)

    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("canary_alert_channel_unconfigured")
  })
})

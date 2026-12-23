// 檔案用途：驗證 PAYG 單一扣量入口的成本換算、冪等與不扣量的例外情境。
// 所在層：test/billing，保護 src/billing/metering.ts 的計價查詢（價格數字住在 provider 定義）與扣款判斷。
// 主要關聯：以模擬 D1／KV Env 確認固定短句、白名單與重送都不會扣到餘額。

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildUsageIdempotencyKey,
  calculateUnits,
  estimateUnits,
  meterUsage
} from "../../src/billing/metering"
import { checkQuota, getCurrentPeriodStart } from "../../src/auth/quota"
import type { Env } from "../../src/config/env"
import { resolveProviderChain } from "../../src/translate/providerRouter"
import { geminiProvider } from "../../src/translate/providers/gemini"
import { openaiProvider } from "../../src/translate/providers/openai"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "key"
}

// batchResults 的最後一筆是 recordUsageEvent 讀回的 usage_events 狀態，
// 第一筆的 changes 代表 INSERT OR IGNORE 是否真的寫進去 (0 = 這個 key 已存在)。
const createMockD1 = (
  options: { inserted?: boolean; status?: string } = {}
): { db: D1Database; prepareCalls: string[]; bindCalls: unknown[][] } => {
  const { inserted = true, status = "completed" } = options
  const prepareCalls: string[] = []
  const bindCalls: unknown[][] = []
  const run = vi.fn().mockResolvedValue({ success: true })
  const prepare = vi.fn((sql: string) => {
    prepareCalls.push(sql)
    return {
      bind: vi.fn((...args: unknown[]) => {
        bindCalls.push(args)
        return { run, first: vi.fn().mockResolvedValue(null) }
      })
    }
  })
  const batch = vi
    .fn()
    .mockResolvedValue([
      { meta: { changes: inserted ? 1 : 0 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { results: [{ status }] }
    ])
  const db = { prepare, batch } as unknown as D1Database
  return { db, prepareCalls, bindCalls }
}

describe("PAYG metering adapter", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("依 provider 與媒體長度計算加權 units", () => {
    expect(calculateUnits("text", "gemini")).toBe(1)
    expect(calculateUnits("text", "openai")).toBe(3)
    expect(calculateUnits("photo", "gemini")).toBe(5)
    expect(calculateUnits("text", "local")).toBe(0)
  })

  it("音訊每 30 秒 5 units，單段最多 10 units", () => {
    expect(calculateUnits("audio", "gemini", 1_000)).toBe(5)
    expect(calculateUnits("audio", "gemini", 30_000)).toBe(5)
    expect(calculateUnits("audio", "gemini", 31_000)).toBe(10)
    expect(calculateUnits("audio", "gemini", 61_000)).toBe(10)
    // 沒有 duration metadata 時退回一個 30 秒區間，不要因為缺欄位就免費
    expect(calculateUnits("audio", "gemini")).toBe(5)
  })

  it("文字預檢在設定 OPENAI_API_KEY 時以較貴的 Sol 單價估算", () => {
    expect(estimateUnits("text", BASE_ENV)).toBe(1)
    expect(estimateUnits("text", { ...BASE_ENV, OPENAI_API_KEY: "sk-test" })).toBe(3)
    expect(estimateUnits("audio", BASE_ENV, 45_000)).toBe(10)
    expect(estimateUnits("photo", BASE_ENV)).toBe(5)
  })

  it("價格數字直接取自 provider 定義，metering 沒有第二份價目表", () => {
    // 若有人只改 provider 的 pricing 而 metering 沒跟著變（或反過來），這裡會先抓到。
    expect(calculateUnits("text", "gemini")).toBe(geminiProvider.pricing.text)
    expect(calculateUnits("text", "openai")).toBe(openaiProvider.pricing.text)
    expect(calculateUnits("photo", "gemini")).toBe(geminiProvider.pricing.photo)
    expect(calculateUnits("audio", "gemini", 31_000)).toBe(geminiProvider.pricing.audio!.maxUnits)
  })

  it("provider 沒有為該任務標價時直接丟錯，不會靜默記成 0 或免費", () => {
    // OpenAI 只標了文字價格；照片／語音若被記到它頭上代表 router 或呼叫端邏輯壞了，要炸出來而不是白送。
    expect(() => calculateUnits("photo", "openai")).toThrow(/no price/)
    expect(() => calculateUnits("audio", "openai", 10_000)).toThrow(/no price/)
  })

  it("meterUsage 遇到沒標價的組合會 throw，且完全不碰帳本", async () => {
    const { db, prepareCalls } = createMockD1()

    await expect(
      meterUsage(
        { tenantId: "U1", messageType: "photo", provider: "openai", eventId: "evt-unpriced" },
        { ...BASE_ENV, DB: db }
      )
    ).rejects.toThrow(/no price/)
    expect(prepareCalls).toHaveLength(0)
  })

  it("預檢估價永遠不低於 chain 內任何一家的實扣價：單價落差只會偏保守，不會放行後才被帳本擋下", () => {
    // Issue #83 第二條線：預檢用 estimateUnits（最壞情況）、實扣用 calculateUnits（實際成功那家）。
    // 只要對每個任務、每種 env、每種語音長度都有 estimate >= actual，就不存在「拿到譯文、扣款卻因單價高於預估被擋」的路徑。
    const envs: Env[] = [BASE_ENV, { ...BASE_ENV, OPENAI_API_KEY: "sk-test" }]
    const durations = [undefined, 1_000, 30_000, 31_000, 45_000, 60_000]
    for (const env of envs) {
      for (const task of ["text", "audio", "photo"] as const) {
        for (const durationMs of durations) {
          const estimate = estimateUnits(task, env, durationMs)
          for (const provider of resolveProviderChain(task, env)) {
            expect(estimate).toBeGreaterThanOrEqual(calculateUnits(task, provider.id, durationMs))
          }
        }
      }
    }
  })

  it("語音沒有 durationMs 時，預檢與實扣拿到的是同一個 undefined：兩邊都是 5 units，不會預檢 5、實扣 10", () => {
    // handler 把同一個 event.durationMs 傳給 estimateUnits 與 meterUsage，缺欄位時兩邊一起退回一個 30 秒區間。
    expect(estimateUnits("audio", BASE_ENV)).toBe(5)
    expect(calculateUnits("audio", "gemini")).toBe(5)
    expect(estimateUnits("audio", BASE_ENV, 45_000)).toBe(calculateUnits("audio", "gemini", 45_000))
  })

  it("沒有任何可用 provider 時預估 0 units：沒人會成功，也就沒人會被扣量", () => {
    expect(estimateUnits("text", { ...BASE_ENV, GEMINI_API_KEY: "" })).toBe(0)
    expect(estimateUnits("photo", { ...BASE_ENV, GEMINI_API_KEY: "" })).toBe(0)
  })

  it("固定常用短句維持 0 unit，且完全不寫入帳本", async () => {
    const { db, prepareCalls } = createMockD1()

    const result = await meterUsage(
      { tenantId: "U1", messageType: "text", provider: "local", eventId: "evt-local" },
      { ...BASE_ENV, DB: db }
    )

    expect(result).toEqual({ units: 0, charged: false, outcome: "free" })
    expect(prepareCalls).toHaveLength(0)
  })

  it("白名單租戶維持無限使用，不扣餘額也不寫 debit", async () => {
    const { db, prepareCalls } = createMockD1()

    const result = await meterUsage(
      { tenantId: "family_group_123", messageType: "photo", provider: "gemini", eventId: "evt-1" },
      { ...BASE_ENV, DB: db, ALLOWED_GROUP_IDS: "family_group_123" }
    )

    expect(result.charged).toBe(false)
    expect(result.outcome).toBe("unlimited")
    expect(prepareCalls).toHaveLength(0)
  })

  it("成功處理時以 tenant + 類型 + LINE event id 當冪等鍵扣量", async () => {
    const { db, prepareCalls, bindCalls } = createMockD1()

    const result = await meterUsage(
      {
        tenantId: "U1",
        messageType: "audio",
        provider: "gemini",
        eventId: "evt-audio",
        durationMs: 45_000
      },
      { ...BASE_ENV, DB: db }
    )

    expect(result).toEqual({ units: 10, charged: true, outcome: "charged" })
    const insertIndex = prepareCalls.findIndex((sql) =>
      sql.includes("INSERT OR IGNORE INTO usage_events")
    )
    expect(insertIndex).toBeGreaterThanOrEqual(0)
    // bind 順序：idempotencyKey, tenantId, units, messageType, provider
    expect(bindCalls[insertIndex]).toEqual(["U1:audio:evt-audio", "U1", 10, "audio", "gemini"])
  })

  it("LINE 重送同一個 event 時不重複扣量", async () => {
    // INSERT OR IGNORE 沒有新增列，代表這個 idempotency key 之前已經記過帳。
    const { db } = createMockD1({ inserted: false, status: "completed" })

    const result = await meterUsage(
      { tenantId: "U1", messageType: "text", provider: "gemini", eventId: "evt-resend" },
      { ...BASE_ENV, DB: db }
    )

    expect(result.charged).toBe(false)
    expect(result.outcome).toBe("duplicate")
  })

  it("帳本因餘額不足拒絕扣款時回報 rejected，不當成已收費", async () => {
    const { db } = createMockD1({ inserted: true, status: "rejected" })

    const result = await meterUsage(
      { tenantId: "U1", messageType: "photo", provider: "gemini", eventId: "evt-broke" },
      { ...BASE_ENV, DB: db }
    )

    expect(result.charged).toBe(false)
    expect(result.outcome).toBe("rejected")
  })

  it("沒有 tenant id 時不扣量也不寫帳本", async () => {
    const { db, prepareCalls } = createMockD1()

    const result = await meterUsage(
      { tenantId: undefined, messageType: "text", provider: "gemini", eventId: "evt-none" },
      { ...BASE_ENV, DB: db }
    )

    expect(result.charged).toBe(false)
    expect(result.outcome).toBe("anonymous")
    expect(prepareCalls).toHaveLength(0)
  })

  it("扣量寫入的欄位只有數字、類型與 opaque 識別碼，不含訊息內容", async () => {
    const { db, bindCalls } = createMockD1()

    await meterUsage(
      { tenantId: "U1", messageType: "text", provider: "openai", eventId: "evt-privacy" },
      { ...BASE_ENV, DB: db }
    )

    const written = JSON.stringify(bindCalls)
    expect(written).not.toContain("Ibu sudah makan")
    // 冪等鍵只由 tenant、類型與 LINE event id 組成，不會夾帶使用者文字
    expect(buildUsageIdempotencyKey("U1", "text", "evt-privacy")).toBe("U1:text:evt-privacy")
  })

  it("沒有 D1 時仍回報已扣量，讓 KV-only 的極簡部署維持既有計數", async () => {
    const store = new Map<string, string>()
    const mockKv = {
      get: vi.fn(async () => null),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value)
      })
    } as unknown as KVNamespace

    const result = await meterUsage(
      { tenantId: "U1", messageType: "photo", provider: "gemini", eventId: "evt-kv" },
      { ...BASE_ENV, BOT_KV: mockKv }
    )

    expect(result).toEqual({ units: 5, charged: true, outcome: "charged" })
  })

  it("扣款後餘額低於門檻時，額外推播一次雙語低餘額提醒，但不影響原本的扣量結果", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const { db } = createMockD1()
    const store = new Map<string, string>()
    // 扣款前快取顯示只剩 6 units，扣掉這筆 5 units 的照片辨識後只剩 1 units，低於提醒門檻
    store.set(
      "quota:U-low",
      JSON.stringify({
        usedCount: 100,
        limit: 100,
        periodStart: getCurrentPeriodStart(),
        tier: "free",
        availableUnits: 6
      })
    )
    const mockKv = {
      get: vi.fn(async (key: string) => {
        const value = store.get(key)
        return value ? JSON.parse(value) : null
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value)
      })
    } as unknown as KVNamespace

    const result = await meterUsage(
      { tenantId: "U-low", messageType: "photo", provider: "gemini", eventId: "evt-low-balance" },
      { ...BASE_ENV, DB: db, BOT_KV: mockKv }
    )

    expect(result).toEqual({ units: 5, charged: true, outcome: "charged" })
    expect(fetchSpy).toHaveBeenCalledOnce()
    const pushBody = JSON.parse((fetchSpy.mock.calls[0]![1] as RequestInit).body as string)
    expect(pushBody.to).toBe("U-low")
    // 推廣期付費入口是關的，提醒不能再叫使用者去 /加值（Issue #89）；BASE_ENV 沒設 PAYMENTS_ENABLED，
    // 正好也是 fail-closed 的預設情境。
    expect(pushBody.messages[0].text).toContain("推廣期免費額度即將用完")
    expect(pushBody.messages[0].text).toContain("Saldo kuota gratis Anda hampir habis")
    expect(pushBody.messages[0].text).not.toContain("/加值")
  })

  it("新租戶第一則訊息扣款後不該誤觸低餘額提醒（快取要反映真實免費額度，不是 0）", async () => {
    // 新租戶在 wallet 建立前，checkQuota 只能先用 monthly_limit 算出的快取值；
    // 若快取寫成 0，扣款後會變成負值被 clamp 成 0，第一則訊息就會被誤判成低餘額。
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const { db } = createMockD1()
    const store = new Map<string, string>()
    const mockKv = {
      get: vi.fn(async (key: string) => {
        const value = store.get(key)
        return value ? JSON.parse(value) : null
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value)
      })
    } as unknown as KVNamespace

    // 翻譯前的預檢：D1 查不到這個租戶，會建立新 tenant 並寫入快取
    await checkQuota("U-new-tenant", { ...BASE_ENV, DB: db, BOT_KV: mockKv })

    const result = await meterUsage(
      { tenantId: "U-new-tenant", messageType: "text", provider: "gemini", eventId: "evt-first" },
      { ...BASE_ENV, DB: db, BOT_KV: mockKv }
    )

    expect(result).toEqual({ units: 1, charged: true, outcome: "charged" })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

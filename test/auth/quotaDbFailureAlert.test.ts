// 檔案用途：驗證 D1 查詢／扣量失敗時，額度層會發出節流告警，而不是只寫 log 靜默放行。
// 所在層：test/auth，對應 src/auth/quota.ts 的兩個 catch 與 src/ops/alert.ts 的 sendThrottledAlert。
// 主要關聯：2026-12 正式 D1 缺 wallets 等表，額度預檢一律放行、扣量全數失敗卻沒有任何告警；這組測試釘住那條路徑必須出聲。

import { describe, it, expect, vi, afterEach } from "vitest"
import { checkQuota, incrementQuotaUsage } from "../../src/auth/quota"
import {
  ALERT_DELIVERY_TIMEOUT_MS,
  ALERT_THROTTLE_SECONDS,
  sendThrottledAlert
} from "../../src/ops/alert"
import type { Env } from "../../src/config/env"

// 模擬「資料表不存在」：任何 SQL 都丟出 D1 的 no such table 錯誤。
const brokenDb = (): D1Database => {
  const fail = () => {
    throw new Error("D1_ERROR: no such table: wallets: SQLITE_ERROR")
  }
  const statement = {
    bind: () => statement,
    first: async () => fail(),
    run: async () => fail(),
    all: async () => fail()
  }
  return {
    prepare: () => statement,
    batch: async () => fail()
  } as unknown as D1Database
}

// 最小可用的 KV：只實作這條路徑會用到的 get／put／delete，put 會記錄 TTL 方便斷言。
const memoryKv = () => {
  const store = new Map<string, string>()
  const ttls = new Map<string, number | undefined>()
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      store.set(key, value)
      ttls.set(key, options?.expirationTtl)
    },
    delete: async (key: string) => {
      store.delete(key)
    }
  }
  return { kv: kv as unknown as KVNamespace, store, ttls }
}

// 假的 LINE 使用者 ID，只用來確認告警推播的收件人。
const OWNER = "U-owner-test"
const TENANT = "C0123456789abcdef0123456789abcdef"

const buildEnv = (kv: KVNamespace): Env => ({
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "access-token",
  GEMINI_API_KEY: "gemini-key",
  ALERT_LINE_USER_ID: OWNER,
  DB: brokenDb(),
  BOT_KV: kv
})

const pushTexts = (fetchSpy: ReturnType<typeof vi.fn>): string[] =>
  fetchSpy.mock.calls
    .filter(([url]) => String(url).includes("/message/push"))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string).messages[0].text as string)

describe("D1 失敗時的額度告警", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("額度查詢失敗時仍放行，但會推播告警給管理者", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const { kv } = memoryKv()

    const result = await checkQuota(TENANT, buildEnv(kv), 1)

    // 放行是既定取捨（不擋看護翻譯），重點是不能再靜默。
    expect(result.allowed).toBe(true)
    const texts = pushTexts(fetchSpy)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain("額度查詢失敗")
  })

  it("扣量寫入失敗時回報未扣款，並推播告警", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const { kv } = memoryKv()

    const result = await incrementQuotaUsage(
      TENANT,
      "text",
      buildEnv(kv),
      `${TENANT}:text:evt-1`,
      "gemini",
      1
    )

    expect(result).toEqual({ accepted: false, duplicate: false })
    const texts = pushTexts(fetchSpy)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain("扣量寫入失敗")
  })

  it("同一類失敗在節流視窗內只推播一次，避免燒光 LINE 訊息額度", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const { kv } = memoryKv()
    const env = buildEnv(kv)

    for (let i = 0; i < 5; i++) await checkQuota(TENANT, env, 1)

    expect(pushTexts(fetchSpy)).toHaveLength(1)
  })
})

describe("sendThrottledAlert", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("送達後才寫入節流鍵，TTL 為節流視窗", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))
    const { kv, store, ttls } = memoryKv()

    const delivered = await sendThrottledAlert("k", "summary", buildEnv(kv))

    expect(delivered).toBe(true)
    expect(store.get("alert-throttle:k")).toBe("1")
    expect(ttls.get("alert-throttle:k")).toBe(ALERT_THROTTLE_SECONDS)
  })

  it("推播失敗時不寫節流鍵，下一次仍會重試", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: false, status: 429 })
    vi.stubGlobal("fetch", fetchSpy)
    const { kv, store } = memoryKv()
    const env = buildEnv(kv)

    expect(await sendThrottledAlert("k", "summary", env)).toBe(false)
    expect(store.has("alert-throttle:k")).toBe(false)

    await sendThrottledAlert("k", "summary", env)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it("沒有 KV 時照樣送出，寧可多送也不要靜音", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const env: Env = { ...buildEnv(memoryKv().kv), BOT_KV: undefined }

    await sendThrottledAlert("k", "summary", env)
    await sendThrottledAlert("k", "summary", env)

    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it("20 筆併發呼叫共用同一個節流鍵時，in-flight 協調只會發送一則推播", async () => {
    let releasePush!: () => void
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve
    })
    const fetchSpy = vi.fn().mockImplementation(async () => {
      await pushGate
      return { ok: true }
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { kv, store } = memoryKv()
    const env = buildEnv(kv)

    const batch = Promise.all(Array.from({ length: 20 }, () => checkQuota(TENANT, env, 1)))
    releasePush()
    const results = await batch

    expect(results.every((r) => r.allowed)).toBe(true)
    expect(pushTexts(fetchSpy)).toHaveLength(1)
    expect(store.get("alert-throttle:quota_db_query_failed")).toBe("1")
  })

  it("併發推播失敗時不寫入節流鍵，後續呼叫仍會重試直到成功", async () => {
    let releaseFirstWave!: () => void
    const firstWaveGate = new Promise<void>((resolve) => {
      releaseFirstWave = resolve
    })
    let callCount = 0
    const fetchSpy = vi.fn().mockImplementation(async () => {
      callCount += 1
      if (callCount === 1) {
        await firstWaveGate
        return { ok: false, status: 503 }
      }
      return { ok: true }
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { kv, store } = memoryKv()
    const env = buildEnv(kv)

    const firstWave = Promise.all([
      sendThrottledAlert("k", "summary", env),
      sendThrottledAlert("k", "summary", env)
    ])
    releaseFirstWave()
    await expect(firstWave).resolves.toEqual([false, false])
    expect(store.has("alert-throttle:k")).toBe(false)

    await expect(sendThrottledAlert("k", "summary", env)).resolves.toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(store.get("alert-throttle:k")).toBe("1")
  })

  it("LINE Push 卡死時會在 ALERT_DELIVERY_TIMEOUT_MS 內結束告警並回傳 checkQuota 放行結果", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (String(url).includes("/message/push")) {
          return new Promise(() => undefined)
        }
        return Promise.resolve({ ok: false, status: 404 })
      })
    )
    const { kv, store } = memoryKv()

    const pending = checkQuota(TENANT, buildEnv(kv), 1)
    await vi.advanceTimersByTimeAsync(ALERT_DELIVERY_TIMEOUT_MS)

    await expect(pending).resolves.toMatchObject({ allowed: true })
    expect(store.has("alert-throttle:quota_db_query_failed")).toBe(false)
  })
})

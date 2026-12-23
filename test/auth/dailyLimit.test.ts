// 檔案用途：驗證 Issue #90 的每日軟限流層——月額度之外的第二道節奏限制。
// 所在層：test/auth，保護 src/auth/quota.ts 新增的 checkQuota 日上限包裝與 incrementQuotaUsage 的日計數寫入。
// 主要關聯：使用假 KV（Map 實作）與假 D1，並用 vi.setSystemTime 控制台北時間跨日情境。

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkQuota,
  incrementQuotaUsage,
  quotaRejectionMessage,
  DAILY_LIMIT_UNITS,
  DAILY_LIMIT_REACHED_MESSAGE
} from "../../src/auth/quota"
import type { Env } from "../../src/config/env"

// 台北時間（UTC+8）中午的一個固定時間點，避免測試在日界線附近跑出不穩定結果。
const TAIPEI_NOON_UTC = "2026-09-20T04:00:00Z"

const makeMockKv = (initial: Record<string, string> = {}): KVNamespace => {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value)
    })
  } as unknown as KVNamespace
}

// 月額度充足時的假 D1：available_units 給很大的數字，確保被擋下的只會是日上限。
const makeMockDbWithAmpleBalance = (): D1Database => {
  const mockFirst = vi.fn().mockResolvedValue({
    tier: "free",
    monthly_limit: 300,
    used_count: 0,
    period_start: new Date().toISOString().slice(0, 7) + "-01",
    available_units: 10000,
    free_units: 300
  })
  const mockPrepare = vi.fn().mockReturnValue({
    bind: vi.fn().mockReturnValue({
      first: mockFirst,
      run: vi.fn().mockResolvedValue({ success: true })
    })
  })
  return { prepare: mockPrepare } as unknown as D1Database
}

const baseEnv = (overrides: Partial<Env> = {}): Env => ({
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "key",
  ...overrides
})

describe("每日軟限流（Issue #90）", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("今日用量未達上限時應放行，並回報今日已用 units", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = makeMockKv({ "daily:U-a:2026-09-20": "10" })
    const env = baseEnv({ DB: makeMockDbWithAmpleBalance(), BOT_KV: kv })

    const result = await checkQuota("U-a", env, 1)

    expect(result.allowed).toBe(true)
    expect(result.dailyUsedUnits).toBe(10)
  })

  it("剛好用到上限時仍應放行（30 units 上限，已用 29 + 1）", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = makeMockKv({ "daily:U-edge:2026-09-20": String(DAILY_LIMIT_UNITS - 1) })
    const env = baseEnv({ DB: makeMockDbWithAmpleBalance(), BOT_KV: kv })

    const result = await checkQuota("U-edge", env, 1)

    expect(result.allowed).toBe(true)
  })

  it("超過每日上限時應擋下並標記 daily_limit_reached，訊息不提加值", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = makeMockKv({ "daily:U-over:2026-09-20": String(DAILY_LIMIT_UNITS) })
    const env = baseEnv({ DB: makeMockDbWithAmpleBalance(), BOT_KV: kv })

    const result = await checkQuota("U-over", env, 1)

    expect(result.allowed).toBe(false)
    expect(result.reason).toBe("daily_limit_reached")
    expect(quotaRejectionMessage(result, env)).toBe(DAILY_LIMIT_REACHED_MESSAGE)
    expect(DAILY_LIMIT_REACHED_MESSAGE).not.toContain("/加值")
  })

  it("跨過台北時間午夜後，日用量應自動視為 0（不同日期的 KV 鍵）", async () => {
    vi.useFakeTimers()
    // UTC 2026-09-19T14:00:00Z = 台北時間 2026-09-19T22:00:00，當天在台北已經用滿上限
    vi.setSystemTime(new Date("2026-09-19T14:00:00Z"))
    const kv = makeMockKv({ "daily:U-cross:2026-09-19": String(DAILY_LIMIT_UNITS) })
    const env = baseEnv({ DB: makeMockDbWithAmpleBalance(), BOT_KV: kv })

    const beforeMidnight = await checkQuota("U-cross", env, 1)
    expect(beforeMidnight.allowed).toBe(false)

    // 跨過台北午夜，UTC 2026-09-19T17:00:00Z = 台北時間 2026-09-20T01:00:00
    vi.setSystemTime(new Date("2026-09-19T17:00:00Z"))
    const afterMidnight = await checkQuota("U-cross", env, 1)

    expect(afterMidnight.allowed).toBe(true)
    expect(afterMidnight.dailyUsedUnits).toBe(0)
  })

  it("白名單租戶不受每日上限限制", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = makeMockKv({ "daily:U-vip:2026-09-20": String(DAILY_LIMIT_UNITS * 10) })
    const env = baseEnv({
      DB: makeMockDbWithAmpleBalance(),
      BOT_KV: kv,
      UNLIMITED_TENANT_IDS: "U-vip"
    })

    const result = await checkQuota("U-vip", env, 1)

    expect(result.allowed).toBe(true)
    expect(result.dailyUsedUnits).toBeUndefined()
  })

  it("BOT_KV 讀取失敗時應 fail-open，不擋下請求", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = {
      get: vi.fn().mockRejectedValue(new Error("kv down")),
      put: vi.fn().mockResolvedValue(undefined)
    } as unknown as KVNamespace
    const env = baseEnv({ DB: makeMockDbWithAmpleBalance(), BOT_KV: kv })

    const result = await checkQuota("U-kvdown", env, 1)

    expect(result.allowed).toBe(true)
  })

  it("沒有 BOT_KV 時完全不受日上限影響（月額度判斷維持原樣）", async () => {
    const env = baseEnv({ DB: makeMockDbWithAmpleBalance() })

    const result = await checkQuota("U-no-kv", env, 1)

    expect(result.allowed).toBe(true)
    expect(result.dailyUsedUnits).toBeUndefined()
  })

  it("incrementQuotaUsage 扣款成功後應把 units 加進當日 KV 計數", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = makeMockKv({ "daily:U-inc:2026-09-20": "5" })
    const mockRun = vi.fn().mockResolvedValue({ success: true })
    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({ run: mockRun })
    })
    const mockDb = {
      prepare: mockPrepare,
      batch: vi
        .fn()
        .mockResolvedValue([
          { meta: { changes: 1 } },
          { meta: { changes: 1 } },
          { meta: { changes: 1 } },
          { meta: { changes: 1 } },
          { meta: { changes: 1 } },
          { results: [{ status: "completed" }] }
        ])
    } as unknown as D1Database

    await incrementQuotaUsage(
      "U-inc",
      "text",
      baseEnv({ DB: mockDb, BOT_KV: kv }),
      "U-inc:text:evt-1",
      "gemini",
      3
    )

    expect(await kv.get("daily:U-inc:2026-09-20")).toBe("8")
  })

  it("重複事件（duplicate）不應重複累加當日 KV 計數", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(TAIPEI_NOON_UTC))

    const kv = makeMockKv({ "daily:U-dup:2026-09-20": "5" })
    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({ run: vi.fn().mockResolvedValue({ success: true }) })
    })
    const mockDb = {
      prepare: mockPrepare,
      batch: vi
        .fn()
        .mockResolvedValue([
          { meta: { changes: 0 } },
          { meta: { changes: 0 } },
          { meta: { changes: 0 } },
          { meta: { changes: 0 } },
          { meta: { changes: 0 } },
          { results: [{ status: "completed" }] }
        ])
    } as unknown as D1Database

    await incrementQuotaUsage(
      "U-dup",
      "text",
      baseEnv({ DB: mockDb, BOT_KV: kv }),
      "U-dup:text:evt-1",
      "gemini",
      3
    )

    expect(await kv.get("daily:U-dup:2026-09-20")).toBe("5")
  })
})

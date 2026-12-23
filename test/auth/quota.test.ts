// 檔案用途：驗證翻譯額度、白名單與家庭群組授權的核心規則。
// 所在層：test/auth，保護 src/auth/quota.ts 的 KV／D1 邊界行為。
// 主要關聯：使用模擬 Env，確認額度耗盡時不會誤擋家庭群組。

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkQuota,
  getCurrentPeriodStart,
  incrementQuotaUsage,
  maybeSendLowBalanceWarning,
  quotaRejectionMessage,
  rememberOwnerGroup,
  INSUFFICIENT_UNITS_MESSAGE,
  LOW_BALANCE_REMINDER_MESSAGE,
  LOW_BALANCE_THRESHOLD_UNITS,
  QUOTA_EXCEEDED_MESSAGE
} from "../../src/auth/quota"
import type { Env } from "../../src/config/env"

describe("Quota Management Service", () => {
  it("應正確產生當前月份起算日格式 (YYYY-MM-01)", () => {
    const testDate = new Date("2026-07-25T17:30:00Z")
    expect(getCurrentPeriodStart(testDate)).toBe("2026-07-01")
  })

  it("當未設定 DB 與 KV 時，應降級並預設允許翻譯 (專案極簡相容性)", async () => {
    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key"
    }

    const result = await checkQuota("user123", mockEnv)
    expect(result.allowed).toBe(true)
    expect(result.limit).toBe(100)
    expect(result.tier).toBe("free")
  })

  it("當 KV 中的紀錄超出 limit 時，應回傳 allowed: false", async () => {
    const currentPeriod = getCurrentPeriodStart()
    const mockKv = {
      get: vi.fn().mockResolvedValue({
        usedCount: 100,
        limit: 100,
        periodStart: currentPeriod,
        tier: "free"
      }),
      put: vi.fn().mockResolvedValue(undefined)
    } as unknown as KVNamespace

    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      BOT_KV: mockKv
    }

    const result = await checkQuota("user123", mockEnv)
    expect(result.allowed).toBe(false)
    expect(result.usedCount).toBe(100)
  })

  it("當 D1 資料庫查詢回應未超出額度時，應允許翻譯", async () => {
    const currentPeriod = getCurrentPeriodStart()
    const mockFirst = vi.fn().mockResolvedValue({
      tier: "free",
      monthly_limit: 100,
      used_count: 50,
      period_start: currentPeriod
    })

    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({
        first: mockFirst
      })
    })

    const mockDb = { prepare: mockPrepare } as unknown as D1Database

    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: mockDb
    }

    const result = await checkQuota("group456", mockEnv)
    expect(result.allowed).toBe(true)
    expect(result.usedCount).toBe(50)
  })

  it("當租戶跨月時，應自動重置已使用句數並更新 period_start", async () => {
    const oldPeriod = "2026-06-01"
    const mockFirst = vi.fn().mockResolvedValue({
      tier: "free",
      monthly_limit: 100,
      used_count: 100,
      period_start: oldPeriod,
      available_units: 0,
      free_units: 100
    })

    const mockRun = vi.fn().mockResolvedValue({ success: true })
    // bind 回傳的物件帶著 sql，讓下面能檢查 batch 裡語句的順序與內容。
    const mockPrepare = vi.fn((sql: string) => ({
      bind: vi.fn(() => ({ sql, first: mockFirst, run: mockRun }))
    }))
    const mockBatch = vi
      .fn()
      .mockResolvedValue([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { results: [{ available_units: 100 }] }
      ])

    const mockDb = { prepare: mockPrepare, batch: mockBatch } as unknown as D1Database

    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: mockDb
    }

    const result = await checkQuota("group789", mockEnv)
    expect(result.allowed).toBe(true)
    expect(result.usedCount).toBe(0)
    // 餘額取自 batch 讀回的 wallets，而不是在 JS 端重算
    expect(result.availableUnits).toBe(100)

    // 跨月重置必須是同一個 batch，而且 wallets 先於 tenants：wallets 那句要用還沒歸零的 used_count 算上月剩餘免費額度
    expect(mockBatch).toHaveBeenCalledOnce()
    const statements = (mockBatch.mock.calls[0]![0] as { sql: string }[]).map((s) => s.sql)
    expect(statements[0]).toContain("UPDATE wallets")
    expect(statements[0]).toContain("SELECT used_count FROM tenants")
    expect(statements[0]).toContain("period_start <> ?")
    expect(statements[1]).toContain("UPDATE tenants SET used_count = 0")
    // tenants 也要用同一個條件：晚到的重置不能把本月已扣掉的 used_count 再歸零
    expect(statements[1]).toContain("period_start <> ?")
    expect(statements[2]).toContain("SELECT available_units FROM wallets")
  })

  it("呼叫 incrementQuotaUsage 應正確發起 D1 UPDATE 與 INSERT", async () => {
    const mockRun = vi.fn().mockResolvedValue({ success: true })
    const mockBind = vi.fn().mockReturnValue({ run: mockRun })
    const mockPrepare = vi.fn().mockReturnValue({ bind: mockBind })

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
          { meta: { changes: 1 } },
          { results: [{ status: "completed" }] }
        ])
    } as unknown as D1Database

    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: mockDb
    }

    await incrementQuotaUsage("group789", "text", mockEnv, "group789:text:evt-1", "gemini", 1)
    expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining("monthly_limit - used_count"))
    expect(mockPrepare).toHaveBeenCalledWith(
      expect.stringContaining("INSERT OR IGNORE INTO usage_events")
    )
  })

  it("當租戶 ID 在 ALLOWED_GROUP_IDS 或 UNLIMITED_TENANT_IDS 白名單時，應直接給予無限使用權限 (limit: 999999)", async () => {
    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      ALLOWED_GROUP_IDS: "family_group_123,other_group"
    }

    const result = await checkQuota("family_group_123", mockEnv)
    expect(result.allowed).toBe(true)
    expect(result.limit).toBe(999999)
    expect(result.tier).toBe("pro")
  })

  it("雇主在群組發言後，該群組後續訊息不受免費額度限制", async () => {
    const store = new Map<string, string>()
    const mockKv = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value)
      })
    } as unknown as KVNamespace
    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      ALERT_LINE_USER_ID: "U-owner",
      BOT_KV: mockKv
    }

    await rememberOwnerGroup("G-family", "U-owner", mockEnv)
    const result = await checkQuota("G-family", mockEnv)

    expect(result.allowed).toBe(true)
    expect(result.limit).toBe(999999)
    expect(mockKv.put).toHaveBeenCalledWith("owner-group:G-family", "1", {
      expirationTtl: 7 * 24 * 60 * 60
    })
  })

  it("不會把非雇主發言的群組誤記成無限額度", async () => {
    const currentPeriod = getCurrentPeriodStart()
    const mockKv = {
      get: vi.fn(async (key: string, type?: string) => {
        if (key === "quota:G-family" && type === "json") {
          return { usedCount: 100, limit: 100, periodStart: currentPeriod, tier: "free" }
        }
        return null
      }),
      put: vi.fn()
    } as unknown as KVNamespace
    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      ALERT_LINE_USER_ID: "U-owner",
      BOT_KV: mockKv
    }

    await rememberOwnerGroup("G-family", "U-caregiver", mockEnv)
    const result = await checkQuota("G-family", mockEnv)

    expect(result.allowed).toBe(false)
  })

  it("確認超額提示包含了正確的中印雙語說明", () => {
    expect(QUOTA_EXCEEDED_MESSAGE).toContain("kuota terjemahan gratis bulan ini telah habis")
    expect(QUOTA_EXCEEDED_MESSAGE).toContain("本月免費翻譯額度已用完")
  })

  it("餘額只剩 3 units 時，10 units 的語音應被擋下並標記為餘額不足", async () => {
    const mockFirst = vi.fn().mockResolvedValue({
      tier: "free",
      monthly_limit: 100,
      used_count: 100,
      period_start: getCurrentPeriodStart(),
      available_units: 3,
      free_units: 0
    })
    const mockRun = vi.fn().mockResolvedValue({ success: true })
    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({ first: mockFirst, run: mockRun })
    })
    const mockDb = { prepare: mockPrepare } as unknown as D1Database

    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: mockDb
    }

    const audio = await checkQuota("U-low", mockEnv, 10)
    expect(audio.allowed).toBe(false)
    expect(audio.reason).toBe("insufficient_units")
    expect(quotaRejectionMessage(audio)).toBe(INSUFFICIENT_UNITS_MESSAGE)

    // 同一個租戶還買得起 1 unit 的 Gemini 文字翻譯，不該被一起鎖死
    const text = await checkQuota("U-low", mockEnv, 1)
    expect(text.allowed).toBe(true)
  })

  it("免費額度用完但完全沒有預付餘額時，沿用既有的額度用罄文案", async () => {
    const mockFirst = vi.fn().mockResolvedValue({
      tier: "free",
      monthly_limit: 100,
      used_count: 100,
      period_start: getCurrentPeriodStart(),
      available_units: 0,
      free_units: 0
    })
    const mockRun = vi.fn().mockResolvedValue({ success: true })
    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({ first: mockFirst, run: mockRun })
    })
    const mockDb = { prepare: mockPrepare } as unknown as D1Database

    const result = await checkQuota("U-empty", {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: mockDb
    })

    expect(result.allowed).toBe(false)
    expect(result.reason).toBe("quota_exhausted")
    expect(quotaRejectionMessage(result)).toBe(QUOTA_EXCEEDED_MESSAGE)
  })

  it("免費句數用完但有加值餘額時，KV 快取不得直接擋下請求", async () => {
    const mockKv = {
      get: vi.fn().mockResolvedValue({
        usedCount: 100,
        limit: 100,
        periodStart: getCurrentPeriodStart(),
        tier: "free",
        availableUnits: 500
      }),
      put: vi.fn().mockResolvedValue(undefined)
    } as unknown as KVNamespace

    const result = await checkQuota("U-topped-up", {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      BOT_KV: mockKv
    })

    expect(result.allowed).toBe(true)
  })

  it("帳本回報重複事件時，不應把 KV 的已使用句數再加一次", async () => {
    const store = new Map<string, string>()
    store.set(
      "quota:U-dup",
      JSON.stringify({
        usedCount: 10,
        limit: 100,
        periodStart: getCurrentPeriodStart(),
        tier: "free",
        availableUnits: 90
      })
    )
    const mockKv = {
      get: vi.fn(async (key: string) => JSON.parse(store.get(key) ?? "null")),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value)
      })
    } as unknown as KVNamespace

    const mockRun = vi.fn().mockResolvedValue({ success: true })
    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({ run: mockRun })
    })
    // 第一筆 changes = 0 代表 INSERT OR IGNORE 撞到既有的 idempotency key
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

    const result = await incrementQuotaUsage(
      "U-dup",
      "text",
      {
        LINE_CHANNEL_SECRET: "sec",
        LINE_CHANNEL_ACCESS_TOKEN: "tok",
        GEMINI_API_KEY: "key",
        DB: mockDb,
        BOT_KV: mockKv
      },
      "U-dup:text:whe-1",
      "gemini",
      1
    )

    expect(result.duplicate).toBe(true)
    expect(JSON.parse(store.get("quota:U-dup") as string).usedCount).toBe(10)
  })

  it("舊版快取沒有 availableUnits 時，應回 D1 問真實餘額而不是直接擋下", async () => {
    // 這筆快取是本次改版前寫入的：只有 usedCount/limit，沒有餘額欄位
    const mockKv = {
      get: vi.fn().mockResolvedValue({
        usedCount: 100,
        limit: 100,
        periodStart: getCurrentPeriodStart(),
        tier: "free"
      }),
      put: vi.fn().mockResolvedValue(undefined)
    } as unknown as KVNamespace

    const mockFirst = vi.fn().mockResolvedValue({
      tier: "free",
      monthly_limit: 100,
      used_count: 100,
      period_start: getCurrentPeriodStart(),
      available_units: 500,
      free_units: 0
    })
    const mockPrepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({
        first: mockFirst,
        run: vi.fn().mockResolvedValue({ success: true })
      })
    })

    const result = await checkQuota(
      "U-legacy-cache",
      {
        LINE_CHANNEL_SECRET: "sec",
        LINE_CHANNEL_ACCESS_TOKEN: "tok",
        GEMINI_API_KEY: "key",
        DB: { prepare: mockPrepare } as unknown as D1Database,
        BOT_KV: mockKv
      },
      5
    )

    expect(mockFirst).toHaveBeenCalled()
    expect(result.allowed).toBe(true)
    expect(result.availableUnits).toBe(500)
  })

  describe("maybeSendLowBalanceWarning", () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it("餘額低於門檻且尚未提醒過時，應推播一次雙語提醒並設定節流旗標", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const store = new Map<string, string>()
      const mockKv = {
        get: vi.fn(async (key: string) => store.get(key) ?? null),
        put: vi.fn(async (key: string, value: string) => {
          store.set(key, value)
        })
      } as unknown as KVNamespace

      await maybeSendLowBalanceWarning("U-low-balance", LOW_BALANCE_THRESHOLD_UNITS, {
        LINE_CHANNEL_SECRET: "sec",
        LINE_CHANNEL_ACCESS_TOKEN: "tok",
        GEMINI_API_KEY: "key",
        BOT_KV: mockKv
      })

      expect(fetchSpy).toHaveBeenCalledOnce()
      const pushBody = JSON.parse((fetchSpy.mock.calls[0]![1] as RequestInit).body as string)
      expect(pushBody.messages[0].text).toBe(LOW_BALANCE_REMINDER_MESSAGE)
      expect(store.get("lowbal-warned:U-low-balance")).toBe("1")
    })

    it("已經提醒過的租戶在節流期間內不應重複推播", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const mockKv = {
        get: vi.fn().mockResolvedValue("1"),
        put: vi.fn()
      } as unknown as KVNamespace

      await maybeSendLowBalanceWarning("U-already-warned", 5, {
        LINE_CHANNEL_SECRET: "sec",
        LINE_CHANNEL_ACCESS_TOKEN: "tok",
        GEMINI_API_KEY: "key",
        BOT_KV: mockKv
      })

      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it("餘額仍高於門檻時不應推播", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const mockKv = { get: vi.fn(), put: vi.fn() } as unknown as KVNamespace

      await maybeSendLowBalanceWarning("U-plenty", LOW_BALANCE_THRESHOLD_UNITS + 1, {
        LINE_CHANNEL_SECRET: "sec",
        LINE_CHANNEL_ACCESS_TOKEN: "tok",
        GEMINI_API_KEY: "key",
        BOT_KV: mockKv
      })

      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it("扣款時算不出剩餘餘額（無 KV）時不應推播", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)

      await maybeSendLowBalanceWarning("U-no-kv", undefined, {
        LINE_CHANNEL_SECRET: "sec",
        LINE_CHANNEL_ACCESS_TOKEN: "tok",
        GEMINI_API_KEY: "key"
      })

      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })
})

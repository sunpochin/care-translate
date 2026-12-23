// 檔案用途：驗證 D1 帳本 repository 的唯一鍵與原子扣量 SQL 邊界。
// 所在層：test/db，避免未來把扣量改回非原子 SELECT + UPDATE。
// 主要關聯：對應 src/db/ledger.ts；db 用 vi.fn 假 D1（prepare/batch），不接真實資料庫。真實 SQL 行為（changes()、外鍵、重送）由 test/db/ledgerD1.test.ts 用 miniflare 驗證。

import { describe, expect, it, vi } from "vitest"
import {
  ensureWallet,
  listRecentUsageEvents,
  recordCreditEvent,
  recordUsageEvent
} from "../../src/db/ledger"

const makeDb = (batchResults: unknown[]): D1Database => {
  const prepare = vi.fn((sql: string) => ({
    sql,
    bind: vi.fn(() => ({ run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }) }))
  }))
  return {
    prepare,
    batch: vi.fn().mockResolvedValue(batchResults)
  } as unknown as D1Database
}

describe("D1 usage ledger repository", () => {
  it("以唯一 key 記錄成功扣量並回傳完成狀態", async () => {
    const db = makeDb([
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { results: [{ status: "completed" }] }
    ])

    const result = await recordUsageEvent(db, {
      tenantId: "tenant-1",
      idempotencyKey: "line-message-1",
      units: 5,
      messageType: "photo",
      provider: "gemini"
    })

    expect(result).toEqual({ accepted: true, duplicate: false })
    expect(db.batch).toHaveBeenCalledOnce()
    expect(
      String((db.batch as unknown as { mock: { calls: unknown[][][] } }).mock.calls[0]?.[0]?.length)
    ).toBe("6")
  })

  it("重試已存在的 key 不會接受第二次扣量", async () => {
    const db = makeDb([
      { meta: { changes: 0 } },
      { meta: { changes: 0 } },
      { meta: { changes: 0 } },
      { meta: { changes: 0 } },
      { meta: { changes: 0 } },
      { results: [{ status: "completed" }] }
    ])

    await expect(
      recordUsageEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "line-message-1",
        units: 1,
        messageType: "text",
        provider: "gemini"
      })
    ).resolves.toEqual({ accepted: true, duplicate: true })
  })

  it("舊 tenants 可以一次初始化 wallet", async () => {
    const db = makeDb([])
    await ensureWallet(db, "tenant-1")
    expect(
      (db.prepare as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0]
    ).toContain("monthly_limit - used_count")
  })

  it("credit/refund/adjustment 共用 append-only ledger 與冪等鍵", async () => {
    const db = makeDb([{ meta: { changes: 1 } }, { meta: { changes: 1 } }])
    await expect(
      recordCreditEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "refund-1",
        units: 5,
        kind: "refund"
      })
    ).resolves.toBe(true)
  })

  it("batch 沒回任何結果時 recordCreditEvent 視為沒入帳，不會誤報成功", async () => {
    const db = makeDb([])
    await expect(
      recordCreditEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "credit-empty",
        units: 5,
        kind: "credit"
      })
    ).resolves.toBe(false)
  })

  it("recordCreditEvent 收到非整數或負數 units 時 throw，且不會打任何 D1 語句", async () => {
    const db = makeDb([])

    await expect(
      recordCreditEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "credit-bad-1",
        units: 1.5,
        kind: "credit"
      })
    ).rejects.toThrow("credit units must be a non-negative integer")

    await expect(
      recordCreditEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "credit-bad-2",
        units: -1,
        kind: "credit"
      })
    ).rejects.toThrow("credit units must be a non-negative integer")

    expect(db.prepare).not.toHaveBeenCalled()
    expect(db.batch).not.toHaveBeenCalled()
  })

  it("recordUsageEvent 收到非整數或負數 units 時 throw，且不會打任何 D1 語句", async () => {
    const db = makeDb([])

    await expect(
      recordUsageEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "usage-bad-1",
        units: 2.5,
        messageType: "text",
        provider: "gemini"
      })
    ).rejects.toThrow("usage units must be a non-negative integer")

    await expect(
      recordUsageEvent(db, {
        tenantId: "tenant-1",
        idempotencyKey: "usage-bad-2",
        units: -3,
        messageType: "text",
        provider: "gemini"
      })
    ).rejects.toThrow("usage units must be a non-negative integer")

    expect(db.prepare).not.toHaveBeenCalled()
    expect(db.batch).not.toHaveBeenCalled()
  })

  it("只讀最近 completed 事件供用量卡片展示", async () => {
    const rows = [
      { units: 5, message_type: "photo", created_at: "2026-09-10T08:00:00.000Z" },
      { units: 1, message_type: "text", created_at: "2026-09-09T03:00:00.000Z" }
    ]
    const bind = vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue({ results: rows }) })
    const prepare = vi.fn().mockReturnValue({ bind })
    const db = { prepare, batch: vi.fn() } as unknown as D1Database

    const result = await listRecentUsageEvents(db, "tenant-1", 5)

    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("status = 'completed'"))
    expect(bind).toHaveBeenCalledWith("tenant-1", 5)
    expect(result).toEqual([
      { units: 5, messageType: "photo", createdAt: "2026-09-10T08:00:00.000Z" },
      { units: 1, messageType: "text", createdAt: "2026-09-09T03:00:00.000Z" }
    ])
  })
})

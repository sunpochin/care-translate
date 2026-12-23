// 檔案用途：以真正的 D1（miniflare）驗證 /後台 統計查詢：用戶分類、活躍人數、台北日界線、只算 completed、排行與付款統計。
// 所在層：test/db，跑實際 SQLite 行為；時間界線是這組查詢最容易錯的地方（D1 存 UTC 字串、今天卻要用台北時間切）。
// 主要關聯：src/db/adminStats.ts、src/db/schema.sql；用 test/helpers/d1.ts 啟動 in-memory D1，租戶 id 一律是假的。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  getAdminStats,
  getTaipeiDayStartUtc,
  getUtcMonthStart,
  maskTenantId
} from "../../src/db/adminStats"
import { createTestD1, type TestD1 } from "../helpers/d1"

let d1: TestD1

beforeAll(async () => {
  d1 = await createTestD1()
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

// 台北時間 2026-09-27 12:00（= UTC 04:00）。台北的「今天」從 UTC 2026-09-26 16:00:00 開始。
const NOW = new Date("2026-09-27T04:00:00Z")

const USER_A = "U000000000000000000000000000000a1"
const USER_B = "U000000000000000000000000000000b2"
const GROUP_C = "C000000000000000000000000000000c3"

const insertTenant = (id: string, createdAt: string) =>
  d1.db
    .prepare(
      "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start, created_at) VALUES (?, 'free', 300, 0, '2026-09-01', ?)"
    )
    .bind(id, createdAt)
    .run()

let eventSeq = 0
const insertEvent = (
  tenantId: string,
  units: number,
  messageType: "text" | "audio" | "photo",
  createdAt: string,
  status: "completed" | "rejected" = "completed"
) =>
  d1.db
    .prepare(
      "INSERT INTO usage_events (idempotency_key, tenant_id, units, message_type, provider, status, created_at) VALUES (?, ?, ?, ?, 'gemini', ?, ?)"
    )
    .bind(`test:${eventSeq++}`, tenantId, units, messageType, status, createdAt)
    .run()

describe("時間界線", () => {
  it("台北今天的起點換成 UTC 是前一天 16:00，格式與 D1 CURRENT_TIMESTAMP 相同", () => {
    expect(getTaipeiDayStartUtc(NOW)).toBe("2026-09-26 16:00:00")
    // 台北已經跨日、UTC 還沒跨日的時段（台北 00:30 = UTC 前一天 16:30）
    expect(getTaipeiDayStartUtc(new Date("2026-09-26T16:30:00Z"))).toBe("2026-09-26 16:00:00")
    // 台北 23:59 = UTC 15:59，還是同一個台北日
    expect(getTaipeiDayStartUtc(new Date("2026-09-27T15:59:00Z"))).toBe("2026-09-26 16:00:00")
  })

  it("本月起點用 UTC 月初，與月額度重置一致", () => {
    expect(getUtcMonthStart(NOW)).toBe("2026-09-01 00:00:00")
  })
})

describe("getAdminStats（真 D1）", () => {
  beforeAll(async () => {
    await insertTenant(USER_A, "2026-08-20 00:00:00") // 上個月加入
    await insertTenant(USER_B, "2026-09-10 00:00:00")
    await insertTenant(GROUP_C, "2026-09-26 17:00:00")
    await d1.db
      .prepare(
        "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, 270, 300, '2026-09-01')"
      )
      .bind(USER_A)
      .run()

    // USER_A：今天（台北）用滿 30 units，本月還有更早的用量
    await insertEvent(USER_A, 5, "audio", "2026-09-26 16:00:00") // 剛好台北今天 00:00
    await insertEvent(USER_A, 25, "text", "2026-09-27 03:00:00")
    await insertEvent(USER_A, 10, "photo", "2026-09-05 00:00:00")
    // USER_B：昨天（台北 23:59）的用量不算今天活躍
    await insertEvent(USER_B, 1, "text", "2026-09-26 15:59:59")
    // GROUP_C：今天只有一筆被拒絕（餘額不足沒扣到錢），不算用量也不算活躍
    await insertEvent(GROUP_C, 5, "photo", "2026-09-27 01:00:00", "rejected")
    // 上個月的用量不進本月統計
    await insertEvent(USER_B, 50, "audio", "2026-08-31 23:59:59")

    await d1.db
      .prepare(
        "INSERT INTO prepaid_orders (id, tenant_id, product_id, amount, units, status, paid_at) VALUES ('ORD_TEST_1', ?, 'pack_500', 30, 500, 'paid', '2026-09-20 00:00:00')"
      )
      .bind(USER_B)
      .run()
    await d1.db
      .prepare(
        "INSERT INTO prepaid_orders (id, tenant_id, product_id, amount, units, status) VALUES ('ORD_TEST_2', ?, 'pack_100', 10, 100, 'pending')"
      )
      .bind(USER_B)
      .run()
  })

  it("用戶分類、新增、活躍、今天用滿上限都算對", async () => {
    const stats = await getAdminStats(d1.db, 30, NOW)

    expect(stats.totalTenants).toBe(3)
    expect(stats.userTenants).toBe(2)
    expect(stats.groupTenants).toBe(1)
    expect(stats.newTenantsThisMonth).toBe(2)
    // 只有 USER_A 今天有 completed 用量；GROUP_C 的 rejected 不算、USER_B 是台北昨天
    expect(stats.activeToday).toBe(1)
    expect(stats.activeThisMonth).toBe(2)
    expect(stats.hitDailyLimitToday).toBe(1)
  })

  it("本月各類用量只算 completed、不含上個月", async () => {
    const stats = await getAdminStats(d1.db, 30, NOW)
    const byType = Object.fromEntries(stats.monthByType.map((row) => [row.messageType, row]))

    expect(byType.text).toEqual({ messageType: "text", count: 2, units: 26 })
    expect(byType.photo).toEqual({ messageType: "photo", count: 1, units: 10 })
    expect(byType.audio).toEqual({ messageType: "audio", count: 1, units: 5 })
  })

  it("排行依本月 units 由多到少，附上錢包剩餘；沒有錢包的是 null", async () => {
    const stats = await getAdminStats(d1.db, 30, NOW)

    expect(stats.topTenants).toEqual([
      { tenantId: USER_A, count: 3, units: 40, availableUnits: 270 },
      { tenantId: USER_B, count: 1, units: 1, availableUnits: null }
    ])
  })

  it("付款只算本月已付款的單", async () => {
    const stats = await getAdminStats(d1.db, 30, NOW)

    expect(stats.paidOrdersThisMonth).toBe(1)
    expect(stats.revenueThisMonth).toBe(30)
  })

  it("空資料庫也能回傳全 0，不會 throw", async () => {
    const empty = await createTestD1()
    try {
      const stats = await getAdminStats(empty.db, 30, NOW)
      expect(stats).toMatchObject({
        totalTenants: 0,
        userTenants: 0,
        groupTenants: 0,
        activeToday: 0,
        hitDailyLimitToday: 0,
        monthByType: [],
        topTenants: [],
        paidOrdersThisMonth: 0,
        revenueThisMonth: 0
      })
    } finally {
      await empty.dispose()
    }
  })
})

describe("maskTenantId", () => {
  it("只留第一碼與最後四碼", () => {
    expect(maskTenantId(USER_A)).toBe("U…00a1")
    expect(maskTenantId("short")).toBe("short")
  })
})

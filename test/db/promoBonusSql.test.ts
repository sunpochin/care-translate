// 檔案用途：以真正的 D1（miniflare）驗證推廣期補額腳本 src/db/promo-2026-q3-bonus.sql 只加差額、可重複執行、不動已加值 units。
// 所在層：test/db，與 test/db/ledgerD1.test.ts 一樣跑真實 SQL，因為這段 SQL 的風險全在 UPDATE 的算式與 WHERE 條件上。
// 主要關聯：src/db/promo-2026-q3-bonus.sql、src/db/schema.sql 的 wallets／credit_ledger，以及 src/auth/quota.ts 的跨月重置。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
// 與 test/helpers/d1.ts 相同的 ?raw 匯入方式：專案 tsconfig 沒有 Node 型別，不能用 node:fs 讀檔。
import promoSql from "../../src/db/promo-2026-q3-bonus.sql?raw"
import { checkQuota, getCurrentPeriodStart } from "../../src/auth/quota"
import type { Env } from "../../src/config/env"
import { ensureWallet } from "../../src/db/ledger"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"

let d1: TestD1

beforeAll(async () => {
  d1 = await createTestD1()
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

const CURRENT_PERIOD = getCurrentPeriodStart()
const LAST_PERIOD = "2026-01-01"

// 與 test/helpers/d1.ts 的 schemaStatements 同一套切句方式：先濾掉註解行，才能安全地用分號切句。
const promoStatements = (): string[] =>
  promoSql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean)

const runPromoSql = async (): Promise<void> => {
  for (const statement of promoStatements()) {
    await d1.db.prepare(statement).run()
  }
}

interface SeedOptions {
  tier?: string
  monthlyLimit?: number
  usedCount?: number
  // null 代表這個租戶還沒有 wallets 列（從未扣量也沒加值過的舊租戶）。
  availableUnits?: number | null
  freeUnits?: number
  periodStart?: string
}

const seedTenant = async ({
  tier = "free",
  monthlyLimit = 100,
  usedCount = 0,
  availableUnits = 100,
  freeUnits = 100,
  periodStart = CURRENT_PERIOD
}: SeedOptions = {}): Promise<string> => {
  const tenantId = fakeLineUserId()
  await d1.db
    .prepare(
      "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, ?, ?, ?, ?)"
    )
    .bind(tenantId, tier, monthlyLimit, usedCount, periodStart)
    .run()
  if (availableUnits !== null) {
    await d1.db
      .prepare(
        "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, ?, ?, ?)"
      )
      .bind(tenantId, availableUnits, freeUnits, periodStart)
      .run()
  }
  return tenantId
}

const readWallet = (tenantId: string) =>
  d1.db
    .prepare("SELECT available_units, free_units, period_start FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number; free_units: number; period_start: string }>()

const readMonthlyLimit = async (tenantId: string): Promise<number | undefined> =>
  (
    await d1.db
      .prepare("SELECT monthly_limit FROM tenants WHERE id = ?")
      .bind(tenantId)
      .first<{ monthly_limit: number }>()
  )?.monthly_limit

const readAdjustments = (tenantId: string) =>
  d1.db
    .prepare(
      "SELECT kind, units, idempotency_key FROM credit_ledger WHERE tenant_id = ? AND kind = 'adjustment'"
    )
    .bind(tenantId)
    .all<{ kind: string; units: number; idempotency_key: string }>()

describe("推廣期補額腳本（真 D1）", () => {
  it("有 wallet 但沒加值過：只補 200 的差額，free_units 同步變成 300", async () => {
    // 用掉 30 units、沒加值，所以錢包剩 70。補額後應該是 70 + 200 = 270，而不是被重算成 300。
    const tenantId = await seedTenant({ usedCount: 30, availableUnits: 70 })

    await runPromoSql()

    expect(await readMonthlyLimit(tenantId)).toBe(300)
    expect(await readWallet(tenantId)).toMatchObject({
      available_units: 270,
      free_units: 300
    })
    const { results } = await readAdjustments(tenantId)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      kind: "adjustment",
      units: 200,
      idempotency_key: `promo-2026-q3-bonus:${tenantId}`
    })
  })

  it("有 wallet 且有加值餘額：已加值的 units 原封不動，只多出 200", async () => {
    // 免費 100 全部用完，另外加值 500 還沒用：錢包是 500。補額後應該是 700。
    const tenantId = await seedTenant({ usedCount: 100, availableUnits: 500 })

    await runPromoSql()

    const wallet = await readWallet(tenantId)
    expect(wallet?.available_units).toBe(700)
    expect(wallet?.free_units).toBe(300)
  })

  it("從未建 wallet 的租戶：不插入錢包，但 monthly_limit 已是 300，之後 ensureWallet 直接用新額度初始化", async () => {
    const tenantId = await seedTenant({ availableUnits: null })

    await runPromoSql()

    expect(await readMonthlyLimit(tenantId)).toBe(300)
    expect(await readWallet(tenantId)).toBeNull()
    // 沒有 wallet 就不該留下補額帳本，否則帳本說加了錢、錢包卻沒有。
    expect((await readAdjustments(tenantId)).results).toHaveLength(0)

    // 之後第一次扣量時 ensureWallet 會以 MAX(monthly_limit - used_count, 0) 初始化，拿到的就是推廣期額度。
    await ensureWallet(d1.db, tenantId)
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 300, free_units: 300 })
  })

  it("連續跑兩次，結果與跑一次完全相同（帳本也只有一筆）", async () => {
    const tenantId = await seedTenant({ usedCount: 40, availableUnits: 60 })

    await runPromoSql()
    const afterFirst = await readWallet(tenantId)
    await runPromoSql()
    const afterSecond = await readWallet(tenantId)

    expect(afterFirst).toMatchObject({ available_units: 260, free_units: 300 })
    expect(afterSecond?.available_units).toBe(afterFirst?.available_units)
    expect(afterSecond?.free_units).toBe(afterFirst?.free_units)
    expect((await readAdjustments(tenantId)).results).toHaveLength(1)
  })

  // period_start 還停在上個月的錢包不能補：加上去的 200 會在跨月重置時被當成「上月剩餘免費額度」帶進新月份，
  // 違反免費額度不累積的規則。那些租戶下次跨月時本來就會依新的 monthly_limit 拿到 300。
  it("period_start 還停在上個月的錢包不補額，但 monthly_limit 仍會調高", async () => {
    const tenantId = await seedTenant({ availableUnits: 100, periodStart: LAST_PERIOD })

    await runPromoSql()

    expect(await readMonthlyLimit(tenantId)).toBe(300)
    expect(await readWallet(tenantId)).toMatchObject({
      available_units: 100,
      free_units: 100,
      period_start: LAST_PERIOD
    })
    expect((await readAdjustments(tenantId)).results).toHaveLength(0)
  })

  // 補額是「期中」發生的：used_count 已經累積在舊的 100 免費額度上。
  // 如果只把 free_units 設成 300，跨月重置的「上月剩餘免費 = MAX(free_units - used_count, 0)」
  // 會把已經花掉的『加值』units 誤判成『免費』units，讓那部分在下個月被當成已加值餘額永久留下來。
  // 這一則直接跑真正的跨月重置來釘住金額（Codex review P1）。
  it("used_count 已超過舊的 100 免費額度時，加碼的 200 仍必須在跨月時到期，不得變成永久餘額", async () => {
    // 免費 100 用完、再用掉 50 個已加值 units：買了 500，錢包剩 100 + 500 - 150 = 450。
    const tenantId = await seedTenant({ usedCount: 150, availableUnits: 450 })

    await runPromoSql()

    // 本月：450 已加值 + 200 加碼 = 650。
    expect((await readWallet(tenantId))?.available_units).toBe(650)

    // 把 period_start 推回上個月，讓下一次 checkQuota 走真正的跨月重置分支。
    await d1.db
      .prepare("UPDATE tenants SET period_start = ? WHERE id = ?")
      .bind(LAST_PERIOD, tenantId)
      .run()
    await d1.db
      .prepare("UPDATE wallets SET period_start = ? WHERE tenant_id = ?")
      .bind(LAST_PERIOD, tenantId)
      .run()

    const env: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: d1.db
    }
    const afterReset = await checkQuota(tenantId, env)

    // 正確答案：450 已加值（原封不動）+ 300 新月份免費 = 750。
    // 加碼的 200 屬於免費額度，必須跟著月份到期，不能累積成 800。
    expect(afterReset.availableUnits).toBe(750)
    expect((await readWallet(tenantId))?.available_units).toBe(750)
  })

  it("專業版租戶完全不受影響：額度不被拉低，錢包也不被補", async () => {
    const tenantId = await seedTenant({
      tier: "pro",
      monthlyLimit: 1000,
      availableUnits: 1000,
      freeUnits: 1000
    })

    await runPromoSql()

    expect(await readMonthlyLimit(tenantId)).toBe(1000)
    expect(await readWallet(tenantId)).toMatchObject({
      available_units: 1000,
      free_units: 1000
    })
    expect((await readAdjustments(tenantId)).results).toHaveLength(0)
  })

  it("已經補過額的租戶再跑一次不會重複加，新加入的租戶仍會被補上", async () => {
    const alreadyBumped = await seedTenant({ availableUnits: 100 })
    await runPromoSql()
    expect((await readWallet(alreadyBumped))?.available_units).toBe(300)

    // 補額之後才出現的舊資料（例如補額當下還沒跨月、後來才被重置到本月）。
    const latecomer = await seedTenant({ usedCount: 10, availableUnits: 90 })
    await runPromoSql()

    expect((await readWallet(alreadyBumped))?.available_units).toBe(300)
    expect((await readWallet(latecomer))?.available_units).toBe(290)
    expect((await readAdjustments(alreadyBumped)).results).toHaveLength(1)
    expect((await readAdjustments(latecomer)).results).toHaveLength(1)
  })
})

// 檔案用途：以真正的 D1（miniflare）驗證 checkQuota 對訂閱權益的讀取規則：有效期間內用方案額度、
//           到期後自動降級回免費版、降級不回收已發出的 units，以及「只降不升」這條安全邊界。
// 所在層：test/auth；test/auth/quota.test.ts 用假 D1 驗其他規則，test/auth/quotaMonthlyReset.test.ts 管跨月，
//         這裡只管權益那一段真實 SQL。
// 主要關聯：src/auth/quota.ts 的權益自我修正分支、src/db/entitlements.ts 的 grantSubscription。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Miniflare } from "miniflare"
import { checkQuota, getCurrentPeriodStart, FREE_MONTHLY_LIMIT_UNITS } from "../../src/auth/quota"
import type { Env } from "../../src/config/env"
import { grantSubscription, revokeEntitlement, toSqlTimestamp } from "../../src/db/entitlements"
import { createTestD1, fakeLineUserId, schemaStatements, type TestD1 } from "../helpers/d1"

let d1: TestD1
let env: Env

beforeAll(async () => {
  d1 = await createTestD1()
  env = {
    LINE_CHANNEL_SECRET: "sec",
    LINE_CHANNEL_ACCESS_TOKEN: "tok",
    GEMINI_API_KEY: "key",
    DB: d1.db
  }
  await d1.db
    .prepare(
      "INSERT INTO subscription_plans (id, name, amount, period_days, monthly_units, active) VALUES (?, '測試小方案 Paket Kecil', 30, 30, ?, 0)"
    )
    .bind(SMALL_PLAN_ID, SMALL_PLAN_UNITS)
    .run()
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

const PLAN_ID = "plan_premium_monthly"
const PLAN_UNITS = 1000
// 比預設方案便宜的測試方案，用來驗「換方案／撤銷較貴那筆之後，額度上限要往下對齊」。
const SMALL_PLAN_ID = "plan_test_small"
const SMALL_PLAN_UNITS = 500
const CURRENT_PERIOD = getCurrentPeriodStart()
const LAST_PERIOD = "2026-01-01"

const seedTenant = async (periodStart: string = CURRENT_PERIOD): Promise<string> => {
  const tenantId = fakeLineUserId()
  await d1.db
    .prepare(
      "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'free', ?, 0, ?)"
    )
    .bind(tenantId, FREE_MONTHLY_LIMIT_UNITS, periodStart)
    .run()
  await d1.db
    .prepare(
      "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, ?, ?, ?)"
    )
    .bind(tenantId, FREE_MONTHLY_LIMIT_UNITS, FREE_MONTHLY_LIMIT_UNITS, periodStart)
    .run()
  return tenantId
}

const readTenant = (tenantId: string) =>
  d1.db
    .prepare("SELECT tier, monthly_limit FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ tier: string; monthly_limit: number }>()

const readWallet = (tenantId: string) =>
  d1.db
    .prepare("SELECT available_units FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number }>()

// 40 天前開通的 30 天方案：授予是真的，但現在已經過期，用來驗降級路徑。
const grantExpiredPlan = async (tenantId: string, key: string): Promise<void> => {
  await grantSubscription(d1.db, {
    tenantId,
    planId: PLAN_ID,
    source: "purchase",
    idempotencyKey: key,
    now: new Date(Date.now() - 40 * 86_400_000)
  })
}

describe("checkQuota 與訂閱權益（真 D1）", () => {
  it("權益有效期間內：額度上限是方案的月額度，並回報到期日", async () => {
    const tenantId = await seedTenant()
    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_QUOTA_ACTIVE"
    })

    const result = await checkQuota(tenantId, env)

    expect(result).toMatchObject({
      allowed: true,
      tier: "premium",
      limit: PLAN_UNITS,
      availableUnits: PLAN_UNITS
    })
    expect(result.entitlementEndsAt).toBeDefined()
    expect(result.entitlementEndsAt! > toSqlTimestamp()).toBe(true)
  })

  it("權益過期：下一則訊息就自動降回免費版，資料庫裡的 tier 與額度上限一起收回", async () => {
    const tenantId = await seedTenant()
    await grantExpiredPlan(tenantId, "entitlement:order:ORD_QUOTA_EXPIRED")
    expect(await readTenant(tenantId)).toMatchObject({ tier: "premium", monthly_limit: PLAN_UNITS })

    const result = await checkQuota(tenantId, env)

    expect(result).toMatchObject({ tier: "free", limit: FREE_MONTHLY_LIMIT_UNITS })
    expect(result.entitlementEndsAt).toBeUndefined()
    expect(await readTenant(tenantId)).toMatchObject({
      tier: "free",
      monthly_limit: FREE_MONTHLY_LIMIT_UNITS
    })
  })

  it("降級不回收錢包：已經發出去的 units 讓使用者用完，只是下一輪不再發那麼多", async () => {
    const tenantId = await seedTenant()
    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_QUOTA_KEEP_UNITS"
    })
    expect(await readWallet(tenantId)).toMatchObject({ available_units: PLAN_UNITS })

    // 模擬「方案已經到期」：撤銷那筆授予（退款情境），權益立刻失效。
    const grant = await d1.db
      .prepare("SELECT id FROM entitlement_events WHERE tenant_id = ? AND kind = 'grant'")
      .bind(tenantId)
      .first<{ id: number }>()
    await d1.db
      .prepare(
        "INSERT INTO entitlement_events (tenant_id, kind, source, revokes_event_id, idempotency_key) VALUES (?, 'revoke', 'refund', ?, ?)"
      )
      .bind(tenantId, grant!.id, `entitlement-revoke:${tenantId}`)
      .run()

    const result = await checkQuota(tenantId, env)

    expect(result.tier).toBe("free")
    expect(result.availableUnits).toBe(PLAN_UNITS)
    expect(await readWallet(tenantId)).toMatchObject({ available_units: PLAN_UNITS })
  })

  it("跨月重置：權益已過期的租戶只補回免費額度，方案額度不會再發一次", async () => {
    const tenantId = await seedTenant(LAST_PERIOD)
    await grantExpiredPlan(tenantId, "entitlement:order:ORD_QUOTA_EXPIRED_RESET")
    // 上個月結束時錢包裡還有整份方案額度沒用完。
    await d1.db
      .prepare("UPDATE wallets SET available_units = ?, free_units = ? WHERE tenant_id = ?")
      .bind(PLAN_UNITS, PLAN_UNITS, tenantId)
      .run()

    const result = await checkQuota(tenantId, env)

    // 上月的免費／方案額度不累積：1000 全部到期，新月份只補免費額度。
    expect(result).toMatchObject({
      tier: "free",
      limit: FREE_MONTHLY_LIMIT_UNITS,
      availableUnits: FREE_MONTHLY_LIMIT_UNITS
    })
    expect(await readTenant(tenantId)).toMatchObject({
      tier: "free",
      monthly_limit: FREE_MONTHLY_LIMIT_UNITS
    })
  })

  // 舊版付款流程（commit 564e415）曾經直接寫 tier='pro' + monthly_limit=1000，那些租戶在權益帳本裡沒有任何列。
  // 若降級條件寫成 tier !== 'free'，他們會在下一則訊息被無聲降成免費版 300 —— 等於把付過錢的權限收回去。
  it("舊版付款寫進去的 pro 租戶沒有權益列，但不得被當成過期而降級", async () => {
    const tenantId = fakeLineUserId()
    await d1.db
      .prepare(
        "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'pro', 1000, 0, ?)"
      )
      .bind(tenantId, CURRENT_PERIOD)
      .run()
    await d1.db
      .prepare(
        "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, 1000, 1000, ?)"
      )
      .bind(tenantId, CURRENT_PERIOD)
      .run()

    const result = await checkQuota(tenantId, env)

    expect(result).toMatchObject({ tier: "pro", limit: 1000 })
    expect(await readTenant(tenantId)).toMatchObject({ tier: "pro", monthly_limit: 1000 })
  })

  // 撤銷較貴的那筆授予之後，還有一筆較便宜的方案仍然有效：tenants.monthly_limit 是撤銷時不會動的快取，
  // 只看「還有沒有有效權益」就會讓額度上限永遠停在歷史最高的那個方案。
  it("現行方案變便宜時，額度上限要往下對齊，不會停在歷史最高的方案", async () => {
    const tenantId = await seedTenant()
    await grantSubscription(d1.db, {
      tenantId,
      planId: SMALL_PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_SMALL"
    })
    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_BIG"
    })
    expect((await checkQuota(tenantId, env)).limit).toBe(PLAN_UNITS)

    const bigGrant = await d1.db
      .prepare(
        "SELECT id FROM entitlement_events WHERE tenant_id = ? AND plan_id = ? AND kind = 'grant'"
      )
      .bind(tenantId, PLAN_ID)
      .first<{ id: number }>()
    await revokeEntitlement(d1.db, {
      tenantId,
      grantId: bigGrant!.id,
      source: "refund",
      idempotencyKey: "entitlement-revoke:ORD_BIG"
    })

    const result = await checkQuota(tenantId, env)

    // 仍是付費會員（小方案還有效），但上限跟著現行方案降到 500。
    expect(result).toMatchObject({ tier: "premium", limit: SMALL_PLAN_UNITS })
    expect(await readTenant(tenantId)).toMatchObject({
      tier: "premium",
      monthly_limit: SMALL_PLAN_UNITS
    })
    // 已經發出去的 units 不回收，只是下一輪不再發那麼多。
    expect(await readWallet(tenantId)).toMatchObject({ available_units: PLAN_UNITS })
  })

  // schema.sql 由人工執行，Worker 有可能先部署。那時權益查詢會 no such table，
  // 如果錯誤冒到 checkQuota 的外層 catch，就會走「一律放行」的降級路徑：所有人免費翻譯而且扣不到款。
  it("權益資料表還沒建立時退回舊查詢，額度仍然擋得住", async () => {
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: { DB: "legacy-db" }
    })
    try {
      const legacyDb = (await mf.getD1Database("DB")) as unknown as D1Database
      // 只套用不含權益／方案資料表的語句，模擬尚未執行新 schema 的既有資料庫。
      for (const statement of schemaStatements()) {
        if (/entitlement_events|subscription_plans/.test(statement)) continue
        await legacyDb.prepare(statement).run()
      }
      const tenantId = fakeLineUserId()
      await legacyDb
        .prepare(
          "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'free', 300, 300, ?)"
        )
        .bind(tenantId, CURRENT_PERIOD)
        .run()
      await legacyDb
        .prepare(
          "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, 0, 300, ?)"
        )
        .bind(tenantId, CURRENT_PERIOD)
        .run()

      const result = await checkQuota(tenantId, { ...env, DB: legacyDb })

      // 免費額度用完、錢包也是 0：必須照舊擋下，而不是因為查詢失敗就放行。
      expect(result).toMatchObject({
        allowed: false,
        tier: "free",
        limit: 300,
        availableUnits: 0,
        reason: "quota_exhausted"
      })
    } finally {
      await mf.dispose()
    }
  }, 30_000)

  // 這條是安全邊界：權益帳本被手動塞了一列，但沒有走 grantSubscription，錢包也就沒有補額。
  // 如果 checkQuota 自作聰明地把額度上限升成方案值，就會變成「預檢放行、扣款卻扣不到」的 Issue #83 漏洞。
  it("只降不升：手動插入的授予不會讓額度上限自己變大", async () => {
    const tenantId = await seedTenant()
    const nowSql = toSqlTimestamp()
    const endsAt = toSqlTimestamp(new Date(Date.now() + 30 * 86_400_000))
    await d1.db
      .prepare(
        `INSERT INTO entitlement_events (tenant_id, kind, plan_id, source, starts_at, ends_at, idempotency_key)
         VALUES (?, 'grant', ?, 'manual', ?, ?, ?)`
      )
      .bind(tenantId, PLAN_ID, nowSql, endsAt, `entitlement:manual:raw-${tenantId}`)
      .run()

    const result = await checkQuota(tenantId, env)

    expect(result.limit).toBe(FREE_MONTHLY_LIMIT_UNITS)
    expect(result.tier).toBe("free")
    expect(await readTenant(tenantId)).toMatchObject({
      tier: "free",
      monthly_limit: FREE_MONTHLY_LIMIT_UNITS
    })
  })
})

// 檔案用途：以真正的 D1（miniflare）驗證訂閱權益帳本：授予是原子的、重送不會多給、續約從既有到期日延長、
//           撤銷只新增列，以及「期中升級補進錢包的 units 必須跟著月份到期，不能變成永久餘額」這條金額不變量。
// 所在層：test/db，與 test/db/ledgerD1.test.ts、test/db/promoBonusSql.test.ts 同樣跑真實 SQL，
//         因為這段邏輯的風險全在 changes() 串接與 free_units 的算式上，假 D1 驗不到。
// 主要關聯：src/db/entitlements.ts、src/db/schema.sql 的 entitlement_events／subscription_plans，
//         以及 src/auth/quota.ts 的跨月重置；租戶 id 一律是假的。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  buildEntitlementGrantKey,
  grantSubscription,
  resolveEntitlement,
  revokeEntitlement,
  toSqlTimestamp
} from "../../src/db/entitlements"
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

const PLAN_ID = "plan_premium_monthly"
const PLAN_UNITS = 1000
const CURRENT_PERIOD = getCurrentPeriodStart()

interface SeedOptions {
  monthlyLimit?: number
  usedCount?: number
  // null 代表這個租戶還沒有 wallets 列（從未扣量也沒加值過）。
  availableUnits?: number | null
  freeUnits?: number
}

const seedTenant = async ({
  monthlyLimit = 300,
  usedCount = 0,
  availableUnits = 300,
  freeUnits = 300
}: SeedOptions = {}): Promise<string> => {
  const tenantId = fakeLineUserId()
  await d1.db
    .prepare(
      "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'free', ?, ?, ?)"
    )
    .bind(tenantId, monthlyLimit, usedCount, CURRENT_PERIOD)
    .run()
  if (availableUnits !== null) {
    await d1.db
      .prepare(
        "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, ?, ?, ?)"
      )
      .bind(tenantId, availableUnits, freeUnits, CURRENT_PERIOD)
      .run()
  }
  return tenantId
}

const readTenant = (tenantId: string) =>
  d1.db
    .prepare("SELECT tier, monthly_limit, used_count FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ tier: string; monthly_limit: number; used_count: number }>()

const readWallet = (tenantId: string) =>
  d1.db
    .prepare("SELECT available_units, free_units FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number; free_units: number }>()

const readEvents = (tenantId: string) =>
  d1.db
    .prepare(
      "SELECT id, kind, plan_id, source, starts_at, ends_at, revokes_event_id FROM entitlement_events WHERE tenant_id = ? ORDER BY id"
    )
    .bind(tenantId)
    .all<{
      id: number
      kind: string
      plan_id: string | null
      source: string
      starts_at: string | null
      ends_at: string | null
      revokes_event_id: number | null
    }>()

const readAdjustments = (tenantId: string) =>
  d1.db
    .prepare(
      "SELECT units, idempotency_key FROM credit_ledger WHERE tenant_id = ? AND kind = 'adjustment' ORDER BY id"
    )
    .bind(tenantId)
    .all<{ units: number; idempotency_key: string }>()

const addDays = (sqlTimestamp: string, days: number): string =>
  toSqlTimestamp(new Date(Date.parse(`${sqlTimestamp.replace(" ", "T")}Z`) + days * 86_400_000))

describe("訂閱權益帳本（真 D1）", () => {
  it("開通會同時寫下權益、tier、額度上限、帳本與期中補進錢包的 units", async () => {
    const tenantId = await seedTenant()
    const now = new Date()

    const result = await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_TEST_1",
      now
    })

    expect(result.outcome).toBe("granted")
    expect(result.entitlement).toMatchObject({ planId: PLAN_ID, monthlyUnits: PLAN_UNITS })
    expect(result.entitlement?.endsAt).toBe(addDays(toSqlTimestamp(now), 30))

    expect(await readTenant(tenantId)).toMatchObject({ tier: "premium", monthly_limit: PLAN_UNITS })
    // 免費額度基準線 300、方案 1000：期中只補差額 700，錢包 300 → 1000。
    expect(await readWallet(tenantId)).toMatchObject({
      available_units: 1000,
      free_units: 1000
    })
    const { results } = await readAdjustments(tenantId)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      units: 700,
      idempotency_key: buildEntitlementGrantKey("entitlement:order:ORD_TEST_1")
    })
  })

  it("同一把 idempotency key 重送：不再授予、不再補額、帳本也不會多一列", async () => {
    const tenantId = await seedTenant()
    const key = "entitlement:order:ORD_TEST_RETRY"

    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: key
    })
    const second = await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: key
    })

    expect(second.outcome).toBe("duplicate")
    expect(second.entitlement?.planId).toBe(PLAN_ID)
    expect((await readEvents(tenantId)).results).toHaveLength(1)
    expect((await readAdjustments(tenantId)).results).toHaveLength(1)
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 1000, free_units: 1000 })
  })

  it("續約從既有到期日往後延，不是從今天重算，提前續約不會少掉剩下的天數", async () => {
    const tenantId = await seedTenant()

    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_RENEW_1"
    })
    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_RENEW_2"
    })

    const { results } = await readEvents(tenantId)
    expect(results).toHaveLength(2)
    expect(results[1]!.ends_at).toBe(addDays(results[0]!.ends_at as string, 30))
    // 這個月的額度已經在第一次開通時發過了，續約不該再補一次同一份月額度。
    expect((await readAdjustments(tenantId)).results).toHaveLength(1)
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 1000 })

    const active = await resolveEntitlement(d1.db, tenantId)
    expect(active?.endsAt).toBe(results[1]!.ends_at)
  })

  it("期中升級補進來的 units 屬於免費額度，跨月時必須到期，不能變成永久餘額", async () => {
    // 免費 300 用完後又花掉 100 個已加值 units：買了 500，錢包剩 300 + 500 - 400 = 400。
    const tenantId = await seedTenant({ usedCount: 400, availableUnits: 400 })

    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_MIDCYCLE"
    })

    // 期中：400 + (1000 - 300) = 1100。
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 1100, free_units: 1100 })

    // 把 period_start 推回上個月，讓下一次 checkQuota 走真正的跨月重置分支。
    await d1.db
      .prepare("UPDATE tenants SET period_start = '2026-01-01' WHERE id = ?")
      .bind(tenantId)
      .run()
    await d1.db
      .prepare("UPDATE wallets SET period_start = '2026-01-01' WHERE tenant_id = ?")
      .bind(tenantId)
      .run()

    const env: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      DB: d1.db
    }
    const afterReset = await checkQuota(tenantId, env)

    // 正確答案：剩餘已加值 400（500 買的扣掉花掉的 100）+ 新月份方案額度 1000 = 1400。
    // 若 grantSubscription 把 free_units 直接寫成 1000，這裡會多算出已經花掉的那 100，變成 1500。
    expect(afterReset.availableUnits).toBe(1400)
    expect(afterReset.limit).toBe(PLAN_UNITS)
    expect(afterReset.tier).toBe("premium")
  })

  it("從未建 wallet 的租戶：權益與額度照樣生效，錢包由 ensureWallet 以新額度初始化", async () => {
    const tenantId = await seedTenant({ availableUnits: null })

    const result = await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "manual",
      idempotencyKey: "entitlement:manual:early-bird-1"
    })

    expect(result.outcome).toBe("granted")
    expect(await readTenant(tenantId)).toMatchObject({ tier: "premium", monthly_limit: PLAN_UNITS })
    // ensureWallet 在同一個 batch 裡先以 monthly_limit - used_count（此時還是 300）建錢包，再補到方案額度。
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 1000, free_units: 1000 })
  })

  it("撤銷只新增一列，權益立刻失效，已經發出去的 units 不追討", async () => {
    const tenantId = await seedTenant()
    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_REFUND"
    })
    const grantId = (await readEvents(tenantId)).results[0]!.id

    const revoked = await revokeEntitlement(d1.db, {
      tenantId,
      grantId,
      source: "refund",
      idempotencyKey: "entitlement-revoke:ORD_REFUND"
    })

    expect(revoked).toBe(true)
    expect(await resolveEntitlement(d1.db, tenantId)).toBeNull()
    const { results } = await readEvents(tenantId)
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ kind: "grant" })
    expect(results[1]).toMatchObject({ kind: "revoke", revokes_event_id: grantId })
    // 錢包不動：餘額可能早就花掉了，硬扣會把別人加值的錢吃掉；退款差額屬於人工對帳。
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 1000 })
  })

  it("撤銷時租戶對不上就一列都不寫，不會撤到別人的權益", async () => {
    const owner = await seedTenant()
    const other = await seedTenant()
    await grantSubscription(d1.db, {
      tenantId: owner,
      planId: PLAN_ID,
      source: "purchase",
      idempotencyKey: "entitlement:order:ORD_OWNER"
    })
    const grantId = (await readEvents(owner)).results[0]!.id

    const revoked = await revokeEntitlement(d1.db, {
      tenantId: other,
      grantId,
      source: "manual",
      idempotencyKey: "entitlement-revoke:wrong-tenant"
    })

    expect(revoked).toBe(false)
    expect(await resolveEntitlement(d1.db, owner)).not.toBeNull()
    expect((await readEvents(other)).results).toHaveLength(0)
  })

  it("方案 id 不存在時完全不寫入，不猜方案內容", async () => {
    const tenantId = await seedTenant()

    const result = await grantSubscription(d1.db, {
      tenantId,
      planId: "plan_does_not_exist",
      source: "manual",
      idempotencyKey: "entitlement:manual:bad-plan"
    })

    expect(result).toEqual({ outcome: "unknown_plan", entitlement: null })
    expect((await readEvents(tenantId)).results).toHaveLength(0)
    expect(await readTenant(tenantId)).toMatchObject({ tier: "free", monthly_limit: 300 })
  })

  it("租戶不存在時整批回滾，不會留下有權益卻沒有租戶的半套狀態", async () => {
    const ghostTenantId = fakeLineUserId()

    await expect(
      grantSubscription(d1.db, {
        tenantId: ghostTenantId,
        planId: PLAN_ID,
        source: "manual",
        idempotencyKey: "entitlement:manual:ghost"
      })
    ).rejects.toThrow()

    expect((await readEvents(ghostTenantId)).results).toHaveLength(0)
    expect(await readWallet(ghostTenantId)).toBeNull()
  })

  it("resolveEntitlement 只認涵蓋現在的授予：已過期的不算", async () => {
    const tenantId = await seedTenant()
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000)

    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "manual",
      idempotencyKey: "entitlement:manual:expired",
      now: fortyDaysAgo
    })

    expect(await resolveEntitlement(d1.db, tenantId)).toBeNull()
    expect(await resolveEntitlement(d1.db, tenantId, fortyDaysAgo)).not.toBeNull()
  })

  it("ensureWallet 之後再開通也只補差額一次", async () => {
    const tenantId = await seedTenant({ availableUnits: null })
    await ensureWallet(d1.db, tenantId)
    expect(await readWallet(tenantId)).toMatchObject({ available_units: 300, free_units: 300 })

    await grantSubscription(d1.db, {
      tenantId,
      planId: PLAN_ID,
      source: "compensation",
      idempotencyKey: "entitlement:manual:after-ensure"
    })

    expect(await readWallet(tenantId)).toMatchObject({ available_units: 1000, free_units: 1000 })
    expect((await readAdjustments(tenantId)).results).toHaveLength(1)
  })
})

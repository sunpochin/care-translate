// 檔案用途：以真正的 D1（miniflare）驗證跨月重置會把免費額度真的補回 wallets、保留已加值 units、重複執行不會多補，
// 以及「預檢放行的訊息，扣款也一定扣得到」——這是 Issue #83 查出的免費翻譯整月漏洞的回歸測試。
// 所在層：test/auth；test/auth/quota.test.ts 用假 D1 驗其他規則，這裡只管跨月那段真實 SQL。
// 主要關聯：src/auth/quota.ts 的 checkQuota 跨月分支、src/db/ledger.ts 的 ensureWallet 與 recordUsageEvent。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { checkQuota, getCurrentPeriodStart } from "../../src/auth/quota"
import type { Env } from "../../src/config/env"
import { ensureWallet, recordUsageEvent } from "../../src/db/ledger"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"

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
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

const LAST_PERIOD = "2026-01-01"

// 建一個「上個月」的租戶：used_count 是上月用量，available 是上月結束時的錢包餘額（免費剩餘 + 已加值）。
const createLastMonthTenant = async (usedCount: number, availableUnits: number | null) => {
  const tenantId = fakeLineUserId()
  await d1.db
    .prepare(
      "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'free', 100, ?, ?)"
    )
    .bind(tenantId, usedCount, LAST_PERIOD)
    .run()
  if (availableUnits !== null) {
    await d1.db
      .prepare(
        "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES (?, ?, 100, ?)"
      )
      .bind(tenantId, availableUnits, LAST_PERIOD)
      .run()
  }
  return tenantId
}

const readState = async (tenantId: string) => {
  const tenant = await d1.db
    .prepare("SELECT used_count, period_start FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ used_count: number; period_start: string }>()
  const wallet = await d1.db
    .prepare("SELECT available_units, free_units, period_start FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number; free_units: number; period_start: string }>()
  return { tenant, wallet }
}

describe("跨月重置（真 D1）", () => {
  it("用掉 30 句、沒加值：新月份錢包補回整份免費額度 100，而不是維持 70", async () => {
    const tenantId = await createLastMonthTenant(30, 70)

    const result = await checkQuota(tenantId, env, 1)

    expect(result).toMatchObject({ allowed: true, usedCount: 0, limit: 100, availableUnits: 100 })
    const { tenant, wallet } = await readState(tenantId)
    expect(tenant).toEqual({ used_count: 0, period_start: getCurrentPeriodStart() })
    expect(wallet).toEqual({
      available_units: 100,
      free_units: 100,
      period_start: getCurrentPeriodStart()
    })
  })

  it("用掉 130（100 免費 + 30 加值）、剩 20 加值：新月份是 120，已加值的 units 不被吃掉", async () => {
    const tenantId = await createLastMonthTenant(130, 20)

    const result = await checkQuota(tenantId, env, 1)

    expect(result.availableUnits).toBe(120)
    expect((await readState(tenantId)).wallet?.available_units).toBe(120)
  })

  it("完全沒用過：免費額度不累積，新月份仍是 100 加上已加值的部分", async () => {
    const tenantId = await createLastMonthTenant(0, 100 + 50)

    const result = await checkQuota(tenantId, env, 1)

    expect(result.availableUnits).toBe(150)
  })

  it("跨月重置是冪等的：同一租戶兩個預檢同時進來，免費額度只補一次", async () => {
    const tenantId = await createLastMonthTenant(100, 0)

    const [first, second] = await Promise.all([
      checkQuota(tenantId, env, 1),
      checkQuota(tenantId, env, 1)
    ])

    expect(first.allowed).toBe(true)
    expect(second.allowed).toBe(true)
    expect((await readState(tenantId)).wallet?.available_units).toBe(100)
    // 再跑一次也一樣：period_start 已是本月，不會再補
    await checkQuota(tenantId, env, 1)
    expect((await readState(tenantId)).wallet?.available_units).toBe(100)
  })

  it("晚到的跨月重置不會把本月已扣掉的 used_count 再歸零（Codex review on #88）", async () => {
    // 兩個預檢同時讀到上個月：第一個先完成重置，接著一則訊息扣了 3 units，第二個的 batch 才跑。
    // 第二個的 wallets 句已被 period_start <> ? 擋下，tenants 句若不擋會把 used_count 從 3 抹回 0，
    // 下次跨月就會把「上月剩餘免費」多算 3、從已加值 units 裡扣掉。
    const tenantId = await createLastMonthTenant(100, 0)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let batchCalls = 0
    const staleDb = new Proxy(d1.db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            batchCalls += 1
            if (batchCalls === 1) await gate
            return target.batch(statements)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
    }) as D1Database

    const first = checkQuota(tenantId, env, 1)
    const second = checkQuota(tenantId, { ...env, DB: staleDb }, 1)
    expect((await first).availableUnits).toBe(100)

    await recordUsageEvent(d1.db, {
      tenantId,
      idempotencyKey: `${tenantId}:text:evt-between-resets`,
      units: 3,
      messageType: "text",
      provider: "gemini"
    })
    release()
    expect((await second).allowed).toBe(true)

    const { tenant, wallet } = await readState(tenantId)
    expect(tenant?.used_count).toBe(3)
    expect(wallet?.available_units).toBe(97)
  })

  it("跨月後預檢放行的訊息，帳本也一定扣得到：不再有「整個月免費翻譯、帳本沒有 debit」的漏洞", async () => {
    // 上月免費額度用完、沒加值：舊版重置後 tenants 說還有 100 句、wallets 卻是 0，
    // 預檢靠 max(remainingFree, availableUnits) 放行，扣款卻被 available_units >= units 擋下。
    const tenantId = await createLastMonthTenant(100, 0)

    const quota = await checkQuota(tenantId, env, 1)
    expect(quota.allowed).toBe(true)

    const charged = await recordUsageEvent(d1.db, {
      tenantId,
      idempotencyKey: `${tenantId}:text:evt-after-reset`,
      units: 1,
      messageType: "text",
      provider: "gemini"
    })

    expect(charged).toEqual({ accepted: true, duplicate: false })
    const { tenant, wallet } = await readState(tenantId)
    expect(wallet?.available_units).toBe(99)
    expect(tenant?.used_count).toBe(1)
  })

  it("還沒建 wallet 的舊租戶跨月：tenants 歸零，之後 ensureWallet 以新月份的 100 初始化", async () => {
    const tenantId = await createLastMonthTenant(80, null)

    const result = await checkQuota(tenantId, env, 1)
    expect(result.availableUnits).toBe(100)
    expect((await readState(tenantId)).tenant?.used_count).toBe(0)

    await ensureWallet(d1.db, tenantId)
    expect((await readState(tenantId)).wallet).toEqual({
      available_units: 100,
      free_units: 100,
      period_start: getCurrentPeriodStart()
    })
  })
})

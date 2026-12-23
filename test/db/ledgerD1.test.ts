// 檔案用途：以真正的 D1（miniflare）驗證扣量帳本的冪等邊界：changes() 跨語句語義、重送、餘額不足、外鍵前提，
// 以及「錢包被扣就一定有對應 debit、回報也一定是 accepted」這條不變量（Issue #83 的對抗式審查）。
// 所在層：test/db；test/db/ledger.test.ts 只用假 D1 驗語句形狀與錯誤路徑，這裡跑的是實際 SQLite 行為。
// 主要關聯：src/db/ledger.ts、src/db/schema.sql；用 test/helpers/d1.ts 啟動 in-memory D1，租戶 id 一律是假的。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { ensureWallet, recordCreditEvent, recordUsageEvent } from "../../src/db/ledger"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"

let d1: TestD1

beforeAll(async () => {
  d1 = await createTestD1()
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

const PERIOD = "2026-09-01"

// used_count 先設成 monthly_limit，讓 ensureWallet 以 0 起算，再把餘額直接設成測試要的數字。
const createTenantWithWallet = async (availableUnits: number): Promise<string> => {
  const tenantId = fakeLineUserId()
  await d1.db
    .prepare(
      "INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'free', 100, 100, ?)"
    )
    .bind(tenantId, PERIOD)
    .run()
  await ensureWallet(d1.db, tenantId)
  await d1.db
    .prepare("UPDATE wallets SET available_units = ? WHERE tenant_id = ?")
    .bind(availableUnits, tenantId)
    .run()
  return tenantId
}

interface Snapshot {
  wallet: number | null
  usedCount: number | null
  events: { idempotency_key: string; status: string; units: number }[]
  debits: { idempotency_key: string; units: number }[]
}

const snapshot = async (tenantId: string): Promise<Snapshot> => {
  const wallet = await d1.db
    .prepare("SELECT available_units FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number }>()
  const tenant = await d1.db
    .prepare("SELECT used_count FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ used_count: number }>()
  const events = await d1.db
    .prepare(
      "SELECT idempotency_key, status, units FROM usage_events WHERE tenant_id = ? ORDER BY id"
    )
    .bind(tenantId)
    .all<{ idempotency_key: string; status: string; units: number }>()
  const debits = await d1.db
    .prepare(
      "SELECT idempotency_key, units FROM credit_ledger WHERE tenant_id = ? AND kind = 'debit' ORDER BY id"
    )
    .bind(tenantId)
    .all<{ idempotency_key: string; units: number }>()
  return {
    wallet: wallet?.available_units ?? null,
    usedCount: tenant?.used_count ?? null,
    events: events.results,
    debits: debits.results
  }
}

const charge = (tenantId: string, eventId: string, units: number) =>
  recordUsageEvent(d1.db, {
    tenantId,
    idempotencyKey: `${tenantId}:text:${eventId}`,
    units,
    messageType: "text",
    provider: "gemini"
  })

// 這條不變量是 Issue #83 的驗收：任何狀態下都不能出現「餘額被扣但帳本沒有對應 debit」，反過來也一樣。
const expectLedgerInvariant = (before: number, after: Snapshot): void => {
  const completed = after.events.filter((event) => event.status === "completed")
  const debitUnits = after.debits.reduce((sum, row) => sum + row.units, 0)
  expect(after.wallet).toBe(before - debitUnits)
  expect(after.usedCount).toBe(100 + debitUnits)
  expect(after.debits.map((row) => row.idempotency_key).sort()).toEqual(
    completed.map((event) => event.idempotency_key).sort()
  )
  for (const event of after.events.filter((row) => row.status === "rejected")) {
    expect(after.debits.some((row) => row.idempotency_key === event.idempotency_key)).toBe(false)
  }
  expect(after.events.some((event) => event.status === "pending")).toBe(false)
}

describe("changes() 在 D1 batch 裡的語義（Issue #83 查證結論）", () => {
  it("changes() 是上一句 DML 的列數：中間的 SELECT 不會重設，INSERT OR IGNORE 被擋下時為 0", async () => {
    const tenantId = await createTenantWithWallet(10)
    const results = await d1.db.batch<Record<string, number>>([
      d1.db
        .prepare("UPDATE wallets SET updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ?")
        .bind(tenantId),
      d1.db.prepare("SELECT changes() AS c"),
      // 第二次 SELECT 仍看得到同一個值：D1 在句與句之間為了 meta 多跑的 SELECT 也一樣不會重設它。
      d1.db.prepare("SELECT changes() AS c"),
      d1.db.prepare(
        "UPDATE wallets SET updated_at = CURRENT_TIMESTAMP WHERE tenant_id = 'U-nobody'"
      ),
      d1.db.prepare("SELECT changes() AS c"),
      d1.db
        .prepare("INSERT OR IGNORE INTO tenants (id, period_start) VALUES (?, ?)")
        .bind(tenantId, PERIOD),
      d1.db.prepare("SELECT changes() AS c")
    ])

    expect(results[0]?.meta.changes).toBe(1)
    expect(results[1]?.results[0]?.c).toBe(1)
    expect(results[2]?.results[0]?.c).toBe(1)
    expect(results[3]?.meta.changes).toBe(0)
    expect(results[4]?.results[0]?.c).toBe(0)
    // 撞到既有 PRIMARY KEY 的 INSERT OR IGNORE：meta.changes 與 changes() 都是 0，這就是 duplicate 判斷的依據。
    expect(results[5]?.meta.changes).toBe(0)
    expect(results[6]?.results[0]?.c).toBe(0)
  })

  it("同一句 UPDATE 裡不論寫在 WHERE 還是 SET，changes() 指的都是上一句，而不是自己", async () => {
    const tenantId = await createTenantWithWallet(10)
    const results = await d1.db.batch<Record<string, string | number>>([
      // 上一句改到 0 列 → WHERE changes() = 1 不成立 → 這句也改到 0 列
      d1.db.prepare(
        "UPDATE wallets SET updated_at = CURRENT_TIMESTAMP WHERE tenant_id = 'U-nobody'"
      ),
      d1.db
        .prepare("UPDATE tenants SET tier = 'touched' WHERE id = ? AND changes() = 1")
        .bind(tenantId),
      d1.db.prepare("SELECT tier FROM tenants WHERE id = ?").bind(tenantId),
      // 上一句（SELECT 之前那句 UPDATE）改到 0 列 → SET 裡的 CASE 看到 0
      d1.db
        .prepare(
          "UPDATE tenants SET tier = CASE WHEN changes() = 1 THEN 'one' ELSE 'zero' END WHERE id = ?"
        )
        .bind(tenantId),
      d1.db.prepare("SELECT tier FROM tenants WHERE id = ?").bind(tenantId),
      // 上一句改到 1 列 → 這句的 CASE 看到 1
      d1.db
        .prepare(
          "UPDATE tenants SET tier = CASE WHEN changes() = 1 THEN 'one' ELSE 'zero' END WHERE id = ?"
        )
        .bind(tenantId),
      d1.db.prepare("SELECT tier FROM tenants WHERE id = ?").bind(tenantId)
    ])

    expect(results[1]?.meta.changes).toBe(0)
    expect(results[2]?.results[0]?.tier).toBe("free")
    expect(results[4]?.results[0]?.tier).toBe("zero")
    expect(results[6]?.results[0]?.tier).toBe("one")
  })

  it("batch 裡任何一句失敗會整批回滾，前面已經改過的 wallets 也會退回", async () => {
    const tenantId = await createTenantWithWallet(50)
    await expect(
      d1.db.batch([
        d1.db.prepare("UPDATE wallets SET available_units = 1 WHERE tenant_id = ?").bind(tenantId),
        d1.db.prepare(
          "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES ('U-no-tenant', 5, 5, '2026-09-01')"
        )
      ])
    ).rejects.toThrow(/FOREIGN KEY/)
    expect((await snapshot(tenantId)).wallet).toBe(50)
  })
})

describe("外鍵前提：有錢包就一定有租戶列", () => {
  it("wallets 不可能沒有對應的 tenants 列，而且 PRAGMA foreign_keys = OFF 在 D1 上是關不掉的", async () => {
    await d1.db.prepare("PRAGMA foreign_keys = OFF").run()
    const pragma = await d1.db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>()
    expect(pragma?.foreign_keys).toBe(1)
    await expect(
      d1.db
        .prepare(
          "INSERT INTO wallets (tenant_id, available_units, free_units, period_start) VALUES ('U-orphan', 5, 5, '2026-09-01')"
        )
        .run()
    ).rejects.toThrow(/FOREIGN KEY/)
  })

  it("有 wallet 的 tenants 列不能被刪除", async () => {
    const tenantId = await createTenantWithWallet(10)
    await expect(
      d1.db.prepare("DELETE FROM tenants WHERE id = ?").bind(tenantId).run()
    ).rejects.toThrow(/FOREIGN KEY/)
  })
})

describe("recordUsageEvent 扣量與冪等（真 D1）", () => {
  it("第一次扣量：wallet、used_count、事件狀態與 debit 一起動，回報 accepted", async () => {
    const tenantId = await createTenantWithWallet(10)

    await expect(charge(tenantId, "evt-1", 3)).resolves.toEqual({
      accepted: true,
      duplicate: false
    })

    const after = await snapshot(tenantId)
    expect(after.wallet).toBe(7)
    expect(after.usedCount).toBe(103)
    expect(after.events).toEqual([
      { idempotency_key: `${tenantId}:text:evt-1`, status: "completed", units: 3 }
    ])
    expect(after.debits).toEqual([{ idempotency_key: `${tenantId}:text:evt-1`, units: 3 }])
    expectLedgerInvariant(10, after)
  })

  it("餘額剛好等於 units 也扣得到，扣完是 0 而不是被 >= 擋下", async () => {
    const tenantId = await createTenantWithWallet(5)
    await expect(charge(tenantId, "evt-exact", 5)).resolves.toEqual({
      accepted: true,
      duplicate: false
    })
    expectLedgerInvariant(5, await snapshot(tenantId))
    expect((await snapshot(tenantId)).wallet).toBe(0)
  })

  it("餘額不足：回 rejected，wallet／used_count／debit 都不動，事件留下 rejected 紀錄", async () => {
    const tenantId = await createTenantWithWallet(4)
    await expect(charge(tenantId, "evt-broke", 5)).resolves.toEqual({
      accepted: false,
      duplicate: false
    })

    const after = await snapshot(tenantId)
    expect(after.wallet).toBe(4)
    expect(after.usedCount).toBe(100)
    expect(after.events).toEqual([
      { idempotency_key: `${tenantId}:text:evt-broke`, status: "rejected", units: 5 }
    ])
    expect(after.debits).toEqual([])
    expectLedgerInvariant(4, after)
  })

  it("LINE 重送同一把 key：不再扣款、不再加 used_count、不再寫 debit，回報 accepted + duplicate", async () => {
    const tenantId = await createTenantWithWallet(10)
    await charge(tenantId, "evt-resend", 3)
    const first = await snapshot(tenantId)

    await expect(charge(tenantId, "evt-resend", 3)).resolves.toEqual({
      accepted: true,
      duplicate: true
    })
    // 重送時就算帶了不同的 units（例如重算出不同單價）也以第一次記好的為準
    await expect(charge(tenantId, "evt-resend", 9)).resolves.toEqual({
      accepted: true,
      duplicate: true
    })

    const after = await snapshot(tenantId)
    expect(after).toEqual(first)
    expectLedgerInvariant(10, after)
  })

  it("已被拒絕的 key 重送時，即使餘額後來補足了也不會趁機扣款；要扣必須是新的 event id", async () => {
    const tenantId = await createTenantWithWallet(0)
    await expect(charge(tenantId, "evt-rejected-then-topup", 5)).resolves.toEqual({
      accepted: false,
      duplicate: false
    })
    await recordCreditEvent(d1.db, {
      tenantId,
      idempotencyKey: `order:${tenantId}-topup`,
      units: 100,
      kind: "credit"
    })

    await expect(charge(tenantId, "evt-rejected-then-topup", 5)).resolves.toEqual({
      accepted: false,
      duplicate: true
    })
    expect((await snapshot(tenantId)).wallet).toBe(100)

    await expect(charge(tenantId, "evt-new-after-topup", 5)).resolves.toEqual({
      accepted: true,
      duplicate: false
    })
    expect((await snapshot(tenantId)).wallet).toBe(95)
  })

  it("租戶還沒有 wallet：不扣款、不加 used_count，事件記成 rejected", async () => {
    const tenantId = fakeLineUserId()
    await d1.db
      .prepare("INSERT INTO tenants (id, period_start) VALUES (?, ?)")
      .bind(tenantId, PERIOD)
      .run()

    await expect(charge(tenantId, "evt-no-wallet", 1)).resolves.toEqual({
      accepted: false,
      duplicate: false
    })
    const after = await snapshot(tenantId)
    expect(after.wallet).toBeNull()
    expect(after.usedCount).toBe(0)
    expect(after.events[0]?.status).toBe("rejected")
    expect(after.debits).toEqual([])
  })

  it("tenants 列不存在：usage_events 的外鍵讓整批失敗，什麼都不會寫", async () => {
    const tenantId = fakeLineUserId()
    await expect(charge(tenantId, "evt-ghost", 1)).rejects.toThrow(/FOREIGN KEY/)
    const after = await snapshot(tenantId)
    expect(after.events).toEqual([])
    expect(after.debits).toEqual([])
  })

  it("不變量：扣量、重送與餘額不足任意交錯後，wallet 減少量 = debit 總和 = completed 事件 units 總和", async () => {
    const tenantId = await createTenantWithWallet(20)
    const steps: [string, number][] = [
      ["a", 7],
      ["b", 7],
      ["b", 7], // 重送
      ["c", 9], // 剩 6，不夠
      ["d", 3],
      ["d", 3], // 重送
      ["c", 9], // 被拒絕過的 key 重送
      ["e", 1],
      ["f", 5] // 剩 2，不夠
    ]
    const outcomes: string[] = []
    for (const [eventId, units] of steps) {
      const result = await charge(tenantId, eventId, units)
      outcomes.push(`${eventId}:${result.accepted ? "ok" : "no"}${result.duplicate ? "/dup" : ""}`)
    }

    expect(outcomes).toEqual([
      "a:ok",
      "b:ok",
      "b:ok/dup",
      "c:no",
      "d:ok",
      "d:ok/dup",
      "c:no/dup",
      "e:ok",
      "f:no"
    ])
    const after = await snapshot(tenantId)
    expect(after.wallet).toBe(2)
    expect(after.debits.map((row) => row.units)).toEqual([7, 7, 3, 1])
    expectLedgerInvariant(20, after)
  })

  it("同一租戶兩則不同事件同時扣量：只有餘額付得起的那則成功，wallet 不會變負", async () => {
    const tenantId = await createTenantWithWallet(6)
    const results = await Promise.all([
      charge(tenantId, "evt-race-1", 5),
      charge(tenantId, "evt-race-2", 5)
    ])

    expect(results.filter((result) => result.accepted)).toHaveLength(1)
    expect(results.every((result) => !result.duplicate)).toBe(true)
    const after = await snapshot(tenantId)
    expect(after.wallet).toBe(1)
    expectLedgerInvariant(6, after)
  })
})

describe("recordCreditEvent（真 D1）", () => {
  it("加值：帳本多一列 credit、wallet 加上 units；同一把 key 第二次回 false 且不再加", async () => {
    const tenantId = await createTenantWithWallet(10)

    await expect(
      recordCreditEvent(d1.db, {
        tenantId,
        idempotencyKey: `refund:${tenantId}-1`,
        units: 25,
        kind: "refund"
      })
    ).resolves.toBe(true)
    expect((await snapshot(tenantId)).wallet).toBe(35)

    await expect(
      recordCreditEvent(d1.db, {
        tenantId,
        idempotencyKey: `refund:${tenantId}-1`,
        units: 25,
        kind: "refund"
      })
    ).resolves.toBe(false)
    expect((await snapshot(tenantId)).wallet).toBe(35)

    const rows = await d1.db
      .prepare("SELECT kind, units FROM credit_ledger WHERE tenant_id = ? AND kind = 'refund'")
      .bind(tenantId)
      .all<{ kind: string; units: number }>()
    expect(rows.results).toEqual([{ kind: "refund", units: 25 }])
  })

  // Issue #37：上面的 refund 測試已經釘住真 D1 行為，但 adjustment 只測過失敗路徑（tenants 不存在），
  // 沒驗過人工調整成功時帳本與錢包的實際結果，也沒驗過它的冪等鍵行為——這裡補上對稱的正向與重複入帳測試。
  it("人工調整（adjustment）：帳本多一列 adjustment、wallet 加上 units；同一把 key 重試不再加", async () => {
    const tenantId = await createTenantWithWallet(10)

    await expect(
      recordCreditEvent(d1.db, {
        tenantId,
        idempotencyKey: `adjust:${tenantId}-1`,
        units: 8,
        kind: "adjustment"
      })
    ).resolves.toBe(true)
    expect((await snapshot(tenantId)).wallet).toBe(18)

    await expect(
      recordCreditEvent(d1.db, {
        tenantId,
        idempotencyKey: `adjust:${tenantId}-1`,
        units: 8,
        kind: "adjustment"
      })
    ).resolves.toBe(false)
    expect((await snapshot(tenantId)).wallet).toBe(18)

    const rows = await d1.db
      .prepare("SELECT kind, units FROM credit_ledger WHERE tenant_id = ? AND kind = 'adjustment'")
      .bind(tenantId)
      .all<{ kind: string; units: number }>()
    expect(rows.results).toEqual([{ kind: "adjustment", units: 8 }])
  })

  it("tenants 不存在：外鍵讓整批失敗（throw），不會出現帳本有 credit 但錢包沒加的半套狀態", async () => {
    const tenantId = fakeLineUserId()
    await expect(
      recordCreditEvent(d1.db, {
        tenantId,
        idempotencyKey: `adjust:${tenantId}`,
        units: 5,
        kind: "adjustment"
      })
    ).rejects.toThrow(/FOREIGN KEY/)
    const rows = await d1.db
      .prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE tenant_id = ?")
      .bind(tenantId)
      .first<{ n: number }>()
    expect(rows?.n).toBe(0)
  })

  it("加值與扣量的 key 格式不同（order:… vs tenant:type:event），互不擋掉", async () => {
    const tenantId = await createTenantWithWallet(0)
    await expect(
      recordCreditEvent(d1.db, {
        tenantId,
        idempotencyKey: `order:${tenantId}`,
        units: 3,
        kind: "credit",
        productId: "pack_100"
      })
    ).resolves.toBe(true)
    await expect(charge(tenantId, "evt-after-credit", 3)).resolves.toEqual({
      accepted: true,
      duplicate: false
    })
    const after = await snapshot(tenantId)
    expect(after.wallet).toBe(0)
    expect(after.debits).toHaveLength(1)
  })
})

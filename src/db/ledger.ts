// 檔案用途：以 D1 原子寫入預付額度與成功用量事件。
// 所在層：src/db，供額度服務使用；只保存數字、類型與 opaque key，不保存照護內容。

export type CreditLedgerKind = "credit" | "debit" | "refund" | "adjustment"
export type UsageEventStatus = "completed" | "rejected"

export interface UsageEventInput {
  tenantId: string
  idempotencyKey: string
  units: number
  messageType: "text" | "audio" | "photo"
  provider: string
}

export interface UsageEventResult {
  accepted: boolean
  duplicate: boolean
}

export interface CreditEventInput {
  tenantId: string
  idempotencyKey: string
  units: number
  kind: Exclude<CreditLedgerKind, "debit">
  productId?: string
}

// 以 prepared statement 形式提供，讓付款入帳可以把「建錢包」放進同一個 D1 batch（交易）裡，
// 而不是先獨立執行一次再開第二個 batch，中間出錯會留下有訂單卻沒錢包的半套狀態。
export const ensureWalletStatement = (db: D1Database, tenantId: string): D1PreparedStatement =>
  db
    .prepare(
      `INSERT OR IGNORE INTO wallets
       (tenant_id, available_units, free_units, period_start)
       SELECT id, MAX(monthly_limit - used_count, 0), monthly_limit, period_start
       FROM tenants WHERE id = ?`
    )
    .bind(tenantId)

export const ensureWallet = async (db: D1Database, tenantId: string): Promise<void> => {
  // 從既有 tenants 快照初始化一次，讓舊資料不必重算或搬移即可開始使用帳本。
  await ensureWalletStatement(db, tenantId).run()
}

// 目前付款入帳走的是 src/db/orders.ts 的 settlePrepaidOrder（同樣的 changes() 串接）；這支保留給退款與人工調整。
// 回傳值只代表「帳本這次真的多了一列」：wallets 那句靠 changes() = 1 跟著帳本走，錢包沒建立時它會改到 0 列，
// 但那個狀態到不了——ensureWallet 只在 tenants 存在時建錢包，而 credit_ledger.tenant_id 的外鍵會讓「tenants 不存在」
// 直接讓整批失敗（throw），不會回 true 卻沒加到錢（test/db/ledgerD1.test.ts 釘住）。
export const recordCreditEvent = async (
  db: D1Database,
  input: CreditEventInput
): Promise<boolean> => {
  if (!Number.isInteger(input.units) || input.units < 0) {
    throw new Error("credit units must be a non-negative integer")
  }

  await ensureWallet(db, input.tenantId)

  const [result] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO credit_ledger
         (tenant_id, kind, units, product_id, idempotency_key)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(input.tenantId, input.kind, input.units, input.productId ?? null, input.idempotencyKey),
    db
      .prepare(
        `UPDATE wallets SET available_units = available_units + ?, updated_at = CURRENT_TIMESTAMP
         WHERE tenant_id = ? AND changes() = 1`
      )
      .bind(input.units, input.tenantId)
  ])
  if (!result || result.meta.changes === 0) return false
  return true
}

// 先 INSERT 再用狀態條件扣款；同一 key 重試時已完成事件不會再次扣錢。
// ponytail: 讓 SQLite 的條件 UPDATE 當鎖，避免在 Worker 內維護不可靠的記憶體 mutex。
//
// 這批 SQL 的正確性靠 changes() 在句與句之間傳狀態，語義已在 Issue #83 用 miniflare 的真 D1 查證，
// 並由 test/db/ledgerD1.test.ts 釘住，後人不必重推：
// - SQLite 的 changes() 是「上一句已完成的 INSERT／UPDATE／DELETE」改到的列數；同一句裡不論寫在 WHERE 還是 SET，
//   看到的都是上一句的值，自己的列數要等這句跑完才寫回。
// - D1 batch 把整串語句放在同一個交易、同一條連線上依序執行；D1 在句與句之間只會多跑 SELECT 取 meta，
//   SELECT 不會重設 changes()，所以第 N 句的 changes() 一定是第 N-1 句的結果。
// - INSERT OR IGNORE 被 UNIQUE 擋下時 changes() = 0，meta.changes 也是 0，這就是 duplicate 的判斷依據。
// - 任何一句失敗（外鍵、CHECK）整批回滾，不會留下「扣了錢卻沒有事件」的半套狀態。
// 因此語句順序本身就是正確性的一部分：決定 status 的那句必須緊接在扣 wallets 的那句之後，中間不能隔任何 DML。
export const recordUsageEvent = async (
  db: D1Database,
  input: UsageEventInput
): Promise<UsageEventResult> => {
  if (!Number.isInteger(input.units) || input.units < 0) {
    throw new Error("usage units must be a non-negative integer")
  }

  const results = await db.batch([
    // 1. 建 pending 事件。同一把 key 重送時被 UNIQUE 擋下（changes() = 0），後面每一句都會因為找不到 pending 而不動。
    db
      .prepare(
        `INSERT OR IGNORE INTO usage_events
         (idempotency_key, tenant_id, units, message_type, provider, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`
      )
      .bind(input.idempotencyKey, input.tenantId, input.units, input.messageType, input.provider),
    // 2. 條件扣款：餘額夠、而且這把 key 是這一批剛建的 pending 事件，才真的扣。這句的 changes() 就是「錢有沒有扣到」。
    db
      .prepare(
        `UPDATE wallets
         SET available_units = available_units - ?, updated_at = CURRENT_TIMESTAMP
         WHERE tenant_id = ? AND available_units >= ?
           AND EXISTS (
             SELECT 1 FROM usage_events
             WHERE idempotency_key = ? AND status = 'pending'
           )`
      )
      .bind(input.units, input.tenantId, input.units, input.idempotencyKey),
    // 3. 事件狀態只看第 2 句：錢扣到就 completed，否則 rejected。這句刻意排在 tenants 之前——
    //    原本它排在 tenants 之後，changes() 指到的是 tenants.used_count 那句，等於「錢扣了但 tenants 沒改到就記成 rejected、
    //    不寫 debit、回報沒扣」。那條路目前被 wallets.tenant_id → tenants 的外鍵擋住（有錢包就一定有租戶列），
    //    但錢的正確性不該寄託在另一張表的約束上，所以改成直接跟著扣款那句走。
    db
      .prepare(
        `UPDATE usage_events
         SET status = CASE WHEN changes() = 1 THEN 'completed' ELSE 'rejected' END
         WHERE idempotency_key = ? AND status = 'pending'`
      )
      .bind(input.idempotencyKey),
    // 4. tenants.used_count 只是給 /用量 卡片與 KV 快取看的副本，改不到也不影響錢。
    //    changes() = 1 代表第 3 句真的把 pending 改掉（這一批是第一次處理這把 key）；重送時第 3 句改 0 列，
    //    就算事件早已 completed 也不會再加一次。EXISTS 再把 rejected 濾掉。
    db
      .prepare(
        `UPDATE tenants SET used_count = used_count + ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND changes() = 1
           AND EXISTS (
             SELECT 1 FROM usage_events
             WHERE idempotency_key = ? AND status = 'completed'
           )`
      )
      .bind(input.units, input.tenantId, input.idempotencyKey),
    // 5. 只有 completed 才寫 debit。OR IGNORE 是為了重送：事件早已 completed、同一把 key 的 debit 也早就在帳本裡。
    //    debit 與 usage_events 共用同一把 key（tenant:type:eventId），加值用的是 order:<id>，格式不同不會互相擋掉。
    db
      .prepare(
        `INSERT OR IGNORE INTO credit_ledger
         (tenant_id, kind, units, usage_event_id, idempotency_key)
         SELECT tenant_id, 'debit', units, id, idempotency_key
         FROM usage_events
         WHERE idempotency_key = ? AND status = 'completed'`
      )
      .bind(input.idempotencyKey),
    // 6. 讀回最終狀態決定 accepted；重送時讀到的是第一次就記好的結果。
    db
      .prepare("SELECT status FROM usage_events WHERE idempotency_key = ?")
      .bind(input.idempotencyKey)
  ])

  const status = results[5]?.results?.[0] as { status?: UsageEventStatus } | undefined
  return {
    accepted: status?.status === "completed",
    duplicate: results[0]?.meta.changes === 0
  }
}

export interface RecentUsageEvent {
  units: number
  messageType: "text" | "audio" | "photo"
  createdAt: string
}

// 只給用量卡片展示「最近扣量」用；只讀 completed 事件，不影響扣款流程本身。
export const listRecentUsageEvents = async (
  db: D1Database,
  tenantId: string,
  limit = 5
): Promise<RecentUsageEvent[]> => {
  const { results } = await db
    .prepare(
      `SELECT units, message_type, created_at FROM usage_events
       WHERE tenant_id = ? AND status = 'completed'
       ORDER BY created_at DESC LIMIT ?`
    )
    .bind(tenantId, limit)
    .all<{ units: number; message_type: "text" | "audio" | "photo"; created_at: string }>()
  return results.map((row) => ({
    units: row.units,
    messageType: row.message_type,
    createdAt: row.created_at
  }))
}

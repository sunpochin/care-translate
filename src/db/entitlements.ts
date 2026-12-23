// 檔案用途：訂閱權益（premium）的 append-only 帳本層：授予、撤銷與「現在還有效嗎」的唯一查詢定義。
// 所在層：src/db，與 ledger.ts（units 帳本）並列；本層只寫數字、方案 id 與時間，不存任何照護內容或卡號。
// 主要關聯：資料表定義在 src/db/schema.sql 的 subscription_plans / entitlement_events；
//         src/auth/quota.ts 讀 activeEntitlementColumnsSql() 決定額度與到期降級；設計理由見 docs/product/entitlement-model.md。

import { ensureWalletStatement } from "./ledger"

// grant 是「給了一段有效期間」，revoke 是「把某一次 grant 撤掉」。兩者都是新增列，永不修改舊列。
export type EntitlementSource =
  | "purchase" // 線上付款成功入帳
  | "manual" // 人工開通（早鳥、內測家庭）
  | "promo" // 推廣活動整批贈送
  | "compensation" // 客訴或服務中斷補償
  | "refund" // 退款後撤銷（revoke）
  | "chargeback" // 銀行爭議款後撤銷（revoke）

// tenants.tier 在有有效權益時的值。tier 只是粗略的顯示用快取，真正是哪個方案看 entitlement_events.plan_id。
export const PREMIUM_TIER = "premium"

// 帳本裡所有時間都用 CURRENT_TIMESTAMP 的格式（UTC、'YYYY-MM-DD HH:MM:SS'），
// 字典序等於時間序，所以 ends_at > now 這種字串比較是安全的。換成 ISO 的 'T' 分隔就會跟 CURRENT_TIMESTAMP 混用兩種格式。
export const toSqlTimestamp = (date: Date = new Date()): string =>
  date.toISOString().slice(0, 19).replace("T", " ")

// 撤銷的判斷只寫在這裡：有任何一列 revoke 指向這筆 grant，這筆 grant 就不算有效。
const NOT_REVOKED = `NOT EXISTS (
       SELECT 1 FROM entitlement_events r
       WHERE r.kind = 'revoke' AND r.revokes_event_id = g.id
     )`

// 「這筆授予現在有效嗎」的唯一定義，三個地方共用，避免各寫一份而漂移。
// bind 順序固定是 (now, now)：第一個給 starts_at 比較，第二個給 ends_at 比較。
const ACTIVE_GRANT_PREDICATE = `g.kind = 'grant'
       AND g.starts_at <= ? AND g.ends_at > ? AND ${NOT_REVOKED}`

// 現在還有效的授予最晚到什麼時候，NULL 代表沒有有效權益。續約基準點也用同一句。
const activeGrantEndsAtSql = (tenantIdExpression: string): string => `(
     SELECT MAX(g.ends_at) FROM entitlement_events g
     WHERE g.tenant_id = ${tenantIdExpression} AND ${ACTIVE_GRANT_PREDICATE}
   )`

/**
 * 給 src/auth/quota.ts 的兩個 SELECT 欄位：權益到期日 + **現行方案**的月額度。
 *
 * 做成 SQL 片段塞進原本那句租戶查詢，而不是另外查一次，是因為它在每一則訊息的關鍵路徑上。
 *
 * 一定要連方案額度一起帶出來，不能只看「有沒有到期日」：同一個租戶可能先後買過額度不同的方案，
 * 只憑「還有有效權益」就沿用 tenants.monthly_limit 的歷史最大值，換成較便宜的方案（或撤銷較貴的那筆）之後
 * 額度上限會永遠停在高的那個。取到期日最晚的那筆授予當作現行方案。
 *
 * bind 順序是 (now, now, now, now)：兩個子查詢各吃一組 (starts_at, ends_at) 比較。
 */
export const activeEntitlementColumnsSql = (tenantIdExpression: string): string =>
  `${activeGrantEndsAtSql(tenantIdExpression)} AS entitlement_ends_at,
   (
     SELECT p.monthly_units FROM entitlement_events g
     JOIN subscription_plans p ON p.id = g.plan_id
     WHERE g.tenant_id = ${tenantIdExpression} AND ${ACTIVE_GRANT_PREDICATE}
     ORDER BY g.ends_at DESC LIMIT 1
   ) AS entitlement_monthly_units`

export interface ActiveEntitlement {
  grantId: number
  planId: string
  planName: string
  monthlyUnits: number
  startsAt: string
  endsAt: string
}

// 同一租戶可能有多筆未到期的 grant（續約時上一段還沒走完），取到期日最晚的那一筆代表目前權益。
export const resolveEntitlement = async (
  db: D1Database,
  tenantId: string,
  now: Date = new Date()
): Promise<ActiveEntitlement | null> => {
  const nowSql = toSqlTimestamp(now)
  const row = await db
    .prepare(
      `SELECT g.id, g.plan_id, g.starts_at, g.ends_at, p.name AS plan_name, p.monthly_units
       FROM entitlement_events g
       JOIN subscription_plans p ON p.id = g.plan_id
       WHERE g.tenant_id = ? AND g.kind = 'grant'
         AND g.starts_at <= ? AND g.ends_at > ? AND ${NOT_REVOKED}
       ORDER BY g.ends_at DESC LIMIT 1`
    )
    .bind(tenantId, nowSql, nowSql)
    .first<{
      id: number
      plan_id: string
      starts_at: string
      ends_at: string
      plan_name: string
      monthly_units: number
    }>()

  if (!row) return null
  return {
    grantId: row.id,
    planId: row.plan_id,
    planName: row.plan_name,
    monthlyUnits: row.monthly_units,
    startsAt: row.starts_at,
    endsAt: row.ends_at
  }
}

export interface GrantSubscriptionInput {
  tenantId: string
  planId: string
  source: EntitlementSource
  // 同一次付款／同一次人工開通只能授予一次。付款請用 `entitlement:order:<orderId>`，人工開通請帶上日期與理由。
  idempotencyKey: string
  now?: Date
}

// granted：這次真的多了一段權益。duplicate：同一把 key 已經授予過，什麼都沒動。
// unknown_plan：方案 id 不存在，完全沒有寫入（不猜方案內容）。
export type GrantSubscriptionOutcome = "granted" | "duplicate" | "unknown_plan"

export interface GrantSubscriptionResult {
  outcome: GrantSubscriptionOutcome
  entitlement: ActiveEntitlement | null
}

export const buildEntitlementGrantKey = (idempotencyKey: string): string =>
  `entitlement-grant:${idempotencyKey}`

/**
 * 授予一段訂閱權益，並把「期中就該拿到的月額度」同時補進錢包。
 *
 * 為什麼一定要在同一個 D1 batch（交易）裡順手補錢包：`checkQuota` 的預檢看 tenants.monthly_limit，
 * 真正扣款看 wallets.available_units。只調高 monthly_limit 卻不補錢包，就是 Issue #83 那個
 * 「預檢放行、扣款扣不到、使用者整段時間免費翻譯而帳本一筆 debit 都沒有」的漏洞。
 * 因此權益、tier、額度上限、帳本與錢包五件事必須一起成功或一起失敗。
 *
 * 呼叫端必須先確保 tenants 列存在（付款流程的 createPrepaidOrder 已經會建）。
 * 這裡刻意不建租戶：新租戶的免費額度數字屬於 src/auth/quota.ts，複製到 db 層就會多一份要同步的常數。
 * 租戶不存在時 entitlement_events 的外鍵會讓整批失敗，不會留下半套狀態。
 *
 * 也刻意不檢查 subscription_plans.active：active 只代表「還能不能賣」，
 * 人工開通與客訴補償必須能給尚未開賣或已停售的方案。
 */
export const grantSubscription = async (
  db: D1Database,
  input: GrantSubscriptionInput
): Promise<GrantSubscriptionResult> => {
  const now = input.now ?? new Date()
  const nowSql = toSqlTimestamp(now)

  const plan = await db
    .prepare("SELECT id, period_days, monthly_units FROM subscription_plans WHERE id = ?")
    .bind(input.planId)
    .first<{ id: string; period_days: number; monthly_units: number }>()
  if (!plan) return { outcome: "unknown_plan", entitlement: null }

  const planUnits = plan.monthly_units
  const creditKey = buildEntitlementGrantKey(input.idempotencyKey)

  // 語句順序就是正確性的一部分：每一句都靠上一句的 changes() 決定自己要不要動作，
  // 中間不能插入任何其他 DML（同 src/db/ledger.ts 的 recordUsageEvent 註解）。
  const results = await db.batch([
    // 1. 先確保錢包存在，後面的補額才有列可以改；租戶不存在時這句改 0 列，下一句的外鍵會讓整批回滾。
    ensureWalletStatement(db, input.tenantId),
    // 2. 授予本體。續約的 ends_at 從「現有最晚到期日」往後加，不是從今天加，否則提前續約會憑空少掉剩下的天數。
    //    到期日在 SQL 裡算而不是先查再算，是為了讓兩筆同時進來的續約不會讀到同一個基準點各自延一期。
    db
      .prepare(
        `INSERT OR IGNORE INTO entitlement_events
           (tenant_id, kind, plan_id, source, starts_at, ends_at, idempotency_key)
         SELECT ?, 'grant', ?, ?, ?,
                datetime(
                  MAX(?, COALESCE(${activeGrantEndsAtSql("?")}, ?)),
                  '+' || ? || ' days'
                ),
                ?`
      )
      .bind(
        input.tenantId,
        input.planId,
        input.source,
        nowSql, // starts_at
        nowSql, // 續約基準點的下限：沒有有效權益時就是現在
        input.tenantId, // activeGrantEndsAtSql 的租戶
        nowSql, // activeGrantEndsAtSql 的 starts_at 比較
        nowSql, // activeGrantEndsAtSql 的 ends_at 比較
        nowSql, // COALESCE 的退回值
        plan.period_days,
        input.idempotencyKey
      ),
    // 3. tier 與額度上限是權益的快取，只在真的新增授予時更新。
    //    直接寫成方案的月額度而不是 MAX(monthly_limit, planUnits)：現行方案才是額度的權威。
    //    取最大值會讓「換成比較便宜的方案」之後額度上限永遠停在歷史最高的那個，
    //    而且 checkQuota 本來就會把上限往下對齊到現行方案，MAX 寫進去也會在下一則訊息被改掉。
    db
      .prepare(
        `UPDATE tenants
         SET tier = '${PREMIUM_TIER}', monthly_limit = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND changes() = 1`
      )
      .bind(planUnits, input.tenantId),
    // 4. 期中補額的帳本先寫、錢包後加，理由與 src/db/promo-2026-q3-bonus.sql 相同：
    //    帳本的 UNIQUE 是防重複加額的第一道保險，也讓這筆加額在對帳時看得到來源。
    //    只補「本月已經重置過」的錢包：period_start 還停在上個月的錢包補了，加上去的 units 會在跨月重置時
    //    被當成「上月剩餘免費額度」帶進新月份，等於免費額度變成可累積。那些租戶下次跨月本來就會依新的 monthly_limit 拿到。
    //    strftime 的月份與 src/auth/quota.ts 的 getCurrentPeriodStart 同樣以 UTC 計算。
    db
      .prepare(
        `INSERT OR IGNORE INTO credit_ledger (tenant_id, kind, units, idempotency_key)
         SELECT w.tenant_id, 'adjustment', ? - w.free_units, ?
         FROM wallets w
         WHERE w.tenant_id = ? AND w.free_units < ? AND w.period_start = strftime('%Y-%m-01', ?)
           AND changes() = 1`
      )
      .bind(planUnits, creditKey, input.tenantId, planUnits, nowSql),
    // 5. 只加差額，不重算餘額：已加值與已用掉的部分原封不動。
    //    free_units 的算式抄自 promo-2026-q3-bonus.sql 第 3 句，寫成 `free_units = ?planUnits` 會算錯錢——
    //    升級發生在期中，used_count 是對著舊額度累積的，直接賦值會把「已經花掉的加值 units」
    //    重新歸類成免費 units，那段差額會在下個月變成永久餘額。
    //    正確式子是「新 free_units = MAX(舊 free_units, used_count) + 差額」，保證 >= planUnits，
    //    所以第 4、5 句共用的 free_units < planUnits 也同時是冪等標記。
    db
      .prepare(
        `UPDATE wallets
         SET available_units = available_units + (? - free_units),
             free_units =
               MAX(free_units, (SELECT used_count FROM tenants WHERE id = wallets.tenant_id))
               + (? - free_units),
             updated_at = CURRENT_TIMESTAMP
         WHERE tenant_id = ? AND free_units < ? AND changes() = 1`
      )
      .bind(planUnits, planUnits, input.tenantId, planUnits)
  ])

  const granted = results[1]?.meta.changes === 1
  return {
    outcome: granted ? "granted" : "duplicate",
    entitlement: await resolveEntitlement(db, input.tenantId, now)
  }
}

export interface RevokeEntitlementInput {
  tenantId: string
  // 要撤掉的那筆 grant 的 entitlement_events.id；同時比對 tenant_id，避免傳錯 id 撤到別人的權益。
  grantId: number
  source: Extract<EntitlementSource, "refund" | "chargeback" | "manual">
  idempotencyKey: string
}

/**
 * 撤銷一筆權益授予（退款、爭議款或人工更正）。
 *
 * 刻意只寫帳本、不動 tenants，也不從錢包扣回 units：
 * - tier 與 monthly_limit 會由 `checkQuota` 在下一則訊息自動降回免費（見那裡的自我修正註解），
 *   少一條「撤銷時忘了降級」的分岔。
 * - 已經發出去的 units 不追討。餘額可能早就花掉了，硬扣會讓錢包變負數或把別人加值的錢吃掉；
 *   退款金額與服務期間的差額屬於人工對帳，帳本留得住紀錄就夠。
 */
export const revokeEntitlement = async (
  db: D1Database,
  input: RevokeEntitlementInput
): Promise<boolean> => {
  // 用 INSERT ... SELECT 而不是直接 INSERT VALUES：tenant_id 與「這筆真的是 grant」都由來源列決定，
  // 傳錯 grantId 或跨租戶時一列都不會寫入，而不是寫出一筆指向別人授予的撤銷。
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO entitlement_events
         (tenant_id, kind, source, revokes_event_id, idempotency_key)
       SELECT tenant_id, 'revoke', ?, id, ?
       FROM entitlement_events
       WHERE id = ? AND tenant_id = ? AND kind = 'grant'`
    )
    .bind(input.source, input.idempotencyKey, input.grantId, input.tenantId)
    .run()
  return result.meta.changes === 1
}

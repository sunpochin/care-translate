// 檔案用途：替管理者 /後台 指令從 D1 彙整用戶數與用量統計（總用戶、活躍人數、各類訊息用量、本月用量排行）。
// 所在層：src/db，純唯讀查詢，不寫入任何資料表，也不讀取訊息內容（D1 本來就沒有存原文）。
// 主要關聯：被 src/webhook/textCommands.ts 的 /後台 指令呼叫，結果交給 src/line/flexMessage.ts 的
// buildAdminStatsFlexContainer 組卡片；資料表定義見 src/db/schema.sql（tenants、wallets、usage_events、prepaid_orders）。

export interface AdminTypeUsage {
  messageType: "text" | "audio" | "photo"
  count: number
  units: number
}

export interface AdminTenantUsage {
  tenantId: string
  count: number
  units: number
  // 錢包剩餘 units；租戶還沒有錢包列時是 null（理論上扣過量就一定有，保守處理）。
  availableUnits: number | null
}

export interface AdminStats {
  totalTenants: number
  userTenants: number
  groupTenants: number
  newTenantsThisMonth: number
  activeToday: number
  activeThisMonth: number
  // 今天用到每日軟限流上限的租戶數：回答「免費用戶是不是一天就用光」的最直接指標。
  hitDailyLimitToday: number
  monthByType: AdminTypeUsage[]
  topTenants: AdminTenantUsage[]
  paidOrdersThisMonth: number
  revenueThisMonth: number
}

// D1 的 CURRENT_TIMESTAMP 存的是 UTC 的 "YYYY-MM-DD HH:MM:SS" 字串，直接用字串比大小就是時間比大小，
// 所以界線也要轉成同一種格式，不能用 ISO 的 "T"／"Z" 格式（"2026-09-27T..." 會跟 "2026-09-27 ..." 比錯）。
const toSqliteUtc = (date: Date): string => date.toISOString().slice(0, 19).replace("T", " ")

// 「今天」用台北時間切，跟每日軟限流（src/auth/quota.ts 的 getTaipeiDateKey）一致，
// 否則 /後台 的「今天用滿上限」會跟使用者實際被擋的那一天差 8 小時。
export const getTaipeiDayStartUtc = (now: Date): string => {
  const taipeiMs = now.getTime() + 8 * 60 * 60 * 1000
  const taipeiMidnightMs = taipeiMs - (taipeiMs % 86_400_000)
  return toSqliteUtc(new Date(taipeiMidnightMs - 8 * 60 * 60 * 1000))
}

// 「本月」用 UTC 月初，跟月額度重置（getCurrentPeriodStart）一致，排行上的用量才對得上使用者的月額度。
export const getUtcMonthStart = (now: Date): string =>
  toSqliteUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)))

// LINE 的 userId 以 U 開頭；群組 C、多人聊天室 R 都算「群組型」租戶（上面 SQL 的分類與這裡一致）。
const isGroupTenant = (tenantId: string): boolean => /^[CR]/.test(tenantId)

export const getAdminStats = async (
  db: D1Database,
  dailyLimitUnits: number,
  now: Date = new Date(),
  topLimit = 10
): Promise<AdminStats> => {
  const dayStart = getTaipeiDayStartUtc(now)
  const monthStart = getUtcMonthStart(now)

  // 只算 status = 'completed'：rejected 代表餘額不足沒扣到錢，不是真的用掉的量。
  // 白名單／無限額度租戶在 metering 層就短路、不寫 usage_events，所以這裡看到的都是受額度管控的用戶。
  const [tenantRows, newTenants, activeTodayRow, activeMonthRow, dailyHitRow, byType, top, orders] =
    await db.batch([
      // 用 SQL 直接分類計數，不把整張 tenants 撈回 Worker：用戶變多時也只回一列。
      db.prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN substr(id, 1, 1) IN ('C', 'R') THEN 1 ELSE 0 END), 0) AS grp
         FROM tenants`
      ),
      db.prepare("SELECT COUNT(*) AS n FROM tenants WHERE created_at >= ?").bind(monthStart),
      db
        .prepare(
          "SELECT COUNT(DISTINCT tenant_id) AS n FROM usage_events WHERE status = 'completed' AND created_at >= ?"
        )
        .bind(dayStart),
      db
        .prepare(
          "SELECT COUNT(DISTINCT tenant_id) AS n FROM usage_events WHERE status = 'completed' AND created_at >= ?"
        )
        .bind(monthStart),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM (
             SELECT tenant_id FROM usage_events
             WHERE status = 'completed' AND created_at >= ?
             GROUP BY tenant_id HAVING SUM(units) >= ?
           )`
        )
        .bind(dayStart, dailyLimitUnits),
      db
        .prepare(
          `SELECT message_type, COUNT(*) AS count, SUM(units) AS units FROM usage_events
           WHERE status = 'completed' AND created_at >= ?
           GROUP BY message_type ORDER BY units DESC`
        )
        .bind(monthStart),
      db
        .prepare(
          `SELECT u.tenant_id, COUNT(*) AS count, SUM(u.units) AS units, w.available_units
           FROM usage_events u LEFT JOIN wallets w ON w.tenant_id = u.tenant_id
           WHERE u.status = 'completed' AND u.created_at >= ?
           GROUP BY u.tenant_id ORDER BY units DESC, count DESC LIMIT ?`
        )
        .bind(monthStart, topLimit),
      db
        .prepare(
          "SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS revenue FROM prepaid_orders WHERE status = 'paid' AND paid_at >= ?"
        )
        .bind(monthStart)
    ])

  // batch 的回傳型別是陣列、索引可能是 undefined（noUncheckedIndexedAccess），查不到就當 0／空陣列。
  const first = (result: D1Result | undefined, key: string): number =>
    Number((result?.results?.[0] as Record<string, unknown> | undefined)?.[key] ?? 0)

  const totalTenants = first(tenantRows, "total")
  const groupTenants = first(tenantRows, "grp")

  return {
    totalTenants,
    userTenants: totalTenants - groupTenants,
    groupTenants,
    newTenantsThisMonth: first(newTenants, "n"),
    activeToday: first(activeTodayRow, "n"),
    activeThisMonth: first(activeMonthRow, "n"),
    hitDailyLimitToday: first(dailyHitRow, "n"),
    monthByType: (
      (byType?.results ?? []) as {
        message_type: AdminTypeUsage["messageType"]
        count: number
        units: number
      }[]
    ).map((row) => ({
      messageType: row.message_type,
      count: Number(row.count),
      units: Number(row.units)
    })),
    topTenants: (
      (top?.results ?? []) as {
        tenant_id: string
        count: number
        units: number
        available_units: number | null
      }[]
    ).map((row) => ({
      tenantId: row.tenant_id,
      count: Number(row.count),
      units: Number(row.units),
      availableUnits: row.available_units === null ? null : Number(row.available_units)
    })),
    paidOrdersThisMonth: first(orders, "n"),
    revenueThisMonth: first(orders, "revenue")
  }
}

// 卡片上只顯示遮罩後的 ID：足以分辨「是不是同一個人」、必要時對回 D1，但截圖外流也拼不回完整 LINE ID。
export const maskTenantId = (tenantId: string): string =>
  tenantId.length <= 6 ? tenantId : `${tenantId.slice(0, 1)}…${tenantId.slice(-4)}`

export const tenantKindLabel = (tenantId: string): string =>
  isGroupTenant(tenantId) ? "群組 / Grup" : "個人 / Pribadi"

// 檔案用途：集中處理租戶翻譯額度、家庭群組授權與使用量寫入。
// 所在層：src/auth，作為 webhook 與付款流程共用的授權／額度資料層。
// 主要關聯：讀取 Env 的白名單、BOT_KV 與 DB，並透過 src/line/groupMemberClient.ts 確認管理者是否在群組裡；units 的成本換算屬於 src/billing/metering.ts，這裡只收下已算好的數字；
//         訂閱權益（premium）的授予與撤銷屬於 src/db/entitlements.ts，這裡只讀「現在還有效嗎」並在過期時降級。

import { checkGroupMembership } from "../line/groupMemberClient"
import type { Env } from "../config/env"
import { isPaymentsEnabled } from "../config/env"
// tenantId 就是 LINE userId／groupId，寫進 log 前一律經 maskLineId 遮罩（見 src/privacy/logGuard.ts）。
import { maskLineId, safeLog } from "../privacy/logGuard"
import { ensureWallet, recordUsageEvent, type UsageEventResult } from "../db/ledger"
import { activeEntitlementColumnsSql, PREMIUM_TIER, toSqlTimestamp } from "../db/entitlements"
import { pushMessage } from "../line/pushClient"
import { sendThrottledAlert } from "../ops/alert"

// 推廣期限時加碼的每月免費額度（Issue #89）。這不是新的常態值：推廣結束後會調回 100，
// 屆時 NT$10 小包（100 units）剛好等於「再買一個月的量」，所以所有對外文案都必須寫明「推廣期」，
// 之後降額才不會像是把已經給出去的承諾收回來。改這個數字要連 src/db/schema.sql 的 DEFAULT 一起改，
// 而且既有租戶不會當月生效——實際扣款走 wallets.available_units，需要另外跑 src/db/promo-2026-q3-bonus.sql 補額。
export const FREE_MONTHLY_LIMIT_UNITS = 300

// 提供中印雙語額度超出提示，確保雇主與看護皆能明白無法翻譯的原因。
// 推廣期版本是預設值（與旗標一樣 fail-closed）；付費入口開啟後用下面的 _PAID 版本。
export const QUOTA_EXCEEDED_MESSAGE =
  `Maaf, kuota terjemahan gratis bulan ini telah habis (${FREE_MONTHLY_LIMIT_UNITS} unit masa promosi).\n` +
  "Kuota akan direset otomatis awal bulan depan.\n\n" +
  `抱歉，本月免費翻譯額度已用完（推廣期每月 ${FREE_MONTHLY_LIMIT_UNITS} units）。\n` +
  "下個月初會自動重置，屆時可以繼續使用。"

// 付費入口開啟後才會用到的版本。額度完全用罄的人是最需要「下一步可以做什麼」的那群，
// 推廣期文案只說「下個月會重置」，對買得到用量包的人等於把路堵死（Codex review P2）。
export const QUOTA_EXCEEDED_MESSAGE_PAID =
  `Maaf, kuota terjemahan gratis bulan ini telah habis (${FREE_MONTHLY_LIMIT_UNITS} unit).\n` +
  "Ketik /加值 untuk membeli paket kuota dan lanjut menerjemahkan.\n\n" +
  `抱歉，本月免費翻譯額度已用完（${FREE_MONTHLY_LIMIT_UNITS} units）。\n` +
  "輸入 /加值 購買用量包即可繼續使用。"

// 餘額還有 units、但不足以支付這一則訊息時的中印雙語提示 (文案見 docs/product/payg-pricing-mvp.md)。
// 推廣期版本是預設值：PAYMENTS_ENABLED 是 fail-closed，文案也跟著 fail-closed，
// 免得旗標沒設定時還在叫使用者去一個已經關掉的 /加值。
export const INSUFFICIENT_UNITS_MESSAGE =
  "Maaf, sisa kuota tidak cukup untuk pesan ini.\n" +
  "Kuota gratis masa promosi akan direset awal bulan depan.\n\n" +
  "抱歉，剩餘額度不足以處理這則訊息。\n" +
  "推廣期的免費額度下個月初會自動重置。"

// 付費入口開啟後才會用到的版本：這時候「請先加值」才是可以走得通的建議。
export const INSUFFICIENT_UNITS_MESSAGE_PAID =
  "Maaf, sisa kuota tidak cukup untuk pesan ini.\n" +
  "Kuota hampir habis, silakan isi ulang.\n\n" +
  "抱歉，剩餘額度不足以處理這則訊息。\n" +
  "額度快用完了，請先加值。"

// 額度不足的兩種情況都要中印雙語回覆：完全用完沿用既有文案，還有餘額但買不起這則訊息則說明是不足；
// daily_limit_reached 是每日軟限流（Issue #90），與月額度用罄互斥判斷（daily 只在月額度還夠時才會出現）。
export type QuotaRejectionReason = "quota_exhausted" | "insufficient_units" | "daily_limit_reached"

// 每日軟限流上限（Issue #90）：推廣期怕的是新使用者前幾天燒光整月額度，這層負責節奏與防爆衝，
// 月上限繼續負責成本天花板，兩者不重疊。白名單／雇主群組不受影響（見 checkQuota 的 UNLIMITED_QUOTA_LIMIT 判斷）。
export const DAILY_LIMIT_UNITS = 30

// 語氣刻意跟月額度用罄的推廣期文案一致（「明天/下個月會恢復」），不是「請加值」——推廣期付費入口是關的，
// 而且這是節奏限流不是餘額問題，就算日後付費入口重開也不該叫使用者去買更多用量包來解決「今天用太快」。
// 用詞不能說「不影響本月額度」：今天已經扣過的 units 仍照常計入本月已用量，這裡限制的只是「今天還能不能繼續用」，
// 不是額外多扣一次（Codex review：原文案曾誤導使用者以為今天的用量沒有算進本月額度）。
export const DAILY_LIMIT_REACHED_MESSAGE =
  `Maaf, kuota gratis harian Anda (${DAILY_LIMIT_UNITS} unit) untuk hari ini sudah habis.\n` +
  "Besok kuota harian akan tersedia lagi seperti biasa; ini hanya membatasi kecepatan " +
  "penggunaan hari ini, bukan potongan tambahan dari kuota bulanan Anda.\n\n" +
  `抱歉，今天的免費額度（${DAILY_LIMIT_UNITS} units）已經用完。\n` +
  "明天會照常恢復；這只是限制今天的使用速度，不會另外多扣您本月的額度。"

// 低於這個 units 就提醒一次加值；訂得比一則語音（約 10 units）略高，讓使用者還來得及在額度歸零前加值。
export const LOW_BALANCE_THRESHOLD_UNITS = 20
const LOW_BALANCE_WARNED_TTL_SECONDS = 24 * 60 * 60

// 只在真的扣到錢、且餘額低於門檻時推播一次；不打擾每一則訊息，所以不能放進即時回覆。
// 推廣期版本是預設值：付費入口關著的時候，把人導去 /加值 等於導去一個會回「目前不開放購買」的指令。
export const LOW_BALANCE_REMINDER_MESSAGE =
  "Saldo kuota gratis Anda hampir habis.\nKuota akan direset otomatis awal bulan depan.\n\n" +
  "您的推廣期免費額度即將用完。\n下個月初會自動重置，屆時可以繼續使用。"

// 付費入口開啟後才會用到的版本，維持原本導向 /加值 的說法。
export const LOW_BALANCE_REMINDER_MESSAGE_PAID =
  "Saldo kuota Anda hampir habis, sebaiknya isi ulang sekarang.\nKetik /加值 untuk melihat paket kuota.\n\n" +
  "您的翻譯額度即將用完，建議儘早加值。\n輸入 /加值 查看可購買的用量包。"

export interface QuotaCheckResult {
  allowed: boolean
  usedCount: number
  limit: number
  tier: string
  availableUnits: number
  reason?: QuotaRejectionReason
  // 訂閱權益的到期時間（UTC 'YYYY-MM-DD HH:MM:SS'）；沒有有效權益時不存在。
  // 只給 /用量 卡片顯示用，額度判斷仍然只看 limit 與 availableUnits。
  entitlementEndsAt?: string
  // 今天（台北時間）已用掉的 units；只有 BOT_KV 存在且非白名單／雇主群組時才會有值，
  // 只給 /用量 卡片顯示與 checkQuota 內部判斷用，不是扣款真相（帳本仍以 D1 為準）。
  dailyUsedUnits?: number
}

// 白名單／雇主群組的 sentinel 值，checkQuota 用它跳過日上限判斷。
const UNLIMITED_QUOTA_LIMIT = 999999

// env 是選填的：不傳就沿用 fail-closed 的推廣期文案，與 isPaymentsEnabled 對未設定變數的判斷一致。
// 兩種拒絕原因都要分推廣期／付費兩版：額度用罄（quota_exhausted）也必須跟著旗標走，
// 否則付費入口開著時，餘額剛好歸零的人會拿到「等下個月」而不是「可以去加值」。
export const quotaRejectionMessage = (result: QuotaCheckResult, env?: Env): string => {
  if (result.reason === "daily_limit_reached") return DAILY_LIMIT_REACHED_MESSAGE
  const paymentsOpen = Boolean(env && isPaymentsEnabled(env))
  if (result.reason === "insufficient_units") {
    return paymentsOpen ? INSUFFICIENT_UNITS_MESSAGE_PAID : INSUFFICIENT_UNITS_MESSAGE
  }
  return paymentsOpen ? QUOTA_EXCEEDED_MESSAGE_PAID : QUOTA_EXCEEDED_MESSAGE
}

interface TenantQuotaCache {
  usedCount: number
  limit: number
  periodStart: string
  tier: string
  availableUnits?: number
}

// 快取刻意不存權益到期日：KV 這條路徑只用來「提早擋下」已經沒額度的請求，不會提早放行，
// 也不會被拿來顯示方案狀態（/用量 卡片一定會走到下面的 D1 查詢），所以權益過期最多影響到擋人的時機，不影響錢。

const OWNER_GROUP_KEY_PREFIX = "owner-group:"
const OWNER_GROUP_TTL_SECONDS = 7 * 24 * 60 * 60

// ALERT_LINE_USER_ID 本來就是系統認定的管理者 LINE ID，沿用它可避免新增一組容易設定錯的身份密鑰。
export const isOwnerLineUser = (userId: string | undefined, env: Env): boolean => {
  const ownerId = env.ALERT_LINE_USER_ID?.trim()
  return Boolean(ownerId && userId && userId === ownerId)
}

export const rememberOwnerGroup = async (
  groupId: string | undefined,
  userId: string | undefined,
  env: Env
): Promise<void> => {
  if (!groupId || !isOwnerLineUser(userId, env) || !env.BOT_KV) return

  try {
    // 只記錄群組鍵，不保存訊息或成員名單；沿用現有 KV 可避免為這個例外新增 migration。
    // ponytail: 只保留 7 天並由雇主訊息續期，避免離開群組後永久取得無限額度。
    await env.BOT_KV.put(`${OWNER_GROUP_KEY_PREFIX}${groupId}`, "1", {
      expirationTtl: OWNER_GROUP_TTL_SECONDS
    })
  } catch {
    safeLog({ type: "owner_group_record_failed" })
  }
}

export const isRememberedOwnerGroup = async (groupId: string, env: Env): Promise<boolean> => {
  if (!env.BOT_KV) return false

  try {
    return (await env.BOT_KV.get(`${OWNER_GROUP_KEY_PREFIX}${groupId}`)) === "1"
  } catch {
    safeLog({ type: "owner_group_lookup_failed" })
    return false
  }
}

// 「確定不是管理者群組」的負面快取。沒有它的話，每個一般群組的每則訊息都要打一次 LINE API
// （而且 checkQuota 與 meterUsage 各問一次）。只快取 1 天：管理者新加入群組後，就算一句話都沒講，
// 最慢隔天也會自動變成無限額度；講過話則由 rememberOwnerGroup 立刻生效，正面紀錄優先於這筆負面紀錄。
const NOT_OWNER_GROUP_KEY_PREFIX = "not-owner-group:"
const NOT_OWNER_GROUP_TTL_SECONDS = 24 * 60 * 60

// LINE 的群組 ID 以 C 開頭、多人聊天室以 R 開頭；只有這兩種才需要問 LINE 成員資格，一對一的 userId 不用。
const isGroupChatId = (tenantId: string): boolean => /^[CR]/.test(tenantId)

// 「有管理者本人在的群組」享有無限額度。原本只認「管理者 7 天內在群組講過話」，
// 管理者連續一週沒講話，看護在照護對話中途就會被每日額度擋下；改成直接問 LINE 管理者是不是成員。
// 順序：KV 正面紀錄 → KV 負面紀錄 → LINE API。LINE API 回應不明確（429、5xx、網路錯誤）時刻意當作「不是」
// 且不寫任何快取：寧可極少數情況暫時變一般額度，也不因查詢失敗就放行無限額度；下一則訊息會再問一次。
export const isOwnerGroup = async (tenantId: string, env: Env): Promise<boolean> => {
  if (await isRememberedOwnerGroup(tenantId, env)) return true

  const ownerId = env.ALERT_LINE_USER_ID?.trim()
  if (!isGroupChatId(tenantId) || !ownerId || !env.BOT_KV || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return false
  }

  try {
    if ((await env.BOT_KV.get(`${NOT_OWNER_GROUP_KEY_PREFIX}${tenantId}`)) === "1") return false
  } catch {
    // 負面快取讀不到就當作沒快取，繼續問 LINE；這裡失敗不影響正確性，只影響多打一次 API。
  }

  const { membership, status } = await checkGroupMembership(
    tenantId,
    ownerId,
    env.LINE_CHANNEL_ACCESS_TOKEN
  )

  if (membership === "member") {
    // 寫進跟「講過話」同一把正面鍵、同樣 7 天：之後的訊息不必再打 API；
    // 管理者退出群組後，最慢 7 天鍵過期、再問一次 LINE 就會變回一般額度。
    await rememberOwnerGroup(tenantId, ownerId, env)
    return true
  }

  if (membership === "not_member") {
    try {
      await env.BOT_KV.put(`${NOT_OWNER_GROUP_KEY_PREFIX}${tenantId}`, "1", {
        expirationTtl: NOT_OWNER_GROUP_TTL_SECONDS
      })
    } catch {
      safeLog({ type: "not_owner_group_record_failed" })
    }
    return false
  }

  // 不記群組 ID，只記狀態碼：夠判斷是 LINE 限流、故障還是 token 問題。
  safeLog({ type: "owner_group_membership_check_failed", status })
  return false
}

// 取得當前月份的第一天格式 (YYYY-MM-01)，用於按月重置額度
export const getCurrentPeriodStart = (date: Date = new Date()): string => {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, "0")
  return `${year}-${month}-01`
}

// 檢查特定租戶 ID (群組或使用者) 是否在無限使用白名單中
export const isUnlimitedTenant = (tenantId: string, env: Env): boolean => {
  const unlimitedList = [
    ...(env.UNLIMITED_TENANT_IDS?.split(",") ?? []),
    ...(env.ALLOWED_GROUP_IDS?.split(",") ?? []),
    ...(env.ALLOWED_USER_IDS?.split(",") ?? []),
    ...(env.ALERT_LINE_USER_ID ? [env.ALERT_LINE_USER_ID] : [])
  ]
    .map((s) => s.trim())
    .filter(Boolean)

  return unlimitedList.includes(tenantId)
}

// 白名單與管理者本人在的群組都維持無限使用；額度檢查與扣量共用這個判斷，避免兩邊條件不一致。
export const hasUnlimitedAccess = async (tenantId: string, env: Env): Promise<boolean> =>
  isUnlimitedTenant(tenantId, env) || (await isOwnerGroup(tenantId, env))

interface TenantQuotaRow {
  tier: string
  monthly_limit: number
  used_count: number
  period_start: string
  available_units: number
  free_units: number
  // 權益資料表還沒套用時一律是 null，等同「沒有有效權益」。
  entitlement_ends_at: string | null
  entitlement_monthly_units: number | null
}

const TENANT_QUOTA_COLUMNS = `t.tier, t.monthly_limit, t.used_count, t.period_start,
                COALESCE(w.available_units, 0) AS available_units,
                COALESCE(w.free_units, 0) AS free_units`

// 權益欄位跟著同一句查，不另開一次 D1 往返：這句在每一則訊息的關鍵路徑上。
// bind 順序：activeEntitlementColumnsSql 會吃掉四個 now，租戶 id 排在最後。
const loadTenantQuotaRow = async (
  db: D1Database,
  tenantId: string
): Promise<TenantQuotaRow | null> => {
  const nowSql = toSqlTimestamp()
  try {
    return await db
      .prepare(
        `SELECT ${TENANT_QUOTA_COLUMNS},
                ${activeEntitlementColumnsSql("t.id")}
         FROM tenants t LEFT JOIN wallets w ON w.tenant_id = t.id
         WHERE t.id = ?`
      )
      .bind(nowSql, nowSql, nowSql, nowSql, tenantId)
      .first<TenantQuotaRow>()
  } catch {
    // schema.sql 是由人工執行的（部署流程不會自動套用），所以 Worker 有可能在權益資料表存在之前就先上線。
    // 那時整句會因為 no such table 失敗；這個錯誤絕對不能冒到外層的 catch——外層會走「一律放行」的降級路徑，
    // 等於在資料表補上之前所有人都免費翻譯而且扣不到款（Issue #83 的同一種損失）。
    // 因此退回不含權益欄位的原始查詢，行為與這次改版前完全相同；權益一律視為不存在。
    // 這個退路只救「權益表還沒建」；連 wallets 都沒有時它一樣會失敗、落到外層 catch——那裡現在會發節流告警，
    // 不再像 2026-12 正式 D1 缺表那次一樣完全沒有人知道。
    safeLog({ type: "quota_entitlement_tables_unavailable" })
    const legacy = await db
      .prepare(
        `SELECT ${TENANT_QUOTA_COLUMNS}
         FROM tenants t LEFT JOIN wallets w ON w.tenant_id = t.id
         WHERE t.id = ?`
      )
      .bind(tenantId)
      .first<Omit<TenantQuotaRow, "entitlement_ends_at" | "entitlement_monthly_units">>()
    return legacy ? { ...legacy, entitlement_ends_at: null, entitlement_monthly_units: null } : null
  }
}

// requiredUnits 是這則訊息的預估成本；預設 1 讓既有呼叫端行為不變。
const evaluateMonthlyQuota = async (
  tenantId: string,
  env: Env,
  requiredUnits = 1
): Promise<QuotaCheckResult> => {
  // 若為白名單群組（例如雇主與看護的主要家庭對話群組），直接給予無限使用權限 (limit: 999999)
  if (await hasUnlimitedAccess(tenantId, env)) {
    return {
      allowed: true,
      usedCount: 0,
      limit: UNLIMITED_QUOTA_LIMIT,
      tier: "pro",
      availableUnits: UNLIMITED_QUOTA_LIMIT
    }
  }

  const currentPeriod = getCurrentPeriodStart()

  // 若未設定任何資料庫與 KV 快取，採取彈性放行策略，確保現有非商業環境不中斷。
  // 這裡的 limit 刻意維持 100 而不跟著推廣期加碼：這條路徑沒有任何持久化狀態、一律 allowed: true，
  // limit 只是回給呼叫端顯示用的數字，不是對任何租戶的額度承諾，讓它跟著推廣數字漂移只會多一處要改。
  if (!env.DB && !env.BOT_KV) {
    return { allowed: true, usedCount: 0, limit: 100, tier: "free", availableUnits: 0 }
  }

  // 優先使用 KV 快取極速校驗，降低每封訊息都存取 D1 資料庫的延遲
  if (env.BOT_KV) {
    try {
      const cached = await env.BOT_KV.get<TenantQuotaCache>(`quota:${tenantId}`, "json")
      if (cached && cached.periodStart === currentPeriod) {
        const cachedUnits = cached.availableUnits ?? 0
        // 本次改版前寫入的快取沒有 availableUnits，餘額是未知數；有 D1 就回資料庫問真實餘額，
        // 不要拿「未知等於 0」把已加值的租戶擋在門外。沒有 D1 時快取就是唯一真相，照舊擋下。
        const balanceKnown = cached.availableUnits !== undefined || !env.DB
        // 快取只能用來提早擋下「免費額度用完、又沒有預付餘額」的請求。
        if (
          balanceKnown &&
          cached.usedCount + requiredUnits > cached.limit &&
          cachedUnits < requiredUnits
        ) {
          safeLog({ type: "quota_exceeded_cached", detail: maskLineId(tenantId) })
          return {
            allowed: false,
            usedCount: cached.usedCount,
            limit: cached.limit,
            tier: cached.tier,
            availableUnits: cachedUnits,
            reason: cachedUnits > 0 ? "insufficient_units" : "quota_exhausted"
          }
        }
      }
    } catch {
      // 快取讀取失敗時降級至 D1 資料庫查詢，確保服務可用性
      safeLog({ type: "quota_kv_read_failed" })
    }
  }

  // 若有 D1 資料庫，讀取或建立租戶紀錄
  if (env.DB) {
    try {
      const row = await loadTenantQuotaRow(env.DB, tenantId)

      if (!row) {
        // 新租戶預設給予免費版（推廣期每月 FREE_MONTHLY_LIMIT_UNITS units）。
        // 數字用常數內插而不是寫死，避免推廣結束調回 100 時漏改這一句，讓新租戶拿到和 schema DEFAULT 不同的額度。
        await env.DB.prepare(
          `INSERT INTO tenants (id, tier, monthly_limit, used_count, period_start) VALUES (?, 'free', ${FREE_MONTHLY_LIMIT_UNITS}, 0, ?)`
        )
          .bind(tenantId, currentPeriod)
          .run()

        // wallet 這時還沒建立（要等第一次 incrementQuotaUsage 呼叫 ensureWallet），
        // 但它建立時一定是用 monthly_limit - used_count 初始化；這裡先照同一個算式寫入快取，
        // 免得快取寫成 0 讓新租戶第一則訊息就被 maybeSendLowBalanceWarning 誤判成低餘額。
        const defaultQuota: TenantQuotaCache = {
          usedCount: 0,
          limit: FREE_MONTHLY_LIMIT_UNITS,
          periodStart: currentPeriod,
          tier: "free",
          availableUnits: FREE_MONTHLY_LIMIT_UNITS
        }

        if (env.BOT_KV) {
          await env.BOT_KV.put(`quota:${tenantId}`, JSON.stringify(defaultQuota), {
            expirationTtl: 86400
          })
        }

        return {
          allowed: true,
          usedCount: 0,
          limit: FREE_MONTHLY_LIMIT_UNITS,
          tier: "free",
          availableUnits: FREE_MONTHLY_LIMIT_UNITS
        }
      }

      // 訂閱權益（premium）的自我修正，刻意只做「降級」這個方向：
      // 權益過期或換成較便宜的方案時，tier 與 monthly_limit 必須自動跟上，否則沒有任何排程會去收回它們。
      // 反過來「升級」絕對不能在這裡推導：調高 monthly_limit 卻沒有同時把 units 補進 wallets，
      // 就會變成預檢放行、扣款卻扣不到（Issue #83 的免費翻譯漏洞）。
      // 因此開通一律走 src/db/entitlements.ts 的 grantSubscription，它把權益、額度與錢包放在同一個交易裡。
      const entitlementEndsAt = row.entitlement_ends_at ?? undefined
      const activePlanUnits = row.entitlement_monthly_units ?? undefined
      // 只認 premium：這個 tier 是權益帳本自己寫的，它沒有有效授予就一定是過期了。
      // 舊版付款流程（commit 564e415）曾經直接寫過 tier='pro' + monthly_limit=1000，那些租戶在帳本裡沒有任何列，
      // 若用 tier !== 'free' 當條件會把他們當成過期會員，一則訊息就無聲降級成免費版。
      const planExpired = !entitlementEndsAt && row.tier === PREMIUM_TIER
      const effectiveTier = planExpired ? "free" : row.tier
      // 降級只調整「下一輪要發多少」，不動 wallets：已經發出去的 units 讓使用者用完，
      // 跨月重置時自然只會補到新的額度（同 docs/product/payg-pricing-mvp.md 的推廣期結束程序）。
      // 權益還有效時對齊到「現行方案」的月額度，但只往下取：換成比較便宜的方案要立刻生效，
      // 往上則必須留給 grantSubscription（只有它會同時補錢包）。MIN 也讓手動調過額度的租戶不會被這裡調高。
      const effectiveLimit = planExpired
        ? Math.min(row.monthly_limit, FREE_MONTHLY_LIMIT_UNITS)
        : activePlanUnits !== undefined
          ? Math.min(row.monthly_limit, activePlanUnits)
          : row.monthly_limit

      // 檢查是否跨月，若跨月則自動歸零重置額度
      if (row.period_start !== currentPeriod) {
        // 先重置 wallets、再重置 tenants，而且兩句放同一個 batch（交易）：wallets 那句要用 tenants.used_count
        // 算「上個月的免費額度還剩多少」，若先把 used_count 歸零就算不出來了。
        // 舊寫法是 available - free_units + monthly_limit，但 free_units 建錢包時就等於 monthly_limit，整句等於沒加：
        // 跨月後 tenants 說「免費額度 100 句」、wallets 卻還是 0，預檢靠 max(remainingFree, availableUnits) 放行，
        // 扣款卻被 available_units >= units 擋下——使用者整個月拿到免費翻譯而帳本一筆 debit 都沒有（Issue #83）。
        // 免費額度視為先被消耗：上月剩餘免費 = MAX(free_units - used_count, 0)，只把這部分換成新月份的 monthly_limit，
        // 已加值的 units 原封不動；免費額度不累積。兩句都加 WHERE period_start <> ?：同時進來的兩個預檢只有一個真的補額度，
        // 而且晚到的那個不會把「重置後才扣掉的 used_count」再歸零（否則下次跨月會把多算出來的免費額度從已加值 units 裡扣掉）。
        const [, , walletAfterReset] = await env.DB.batch<{ available_units: number }>([
          env.DB.prepare(
            `UPDATE wallets
             SET available_units = MAX(
                   available_units
                     - MAX(free_units - (SELECT used_count FROM tenants WHERE id = ?), 0),
                   0
                 ) + ?,
                 free_units = ?, period_start = ?, updated_at = CURRENT_TIMESTAMP
             WHERE tenant_id = ? AND period_start <> ?`
          ).bind(tenantId, effectiveLimit, effectiveLimit, currentPeriod, tenantId, currentPeriod),
          // 跨月同時把權益過期的降級一起寫回去：新月份要發多少由 effectiveLimit 決定，
          // 上面那句補進錢包的也是同一個數字，兩邊不會各說各話。
          env.DB.prepare(
            `UPDATE tenants SET used_count = 0, period_start = ?, tier = ?, monthly_limit = ?,
                    updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND period_start <> ?`
          ).bind(currentPeriod, effectiveTier, effectiveLimit, tenantId, currentPeriod),
          // 直接讀回真實餘額寫進快取，不用外面算一次可能已經過期的數字。
          env.DB.prepare("SELECT available_units FROM wallets WHERE tenant_id = ?").bind(tenantId)
        ])

        // 還沒建 wallet 的舊租戶：之後 ensureWallet 會用 monthly_limit - used_count（此時 used_count 已歸零）初始化，
        // 所以快取先寫 monthly_limit，和錢包建立時的值一致。
        const resetUnits =
          walletAfterReset?.results?.[0]?.available_units ?? Math.max(effectiveLimit, 0)

        const resetQuota: TenantQuotaCache = {
          usedCount: 0,
          limit: effectiveLimit,
          periodStart: currentPeriod,
          tier: effectiveTier,
          availableUnits: resetUnits
        }

        if (env.BOT_KV) {
          await env.BOT_KV.put(`quota:${tenantId}`, JSON.stringify(resetQuota), {
            expirationTtl: 86400
          })
        }

        return {
          allowed: true,
          usedCount: 0,
          limit: effectiveLimit,
          tier: effectiveTier,
          availableUnits: resetUnits,
          entitlementEndsAt
        }
      }

      // 權益過期、或額度上限比現行方案高：就地降級。條件式寫在外面而不是每次都 UPDATE，
      // 是因為這句在每一則訊息的路徑上，正常情況（沒買過訂閱、或快取已經和權益一致）一次都不該多寫 D1。
      if (planExpired || effectiveLimit !== row.monthly_limit) {
        await env.DB.prepare(
          `UPDATE tenants SET tier = ?, monthly_limit = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND (tier <> ? OR monthly_limit <> ?)`
        )
          .bind(effectiveTier, effectiveLimit, tenantId, effectiveTier, effectiveLimit)
          .run()
        safeLog({ type: "entitlement_downgraded", detail: maskLineId(tenantId) })
      }

      // 更新 KV 快取
      const availableUnits = row.available_units ?? 0

      const quotaCache: TenantQuotaCache = {
        usedCount: row.used_count,
        limit: effectiveLimit,
        periodStart: currentPeriod,
        tier: effectiveTier,
        availableUnits
      }

      if (env.BOT_KV) {
        await env.BOT_KV.put(`quota:${tenantId}`, JSON.stringify(quotaCache), {
          expirationTtl: 86400
        })
      }

      // wallet 建立時就是用 monthly_limit - used_count 初始化，兩者代表同一份剩餘量，
      // 因此取 max 而不是相加，否則尚未建 wallet 的舊租戶會被重複計算成兩倍額度。
      const remainingFree = Math.max(effectiveLimit - row.used_count, 0)
      const affordableUnits = Math.max(remainingFree, availableUnits)
      const isAllowed = affordableUnits >= requiredUnits
      if (!isAllowed) {
        safeLog({ type: "quota_exceeded_db", detail: maskLineId(tenantId) })
      }

      return {
        allowed: isAllowed,
        usedCount: row.used_count,
        limit: effectiveLimit,
        tier: effectiveTier,
        availableUnits,
        entitlementEndsAt,
        reason: isAllowed
          ? undefined
          : affordableUnits > 0
            ? "insufficient_units"
            : "quota_exhausted"
      }
    } catch {
      safeLog({ type: "quota_db_query_failed" })
      // 這裡失敗後會走下面的「一律放行」：刻意不擋看護翻譯，但等於這段期間不受額度控管。
      // 2026-12 正式 D1 缺 wallets 等表時就是靜悄悄地停在這條路上、沒有人知道，所以一定要告警（節流避免洗版）。
      await sendThrottledAlert(
        "quota_db_query_failed",
        "額度查詢失敗（D1 查詢錯誤，可能缺表或 schema 未套用），目前一律放行、不受額度控管，請檢查 D1。",
        env
      )
    }
  }

  // 預設允許；limit 與上面的降級路徑同理，只是顯示值，不跟著推廣期數字走。
  return { allowed: true, usedCount: 0, limit: 100, tier: "free", availableUnits: 0 }
}

// 日上限用台北時間（UTC+8）切日界線，刻意跟月額度的 UTC 界線（getCurrentPeriodStart）不一致：
// 月界線是既有行為，改成台北時間會讓所有跨月重置邏輯要重新驗證；日界線才剛新增，直接對齊台灣使用者的「今天」，
// 不必背歷史包袱。兩者要統一是另一個決定，不在本次改動範圍內（Issue #90）。
const dailyUsageKey = (tenantId: string, dateKey: string): string => `daily:${tenantId}:${dateKey}`

const getTaipeiDateKey = (date: Date = new Date()): string => {
  const taipei = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  const year = taipei.getUTCFullYear()
  const month = String(taipei.getUTCMonth() + 1).padStart(2, "0")
  const day = String(taipei.getUTCDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

// TTL 抓到台北時間當日結束，讓 KV 自己過期清除，不需要另外排程清理；KV 的 expirationTtl 最小值是 60 秒。
const taipeiSecondsUntilNextMidnight = (date: Date = new Date()): number => {
  const taipei = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  const msIntoDay =
    taipei.getUTCHours() * 3600000 +
    taipei.getUTCMinutes() * 60000 +
    taipei.getUTCSeconds() * 1000 +
    taipei.getUTCMilliseconds()
  return Math.max(Math.ceil((86400000 - msIntoDay) / 1000), 60)
}

// 讀取失敗一律當作今天還沒用過（fail-open）：日上限是軟限流，絕不能因為 KV 抖動就讓使用者翻不了譯。
const readDailyUsage = async (tenantId: string, env: Env): Promise<number> => {
  if (!env.BOT_KV) return 0
  try {
    const raw = await env.BOT_KV.get(dailyUsageKey(tenantId, getTaipeiDateKey()))
    if (!raw) return 0
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : 0
  } catch {
    safeLog({ type: "daily_usage_read_failed" })
    return 0
  }
}

// requiredUnits 是這則訊息的預估成本；預設 1 讓既有呼叫端行為不變。
// 這層只做「日上限」的額外判斷，月額度／跨月重置／權益降級全部維持在 evaluateMonthlyQuota 裡不動。
export const checkQuota = async (
  tenantId: string,
  env: Env,
  requiredUnits = 1
): Promise<QuotaCheckResult> => {
  const monthly = await evaluateMonthlyQuota(tenantId, env, requiredUnits)

  // 沒有 KV 就沒有地方記日用量，維持既有行為；白名單／雇主群組（sentinel limit）不受日上限限制，
  // 與月額度的無限使用判斷保持一致。
  if (!env.BOT_KV || monthly.limit >= UNLIMITED_QUOTA_LIMIT) return monthly

  const dailyUsedUnits = await readDailyUsage(tenantId, env)

  // 只在月額度本來就允許時才可能被日上限擋下：月額度已經拒絕的請求沒有必要再疊加一個拒絕原因。
  if (monthly.allowed && dailyUsedUnits + requiredUnits > DAILY_LIMIT_UNITS) {
    safeLog({ type: "daily_limit_reached", detail: maskLineId(tenantId) })
    return { ...monthly, allowed: false, reason: "daily_limit_reached", dailyUsedUnits }
  }

  return { ...monthly, dailyUsedUnits }
}

export interface IncrementQuotaUsageResult extends UsageEventResult {
  // 扣款後的剩餘 units；只有讀得到 KV 快取時才算得出來，算不出來就不勉強送低餘額提醒。
  availableUnitsAfter?: number
}

// 這是帳本寫入層，不做價格換算也不判斷白名單；唯一的呼叫端是 src/billing/metering.ts 的 meterUsage。
export const incrementQuotaUsage = async (
  tenantId: string,
  messageType: "text" | "audio" | "photo",
  env: Env,
  idempotencyKey: string,
  provider: string,
  units: number
): Promise<IncrementQuotaUsageResult> => {
  const currentPeriod = getCurrentPeriodStart()
  let ledgerResult: UsageEventResult = { accepted: false, duplicate: false }

  if (env.DB) {
    try {
      await ensureWallet(env.DB, tenantId)
      // 以 D1 batch 的條件扣款防止平行 webhook 把同一份餘額扣成負數。
      ledgerResult = await recordUsageEvent(env.DB, {
        tenantId,
        idempotencyKey,
        units,
        messageType,
        provider
      })
    } catch {
      safeLog({ type: "quota_db_increment_failed" })
      // 翻譯已經回給使用者，只是帳本寫不進去：使用者不受影響，但這筆用量沒扣到，長期下來就是免費翻譯。
      await sendThrottledAlert(
        "quota_db_increment_failed",
        "扣量寫入失敗（D1 帳本錯誤，可能缺表或 schema 未套用），翻譯照常回覆但沒有扣到額度，請檢查 D1。",
        env
      )
      return { accepted: false, duplicate: false }
    }
  } else {
    // 沒有 D1 時退回純 KV 計數，維持既有極簡部署可用。
    ledgerResult = { accepted: true, duplicate: false }
  }

  // 重送時帳本會回報 accepted（那是第一次就記好的 completed 事件）但 duplicate 為 true，
  // 只有這一次呼叫真的扣到錢才動快取，否則 LINE 重送會把 usedCount 灌大。
  if (!ledgerResult.accepted || ledgerResult.duplicate) return ledgerResult

  // 日上限計數跟月額度快取用同一個時機更新：只有真的扣到錢才加，provider 失敗、LINE 重送、
  // 重複事件都不會走到這裡。呼叫端（meterUsage）已經先擋掉白名單／雇主群組，這裡不用再判斷一次。
  //
  // Codex review：這是 get-then-put，平行請求可能互相蓋掉、少算一點；Workers KV 沒有原子遞增可用。
  // 這是刻意接受的風險，不是漏改：這層是「軟限流」（Issue #90 明文只做 KV、不進 D1），下面幾行的
  // 月額度 KV 快取（`quota:${tenantId}`）本來就是同一種 get-then-put 模式，而真正的錢（月額度、
  // 帳本）一律走 D1 的條件式 UPDATE 保證原子性，不受這裡影響。少算的後果最多是某天多讓幾個 units
  // 溜過日上限，不是少扣錢；要做到真正原子遞增得另外接 Durable Object，超出這個軟限流層的範圍。
  if (env.BOT_KV) {
    try {
      const key = dailyUsageKey(tenantId, getTaipeiDateKey())
      const raw = await env.BOT_KV.get(key)
      const current = raw ? Number(raw) || 0 : 0
      await env.BOT_KV.put(key, String(current + units), {
        expirationTtl: taipeiSecondsUntilNextMidnight()
      })
    } catch {
      safeLog({ type: "daily_usage_increment_failed" })
    }
  }

  // 更新 KV 快取計數
  let availableUnitsAfter: number | undefined
  if (env.BOT_KV) {
    try {
      const cached = await env.BOT_KV.get<TenantQuotaCache>(`quota:${tenantId}`, "json")
      if (cached && cached.periodStart === currentPeriod) {
        cached.usedCount += units
        cached.availableUnits = Math.max((cached.availableUnits ?? 0) - units, 0)
        availableUnitsAfter = cached.availableUnits
        await env.BOT_KV.put(`quota:${tenantId}`, JSON.stringify(cached), {
          expirationTtl: 86400
        })
      }
    } catch {
      safeLog({ type: "quota_kv_increment_failed" })
    }
  }

  return { ...ledgerResult, availableUnitsAfter }
}

// 讀不到快取或算不出餘額時（沒有 BOT_KV）就不送提醒；門檻只是「趁早提醒」，不是扣款的一部分，失敗絕不能擋住原本的翻譯回覆。
export const maybeSendLowBalanceWarning = async (
  tenantId: string,
  availableUnitsAfter: number | undefined,
  env: Env
): Promise<void> => {
  if (availableUnitsAfter === undefined) return
  if (availableUnitsAfter > LOW_BALANCE_THRESHOLD_UNITS) return
  if (!env.BOT_KV) return

  const warnedKey = `lowbal-warned:${tenantId}`
  try {
    const alreadyWarned = await env.BOT_KV.get(warnedKey)
    if (alreadyWarned) return
    await env.BOT_KV.put(warnedKey, "1", { expirationTtl: LOW_BALANCE_WARNED_TTL_SECONDS })
  } catch {
    safeLog({ type: "quota_low_balance_flag_failed" })
    return
  }

  // 推廣期（付費入口關閉）與正式收款兩種情境的建議做法不同，文案必須跟著旗標走。
  const reminder = isPaymentsEnabled(env)
    ? LOW_BALANCE_REMINDER_MESSAGE_PAID
    : LOW_BALANCE_REMINDER_MESSAGE
  const sent = await pushMessage(tenantId, reminder, env.LINE_CHANNEL_ACCESS_TOKEN)
  safeLog({ type: "quota_low_balance_warning_sent", status: sent ? 200 : 500 })
}

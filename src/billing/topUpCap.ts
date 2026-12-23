// 檔案用途：每戶每月加值上限（Issue #117）的規則本身：上限金額、台北時間月界線、未付款訂單保留多久、剩餘額度怎麼算。
// 所在層：src/billing，純函式、不碰 D1；SQL 在 src/db/orders.ts，結帳頁與推播文案在 src/routes/payment.ts。
// 主要關聯：產品規格 docs/product/payg-pricing-mvp.md「每個租戶預設月上限 NT$50」；設計取捨見 TECHNICAL.md 對應章節。

// 送審藍新的公開定價頁與產品規格都寫了這個數字；要調整時改這裡，結帳頁、建單檢查與推播提醒會一起跟著變。
export const MONTHLY_TOP_UP_CAP_TWD = 50

// 本月已付金額達上限 80% 時，付款成功推播順便提醒剩多少（產品規格要求 80% 與 100% 各提醒一次）。
export const TOP_UP_CAP_WARNING_RATIO = 0.8

// 還沒付完的訂單先佔住額度多久。沒有這段保留，使用者同時開兩個分頁各付一次 NT$50 就能繞過上限；
// 保留太久又會讓「點進付款頁但沒付」的人整個月買不了。30 分鐘足夠走完信用卡付款與 3D 驗證。
// 這段保留只有在付款頁也會過期時才守得住：藍新付款頁的有效時間由 src/payment/newebpay.ts 的
// NEWEBPAY_TRADE_LIMIT_SECONDS（15 分鐘）限制，必須短於這裡。
// 已知缺口：ATM 轉帳、超商代碼取號後的繳費期限不受付款頁有效時間限制，可能在保留時間後才付，
// 總額因此可能超過上限（錢仍會正確入帳，callback 會發告警供人工確認）。
export const PENDING_ORDER_HOLD_MINUTES = 30

// 台灣沒有日光節約時間，固定 UTC+8 就是台北時間，不需要時區資料庫。
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000

// D1 的 CURRENT_TIMESTAMP 存成 "YYYY-MM-DD HH:MM:SS"（UTC）。比較 created_at 時要用同一個格式的字串，
// 不能直接拿 toISOString() 的 "T"／"Z" 版本去比，否則同一秒的字串排序會不一致。
const toSqliteUtc = (date: Date): string => date.toISOString().slice(0, 19).replace("T", " ")

interface TaipeiYearMonth {
  year: number
  // 1-12
  month: number
}

const getTaipeiYearMonth = (now: Date): TaipeiYearMonth => {
  const taipei = new Date(now.getTime() + TAIPEI_OFFSET_MS)
  return { year: taipei.getUTCFullYear(), month: taipei.getUTCMonth() + 1 }
}

// 台北時間本月 1 日 00:00，換回 UTC 就是前一天 16:00。
// 刻意不用每月免費額度的 UTC 月界線（src/auth/quota.ts 的 getCurrentPeriodStart）：
// 付錢的人看的是台灣的日曆，月底晚上 11 點付的錢應該算這個月，而不是被算進下個月。
export const getTaipeiMonthStart = (now: Date): Date => {
  const { year, month } = getTaipeiYearMonth(now)
  return new Date(Date.UTC(year, month - 1, 1) - TAIPEI_OFFSET_MS)
}

export interface TopUpCapWindow {
  // 本月（台北時間）起點，UTC、D1 CURRENT_TIMESTAMP 格式；訂單的 created_at 早於這個時間就屬於上個月。
  monthStart: string
  // 這個時間之後建立、仍為 pending 的訂單才會佔住額度。
  holdSince: string
}

export const getTopUpCapWindow = (now: Date = new Date()): TopUpCapWindow => ({
  monthStart: toSqliteUtc(getTaipeiMonthStart(now)),
  holdSince: toSqliteUtc(new Date(now.getTime() - PENDING_ORDER_HOLD_MINUTES * 60 * 1000))
})

export interface MonthlyTopUpUsage {
  // 本月已收到錢的金額：paid 加上 mismatch（金額對不上待人工處理，但可能已經扣款，保守地算進去）。
  settledAmount: number
  // 本月保留時間內、還在 pending 的金額。
  heldAmount: number
}

export const getRemainingTopUpAmount = (usage: MonthlyTopUpUsage): number =>
  Math.max(MONTHLY_TOP_UP_CAP_TWD - usage.settledAmount - usage.heldAmount, 0)

const INDONESIAN_MONTHS = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember"
]

export interface ResetDateLabel {
  zh: string
  id: string
}

// 「下個月 1 日」的雙語日期，給額度用完的提示用；使用者要知道哪天可以再買，而不是自己去換算時區。
export const getNextTopUpResetLabel = (now: Date = new Date()): ResetDateLabel => {
  const { month } = getTaipeiYearMonth(now)
  const nextMonth = month === 12 ? 1 : month + 1
  return {
    zh: `${nextMonth} 月 1 日`,
    id: `1 ${INDONESIAN_MONTHS[nextMonth - 1]}`
  }
}

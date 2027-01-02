// 檔案用途：攔截文字訊息中的系統指令（讀取最新圖片、/用量、/常用語、/加值、/訂閱、/線上付款、/說明、管理者專用 /後台），在不呼叫翻譯模型的情況下直接回覆；付費入口關閉時 /加值、/訂閱 只回價目卡。
// 所在層：src/webhook，排在文字翻譯流程之前的分派層；真正的照片辨識仍交給 photoHandler。
// 主要關聯：被 src/webhook/textHandler.ts 呼叫，使用 src/auth/quota.ts、src/db/ledger.ts、src/db/products.ts、src/db/adminStats.ts、
// src/line/flexMessage.ts 與 src/webhook/photoHandler.ts；/加值 連結的簽章與網域由 src/payment/checkoutLink.ts 產生。

import type { Env } from "../config/env"
import { isPaymentsEnabled } from "../config/env"
import type { ParsedTextEvent } from "../line/types"
import { checkQuota, isOwnerLineUser, DAILY_LIMIT_UNITS } from "../auth/quota"
import {
  buildUsageFlexContainer,
  buildSubscribeFlexContainer,
  buildHelpFlexContainer,
  buildCommonPhrasesFlexContainer,
  buildTopUpFlexContainer,
  buildAdminStatsFlexContainer
} from "../line/flexMessage"
import { getAdminStats } from "../db/adminStats"
import { safeLog } from "../privacy/logGuard"
import { listRecentUsageEvents } from "../db/ledger"
import { listActiveProducts, type PrepaidProduct } from "../db/products"
import { replyTextWithAlert, replyFlexWithAlert } from "./replyWithAlert"
import { readPhotoAndReply } from "./photoHandler"
import { sendAlert } from "../ops/alert"
import {
  buildSignedCheckoutUrl,
  getCheckoutLinkSecret,
  getPublicAppOrigin
} from "../payment/checkoutLink"
import {
  PHOTO_NOT_FOUND_MESSAGE,
  PHOTO_KV_UNAVAILABLE_MESSAGE,
  PROMO_PAYMENTS_DISABLED_MESSAGE,
  ADMIN_STATS_UNAVAILABLE_MESSAGE,
  TOP_UP_LINK_UNAVAILABLE_MESSAGE
} from "./messages"

// 連結一定要帶簽章（tenantId + 到期時間）：結帳頁只信任 bot 簽過的 tenantId，
// 否則任何人改網址裡的 tenantId 就能替別戶建 pending 單、佔住對方的月加值上限。
// 密鑰或 PUBLIC_APP_ORIGIN 缺失／無效時一律回對應錯誤原因，絕不退回成未簽章連結或假網域。
type CheckoutUrlResult =
  { ok: true; url: string } | { ok: false; reason: "secret_missing" | "origin_missing" }

const getCheckoutUrl = async (tenantId: string, env: Env): Promise<CheckoutUrlResult> => {
  const secret = getCheckoutLinkSecret(env)
  if (!secret) return { ok: false, reason: "secret_missing" }
  const origin = getPublicAppOrigin(env)
  if (!origin) return { ok: false, reason: "origin_missing" }
  return { ok: true, url: await buildSignedCheckoutUrl(origin, tenantId, secret) }
}

// 目錄讀取失敗就當作沒有商品：加值卡片本身會顯示雙語的「目前沒有用量包」，不該讓整個指令沒回應。
const loadActiveProducts = async (env: Env): Promise<PrepaidProduct[]> => {
  if (!env.DB) return []
  try {
    return await listActiveProducts(env.DB)
  } catch {
    return []
  }
}

// 付費入口關閉（藍新審核前）時的 /加值、/訂閱 回覆：列出價目但沒有付款按鈕。
// 目錄是空的（例如沒有 D1）就退回推廣期純文字，因為一張沒有任何價格的「價目卡」對使用者沒有資訊量。
const replyPriceListOnly = async (
  replyToken: string,
  env: Env,
  alertContext: string
): Promise<void> => {
  const products = await loadActiveProducts(env)
  if (products.length === 0) {
    await replyTextWithAlert(replyToken, PROMO_PAYMENTS_DISABLED_MESSAGE, env, alertContext)
    return
  }
  await replyFlexWithAlert(
    replyToken,
    "用量包價格（推廣期免費，付款即將開放） / Harga paket kuota (masa promosi gratis, pembayaran segera dibuka)",
    buildTopUpFlexContainer(products, null),
    env,
    alertContext
  )
}

// 回傳 true 代表這則訊息已由指令處理完畢，呼叫端必須直接結束、不得再進翻譯流程；
// 回傳 false 才往下走翻譯。用布林值而不是丟例外，是為了讓「已回覆」與「未回覆」在呼叫端一眼可辨。
export const handleTextCommand = async (
  event: ParsedTextEvent,
  tenantId: string | undefined,
  env: Env
): Promise<boolean> => {
  // 檢查是否為讀取照片的指令（支援中文及印尼文）
  const textCmd = event.text.trim().toLowerCase()
  const isReadCommand =
    textCmd === "讀取最新圖片" ||
    textCmd === "讀取文字" ||
    textCmd === "baca gambar terbaru" ||
    textCmd === "baca teks"
  if (isReadCommand) {
    if (env.BOT_KV) {
      const chatKey = event.groupId ?? event.userId
      if (chatKey) {
        // 嘗試從 KV 取得最近的照片 ID
        const messageId = await env.BOT_KV.get(`recent_image:${chatKey}`)
        if (messageId) {
          await readPhotoAndReply(
            messageId,
            event.replyToken,
            env,
            tenantId,
            event.eventId ?? event.messageId
          )
          return true
        } else {
          await replyTextWithAlert(
            event.replyToken,
            PHOTO_NOT_FOUND_MESSAGE,
            env,
            "回覆使用者失敗（無照片紀錄提示）"
          )
          return true
        }
      }
      // chatKey 不存在時刻意不 return：維持原本「認不出聊天室就當一般文字翻譯」的行為。
    } else {
      await replyTextWithAlert(
        event.replyToken,
        PHOTO_KV_UNAVAILABLE_MESSAGE,
        env,
        "回覆使用者失敗（無 KV 功能提示）"
      )
      return true
    }
  }

  // 管理者後台統計：只認 ALERT_LINE_USER_ID 本人、而且只在 1:1 聊天回覆。
  // 群組裡刻意不回：看護與家屬都在群組裡，全站用戶數與用量排行不該被他們看到。
  // 不符合條件時回 false 讓訊息照一般文字翻譯，外人無從得知這個指令存在。
  if (
    (textCmd === "/後台" || textCmd === "/admin") &&
    !event.groupId &&
    isOwnerLineUser(event.userId, env)
  ) {
    if (!env.DB) {
      await replyTextWithAlert(
        event.replyToken,
        ADMIN_STATS_UNAVAILABLE_MESSAGE,
        env,
        "回覆管理者失敗（後台無 D1）"
      )
      return true
    }
    try {
      const stats = await getAdminStats(env.DB, DAILY_LIMIT_UNITS)
      await replyFlexWithAlert(
        event.replyToken,
        `後台統計：總用戶 ${stats.totalTenants}、本月活躍 ${stats.activeThisMonth} / Statistik admin: total ${stats.totalTenants}, aktif ${stats.activeThisMonth}`,
        buildAdminStatsFlexContainer(stats, DAILY_LIMIT_UNITS),
        env,
        "回覆管理者失敗（後台卡片）"
      )
    } catch {
      // 查詢失敗只記事件類型，不記錯誤內容：錯誤訊息可能夾帶 SQL 參數（租戶 ID）。
      safeLog({ type: "admin_stats_failed" })
      await replyTextWithAlert(
        event.replyToken,
        ADMIN_STATS_UNAVAILABLE_MESSAGE,
        env,
        "回覆管理者失敗（後台查詢失敗）"
      )
    }
    return true
  }

  // 系統用量查詢指令攔截 (不扣額度，不呼叫 Gemini API)
  if (
    textCmd === "/用量" ||
    textCmd === "/usage" ||
    textCmd === "kuota" ||
    textCmd === "penggunaan"
  ) {
    const targetId = tenantId ?? "default"
    const quota = await checkQuota(targetId, env)
    // 最近扣量只是錦上添花：讀取失敗就顯示沒有紀錄，不能因此擋住整張用量卡片。
    const recentUsage = env.DB ? await listRecentUsageEvents(env.DB, targetId).catch(() => []) : []
    const flex = buildUsageFlexContainer(quota, recentUsage)
    await replyFlexWithAlert(
      event.replyToken,
      `本月已使用 ${quota.usedCount} / ${quota.limit} 句翻譯，預付餘額 ${quota.availableUnits} units`,
      flex,
      env,
      "回覆使用者失敗（用量卡片）"
    )
    return true
  }

  // 系統加值購買指令攔截：列出伺服器端目錄的預付用量包，實際扣款只發生在 /payment/checkout 之後。
  // /線上付款、/pay、bayar 沿用同一段邏輯（見下方），金額與商品敘述只有這一個真相來源（Issue #50）：
  // 伺服器端的 products 目錄，不在訊息字串裡另外寫一份會漏改的價格。
  if (
    textCmd === "/加值" ||
    textCmd === "/topup" ||
    textCmd === "isi ulang" ||
    textCmd === "/線上付款" ||
    textCmd === "/pay" ||
    textCmd === "bayar"
  ) {
    // 付費入口關閉時只開價目：讓使用者先知道之後的價格，但絕不組 checkout 連結，
    // 免得使用者拿到一個點下去會被 503 擋掉（或更糟，藍新審核前連到測試閘道還能「付款」）的網址。
    if (!isPaymentsEnabled(env)) {
      await replyPriceListOnly(event.replyToken, env, "回覆使用者失敗（推廣期加值價目）")
      return true
    }

    const targetId = tenantId ?? "default"
    const checkoutResult = await getCheckoutUrl(targetId, env)
    if (!checkoutResult.ok) {
      // 付費入口開了卻缺少合法密鑰或 PUBLIC_APP_ORIGIN 是部署設定錯誤：使用者只看到暫時無法使用，
      // 管理者要收到告警才會發現。刻意不用 buildTopUpFlexContainer(products, null)：那張價目卡寫的是「推廣期免費」。
      if (checkoutResult.reason === "secret_missing") {
        safeLog({ type: "payment_checkout_link_secret_missing" })
        await sendAlert(
          "PAYMENTS_ENABLED 已開啟但未設定或過短的 CHECKOUT_LINK_SECRET，/加值 無法發出付款連結",
          env
        )
      } else {
        safeLog({ type: "payment_public_origin_missing" })
        await sendAlert(
          "PAYMENTS_ENABLED 已開啟但未設定或無效的 PUBLIC_APP_ORIGIN，/加值 無法發出付款連結",
          env
        )
      }
      await replyTextWithAlert(
        event.replyToken,
        TOP_UP_LINK_UNAVAILABLE_MESSAGE,
        env,
        checkoutResult.reason === "secret_missing"
          ? "回覆使用者失敗（加值連結密鑰未設定）"
          : "回覆使用者失敗（加值連結網域未設定）"
      )
      return true
    }
    const products = await loadActiveProducts(env)
    const flex = buildTopUpFlexContainer(products, checkoutResult.url)
    await replyFlexWithAlert(
      event.replyToken,
      "加值用量：選擇用量包並前往付款頁面 / Isi ulang kuota: pilih paket dan lanjut ke halaman pembayaran",
      flex,
      env,
      "回覆使用者失敗（加值卡片）"
    )
    return true
  }

  // 系統方案訂閱指令攔截
  if (textCmd === "/訂閱" || textCmd === "/subscribe" || textCmd === "langganan") {
    // 推廣期不顯示專業版卡片：它還是舊的 NT$50/月訂閱說法，跟現在的預付用量包對不上；
    // 改回同一張「只開價目」卡，使用者問訂閱時看到的也是真正之後會賣的價格。
    if (!isPaymentsEnabled(env)) {
      await replyPriceListOnly(event.replyToken, env, "回覆使用者失敗（推廣期訂閱價目）")
      return true
    }

    const flex = buildSubscribeFlexContainer()
    await replyFlexWithAlert(
      event.replyToken,
      "訂閱方案比較：免費版 100 句 vs. 專業版 1000 句",
      flex,
      env,
      "回覆使用者失敗（訂閱卡片）"
    )
    return true
  }

  // 免費常用照護短句快捷選單：直接由本地詞庫組出 4 頁 Carousel，不呼叫模型也不讀寫 D1／KV。
  if (
    textCmd === "/常用語" ||
    textCmd === "/phrases" ||
    textCmd === "/kalimat" ||
    textCmd === "常用語" ||
    textCmd === "kalimat"
  ) {
    const flex = buildCommonPhrasesFlexContainer()
    await replyFlexWithAlert(
      event.replyToken,
      "免費常用照護短句選單（點擊即可秒翻） / Menu kalimat perawatan gratis (ketuk untuk terjemahan instan)",
      flex,
      env,
      "回覆使用者失敗（常用短句卡片）"
    )
    return true
  }

  // 系統指令與說明提示攔截
  if (textCmd === "/說明" || textCmd === "/help" || textCmd === "bantuan") {
    const flex = buildHelpFlexContainer()
    await replyFlexWithAlert(
      event.replyToken,
      "系統指令說明：/用量、/常用語、/訂閱、/說明",
      flex,
      env,
      "回覆使用者失敗（說明卡片）"
    )
    return true
  }

  return false
}

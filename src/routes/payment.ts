// 檔案用途：預付用量包的結帳頁、藍新建單、server-to-server callback 入帳與付款回傳頁。
// 所在層：src/routes，是付款流程的薄轉接層；金額與 units 只從 D1 products 取得，前端只能傳 productId。
// 主要關聯：src/payment/newebpay.ts 負責加解密與驗章，src/payment/checkoutLink.ts 驗證 bot 簽發的加值連結與決定對外網域，
// src/db/products.ts 與 src/db/orders.ts 負責目錄與只入帳一次的結算，
// 每月加值上限的規則在 src/billing/topUpCap.ts，入帳後推播用 src/line/pushClient.ts，額度快取鍵與 src/auth/quota.ts 共用。

import { Hono } from "hono"
import type { Env } from "../config/env"
import { isPaymentsEnabled } from "../config/env"
import { buildPaymentHtmlCsp, extractSafeOrigin, generateCspNonce } from "./securityHeaders"
import { safeLog } from "../privacy/logGuard"
import {
  createNewebPayTrade,
  verifyNewebPayNotification,
  type NewebPayTradeParams
} from "../payment/newebpay"
import {
  CHECKOUT_LINK_TTL_SECONDS,
  getCheckoutLinkSecret,
  getPublicAppOrigin,
  verifyCheckoutLink,
  type CheckoutLinkParams,
  type CheckoutLinkVerdict
} from "../payment/checkoutLink"
import { pushMessage } from "../line/pushClient"
import { sendAlert } from "../ops/alert"
import { getCurrentPeriodStart } from "../auth/quota"
import { getActiveProduct, listActiveProducts, type PrepaidProduct } from "../db/products"
import {
  MONTHLY_TOP_UP_CAP_TWD,
  PENDING_ORDER_HOLD_MINUTES,
  TOP_UP_CAP_WARNING_RATIO,
  getNextTopUpResetLabel,
  getRemainingTopUpAmount,
  getTopUpCapWindow,
  type MonthlyTopUpUsage
} from "../billing/topUpCap"
import {
  createPrepaidOrder,
  generateOrderId,
  getMonthlyTopUpUsage,
  getPrepaidOrder,
  markPrepaidOrderFailed,
  markPrepaidOrderMismatch,
  settlePrepaidOrder,
  type CreatePrepaidOrderOutcome,
  type PrepaidOrder
} from "../db/orders"

export const paymentRoute = new Hono<{ Bindings: Env }>()

// 所有付款 HTML 頁面（結帳、錯誤頁、回傳頁）一律附帶嚴格 CSP；只有藍新自動跳轉頁另行帶入單次 nonce 與金流 form-action。
paymentRoute.use("*", async (c, next) => {
  await next()
  const contentType = c.res.headers.get("Content-Type") ?? ""
  if (contentType.includes("text/html") && !c.res.headers.has("Content-Security-Policy")) {
    c.res.headers.set("Content-Security-Policy", buildPaymentHtmlCsp())
  }
})

// 預設指向藍新測試環境（ccore）。正式收款前要另外設定 NEWEBPAY_PAY_GATEWAY_URL 指向 core.newebpay.com，
// 並換成正式特店的 MerchantID／HashKey／HashIV；本票只做到 staging，不開正式收款。
const DEFAULT_GATEWAY_URL = "https://ccore.newebpay.com/MPG/mpg_gateway"

// LINE 的 user／group／room id 都是一個大寫字母加 32 碼小寫 hex。
// 擋掉其他字串，避免替不存在的租戶建單，或把任意文字塞進結帳頁的 HTML。
const LINE_TENANT_ID_PATTERN = /^[UCR][0-9a-f]{32}$/

type ReturnPageState = "paid" | "pending" | "mismatch" | "failed" | "unknown"

// 對外文案沿用 docs/product/payg-pricing-mvp.md 的定稿，中印雙語缺一不可。
const RETURN_PAGE_COPY: Record<
  ReturnPageState,
  { title: string; zh: string; id: string; color: string }
> = {
  paid: {
    title: "加值成功 / Pembayaran Berhasil",
    zh: "加值成功！額度已經加到您的帳號，可以繼續使用翻譯了。謝謝您的支持。",
    id: "Pembayaran berhasil! Kuota sudah masuk ke akun Anda, silakan lanjut menggunakan penerjemah. Terima kasih.",
    color: "#43A047"
  },
  pending: {
    title: "付款確認中 / Pembayaran Sedang Diproses",
    zh: "您的付款正在確認中，通常幾分鐘內就會完成。加值成功後，LINE 會傳訊息通知您，請不要重複付款。",
    id: "Pembayaran Anda sedang diproses, biasanya selesai dalam beberapa menit. Setelah berhasil, Anda akan menerima pesan di LINE. Mohon jangan membayar lagi.",
    color: "#FB8C00"
  },
  // mismatch 是自動流程的終點（金額與訂單不符），需要人工對帳，沒有自動入帳也不會自動通知，
  // 不能沿用 pending 那種「幾分鐘內完成、LINE 會通知你」的說法。
  mismatch: {
    title: "需要人工確認 / Perlu Diperiksa Petugas",
    // 公開 repo 不寫死個人 email 與官方帳號 ID。舊文案叫人傳「/客服」，但程式從來沒有這個指令，
    // 傳了只會被當成一般文字翻譯（或在私訊被擋下），已經等人工對帳的使用者會以為沒人理。
    // 改成跟 failed 文案一致的「透過 LINE 聯繫我們」，並請使用者先截圖保留這頁，人工對帳時才有依據。
    zh: "這筆付款需要由客服人工確認，暫時還沒有自動處理的結果。請先截圖保留這個畫面，再透過 LINE 聯繫我們，我們會盡快為您核對並處理，請不要重複付款。",
    id: "Pembayaran ini perlu diperiksa langsung oleh petugas kami dan belum diproses otomatis. Silakan simpan tangkapan layar halaman ini, lalu hubungi kami lewat LINE. Kami akan segera memeriksanya untuk Anda. Mohon jangan membayar lagi.",
    color: "#FB8C00"
  },
  failed: {
    title: "付款未完成 / Pembayaran Belum Selesai",
    zh: "這筆付款目前顯示未完成。若您已經完成付款流程，我們會在收到確認後自動為您加值，不需要再付一次；若您還沒有付款，或想重新開始，請回到 LINE 重新開啟加值連結。若您發現有重複扣款，歡迎透過 LINE 聯繫我們協助確認。",
    id: "Pembayaran ini saat ini belum berhasil. Jika Anda sudah menyelesaikan proses pembayaran, kami akan menambahkan kuota begitu konfirmasi diterima, tidak perlu membayar lagi. Jika Anda belum membayar atau ingin mencoba lagi, silakan buka kembali tautan isi ulang di LINE. Jika ada uang yang terpotong dua kali, silakan hubungi kami lewat LINE.",
    color: "#E53935"
  },
  unknown: {
    title: "還在確認付款 / Pembayaran Masih Dicek",
    zh: "我們暫時查不到這筆付款的結果。如果您已經付款，額度通常會在幾分鐘內入帳，LINE 也會通知您。請先不要重複付款；想確認額度，可以回到 LINE 輸入「/用量」。",
    id: 'Kami belum bisa memastikan hasil pembayaran ini. Jika Anda sudah membayar, kuota biasanya masuk dalam beberapa menit dan Anda akan menerima pesan di LINE. Mohon jangan membayar dua kali. Untuk mengecek kuota, silakan kembali ke LINE dan ketik "kuota".',
    color: "#757575"
  }
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
}

// 商品名稱與 tenantId 都會進 HTML；商品名來自資料庫、tenantId 來自網址，兩者都不該被當成標記解析。
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch)

const readField = (body: Record<string, unknown>, key: string): string | null => {
  const value = body[key]
  return typeof value === "string" && value.length > 0 ? value : null
}

const isGatewayConfigured = (env: Env): boolean =>
  Boolean(env.NEWEBPAY_MERCHANT_ID && env.NEWEBPAY_HASH_KEY && env.NEWEBPAY_HASH_IV)

const renderPage = (title: string, body: string): string => `<!DOCTYPE html>
<html lang="zh-Hant">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 40px 16px; background: #F4F6F8; color: #333; }
      .card { background: white; max-width: 480px; margin: 0 auto; padding: 32px 20px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); }
      .muted { color: #666; }
      .pack { border: 1px solid #E0E0E0; border-radius: 10px; padding: 16px; margin: 12px 0; text-align: left; }
      .pack strong { font-size: 1.1em; }
      button { width: 100%; padding: 12px; border: none; border-radius: 8px; background: #1E88E5; color: white; font-size: 1em; margin-top: 8px; }
      hr { border: none; border-top: 1px solid #EEE; margin: 20px 0; }
    </style>
  </head>
  <body>
    <div class="card">${body}</div>
  </body>
</html>`

const renderMessagePage = (title: string, zh: string, id: string): string =>
  renderPage(
    title,
    `<h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(zh)}</p>
        <hr>
        <p class="muted">${escapeHtml(id)}</p>`
  )

const UNAVAILABLE_PAGE = renderMessagePage(
  "加值功能暫時無法使用 / Isi Ulang Sementara Tidak Tersedia",
  "加值功能目前暫時無法使用，請稍後再試。您現有的額度不受影響，也沒有任何扣款。",
  "Fitur isi ulang untuk sementara belum bisa digunakan, silakan coba lagi nanti. Kuota Anda saat ini tidak berubah dan tidak ada uang yang terpotong."
)
// 推廣期付費入口關閉時的結帳頁（Issue #89）。與 UNAVAILABLE_PAGE 分開是因為兩者要講的事情不同：
// 那張是「系統暫時故障，等一下再試」，這張是「現在免費，本來就不需要付錢」，不該叫使用者稍後重試。
const PAYMENTS_DISABLED_PAGE = renderMessagePage(
  "推廣期免費使用中 / Masa Promosi Gratis",
  "目前為推廣期，翻譯功能免費使用，尚未開放購買用量包，您不需要付任何費用。推廣期每月提供 300 units 免費額度，每月初自動重置；推廣期結束後會調回每月 100 units，屆時才會開放加值。請返回 LINE 繼續使用翻譯。",
  "Saat ini masa promosi: penerjemahan gratis dan pembelian kuota belum dibuka, jadi Anda tidak perlu membayar apa pun. Kuota gratis masa promosi 300 unit per bulan dan direset setiap awal bulan; setelah masa promosi berakhir kuota menjadi 100 unit per bulan dan isi ulang akan dibuka. Silakan kembali ke LINE untuk melanjutkan."
)
const INVALID_TENANT_PAGE = renderMessagePage(
  "無法辨識帳號 / Akun tidak dikenali",
  "無法辨識您的 LINE 帳號，請從 LINE 內的加值連結重新開啟。",
  "Akun LINE tidak dikenali, silakan buka kembali tautan isi ulang dari LINE."
)
// 加值連結簽章不對（缺欄位、被竄改）時的頁面。不區分「缺少」與「被改過」：對使用者都是同一個解法（回 LINE 重拿），
// 對試探的人也不該透露是哪一個欄位不對。
const INVALID_LINK_PAGE = renderMessagePage(
  "加值連結無法使用 / Tautan Isi Ulang Tidak Valid",
  "這個加值連結無法使用。請回到 LINE 輸入「/加值」取得新的連結。這次沒有建立訂單，也沒有扣款。",
  'Tautan isi ulang ini tidak bisa digunakan. Silakan kembali ke LINE dan ketik "isi ulang" untuk mendapatkan tautan baru. Tidak ada pesanan yang dibuat dan tidak ada uang yang terpotong.'
)
// 過期和無效分開講：過期是正常使用者最常遇到的情況（卡片放久了才點），要讓他知道不是帳號出問題。
const EXPIRED_LINK_PAGE = renderMessagePage(
  "加值連結已過期 / Tautan Isi Ulang Kedaluwarsa",
  `為了保護您的帳號，加值連結只在 ${CHECKOUT_LINK_TTL_SECONDS / 60} 分鐘內有效。請回到 LINE 重新輸入「/加值」取得新的連結。這次沒有建立訂單，也沒有扣款。`,
  `Demi keamanan akun Anda, tautan isi ulang hanya berlaku ${CHECKOUT_LINK_TTL_SECONDS / 60} menit. Silakan kembali ke LINE dan ketik "isi ulang" untuk mendapatkan tautan baru. Tidak ada pesanan yang dibuat dan tidak ada uang yang terpotong.`
)
const UNKNOWN_PRODUCT_PAGE = renderMessagePage(
  "找不到用量包 / Paket tidak ditemukan",
  "找不到這個用量包，請回到加值頁重新選擇。",
  "Paket kuota tidak ditemukan, silakan pilih kembali di halaman isi ulang."
)
const ORDER_FAILED_PAGE = renderMessagePage(
  "暫時無法加值 / Isi Ulang Belum Berhasil",
  "很抱歉，系統暫時忙碌，這次沒有進入付款，也沒有扣款。請稍後再試一次。",
  "Maaf, sistem sedang sibuk. Pembayaran belum dilakukan dan tidak ada uang yang terpotong. Silakan coba lagi nanti."
)

// 結帳頁一律先講清楚月加值上限與剩餘額度（Issue #117）：使用者在選包之前就知道能買多少，
// 而不是點下去才被擋。金額都是伺服器端算出的整數，直接放進 HTML 不需要跳脫。
const renderCapNotice = (usage: MonthlyTopUpUsage, remaining: number): string => {
  const heldNotice =
    usage.heldAmount > 0
      ? `<p class="muted">有一筆剛建立、還沒完成的付款（NT$${usage.heldAmount}）先保留了額度；如果沒有付款，約 ${PENDING_ORDER_HOLD_MINUTES} 分鐘後會自動釋出。<br>Ada pembayaran yang baru dibuat dan belum selesai (NT$${usage.heldAmount}), jadi batasnya ditahan sementara. Jika tidak dibayar, akan dilepas otomatis sekitar ${PENDING_ORDER_HOLD_MINUTES} menit lagi.</p>`
      : ""
  return `<p>每戶每月加值上限 NT$${MONTHLY_TOP_UP_CAP_TWD}（台北時間每月 1 日重新計算），本月還可以加值 <strong>NT$${remaining}</strong>。<br>Batas isi ulang NT$${MONTHLY_TOP_UP_CAP_TWD} per bulan per akun (dihitung ulang setiap tanggal 1, waktu Taipei). Bulan ini masih bisa isi ulang <strong>NT$${remaining}</strong>.</p>
        ${heldNotice}`
}

// 目錄有商品、但剩餘額度一包都放不下時顯示。已付金額真的到頂，才講「已達上限、幾號可以再買」；
// 被未完成付款暫時佔住的情況，上面的保留說明已經講了多久會釋出，這裡不能說成整個月都不能買。
const renderNoAffordablePack = (usage: MonthlyTopUpUsage, remaining: number, now: Date): string => {
  const reset = getNextTopUpResetLabel(now)
  if (usage.settledAmount >= MONTHLY_TOP_UP_CAP_TWD) {
    return `<p>本月加值已達上限 NT$${MONTHLY_TOP_UP_CAP_TWD}，${reset.zh}起可以再加值。您現有的額度不受影響，可以繼續使用翻譯。<br>Isi ulang bulan ini sudah mencapai batas NT$${MONTHLY_TOP_UP_CAP_TWD}. Anda bisa isi ulang lagi mulai ${reset.id}. Kuota Anda saat ini tidak berubah dan penerjemah tetap bisa digunakan.</p>`
  }
  // remaining 為 0 但還沒付滿，代表額度被未完成的付款佔住；講「NT$0 以內」沒有意義，改指向上方的保留說明。
  if (remaining === 0) {
    return "<p>目前沒有可以購買的用量包，請參考上方保留額度的說明。<br>Saat ini belum ada paket yang bisa dibeli, lihat penjelasan batas yang ditahan di atas.</p>"
  }
  return `<p>目前沒有 NT$${remaining} 以內可以購買的用量包。<br>Saat ini tidak ada paket yang bisa dibeli dengan sisa batas NT$${remaining}.</p>`
}

const renderProductPage = (
  link: CheckoutLinkParams,
  products: PrepaidProduct[],
  usage: MonthlyTopUpUsage,
  now: Date
): string => {
  const remaining = getRemainingTopUpAmount(usage)
  // 放不進剩餘額度的包直接不列，不做成「灰掉的按鈕」：少一個會被擋的表單，也少一種要測的狀態。
  // 真正的防線仍在建單那句 SQL，這裡只是讓使用者不要白點。
  const affordable = products.filter((product) => product.amount <= remaining)
  const emptyState =
    products.length === 0
      ? "<p>目前沒有可購買的用量包。<br>Saat ini tidak ada paket yang tersedia.</p>"
      : renderNoAffordablePack(usage, remaining, now)
  const items = affordable
    .map(
      (product) => `
        <form class="pack" method="POST" action="/payment/checkout">
          <strong>${escapeHtml(product.name)}</strong>
          <div class="muted">NT$${product.amount} ・ ${product.units} units</div>
          <input type="hidden" name="tenantId" value="${escapeHtml(link.tenantId)}">
          <input type="hidden" name="exp" value="${escapeHtml(link.exp)}">
          <input type="hidden" name="sig" value="${escapeHtml(link.sig)}">
          <input type="hidden" name="productId" value="${escapeHtml(product.id)}">
          <button type="submit">購買 / Beli</button>
        </form>`
    )
    .join("")

  return renderPage(
    "加值用量 / Isi ulang kuota",
    `<h1>加值用量</h1>
        <p class="muted">Isi ulang kuota</p>
        <p>預付用量包，沒有自動續訂。<br>Paket kuota prabayar, tanpa perpanjangan otomatis.</p>
        ${renderCapNotice(usage, remaining)}
        ${items || emptyState}`
  )
}

// POST 建單被上限擋下時的說明頁。usage 讀不到（null）時照樣擋、只是不顯示剩多少：上限已經在建單那句 SQL 生效了。
// 剩餘額度為 0 時不叫人「選擇其他用量包」：沒有任何包買得下，只會讓人白跑一趟。
const renderCapReachedPage = (usage: MonthlyTopUpUsage | null, now: Date): string => {
  const reset = getNextTopUpResetLabel(now)
  const remaining = usage ? getRemainingTopUpAmount(usage) : null
  const nextStepZh =
    remaining === null
      ? `請回到 LINE 重新開啟加值頁查看本月還能加值多少，或在 ${reset.zh}起再加值。`
      : remaining > 0
        ? `本月還可以加值 NT$${remaining}，請回到 LINE 重新開啟加值頁選擇其他用量包，或在 ${reset.zh}起再加值。`
        : `請在 ${reset.zh}起再加值。`
  const nextStepId =
    remaining === null
      ? `Silakan buka kembali halaman isi ulang dari LINE untuk melihat sisa batas bulan ini, atau isi ulang lagi mulai ${reset.id}. `
      : remaining > 0
        ? `Bulan ini masih bisa isi ulang NT$${remaining}. Silakan buka kembali halaman isi ulang dari LINE untuk memilih paket lain, atau isi ulang lagi mulai ${reset.id}. `
        : `Silakan isi ulang lagi mulai ${reset.id}. `
  return renderMessagePage(
    "超過本月加值上限 / Melebihi Batas Isi Ulang",
    `這個用量包會超過每戶每月 NT$${MONTHLY_TOP_UP_CAP_TWD} 的加值上限（台北時間每月 1 日重新計算）。` +
      nextStepZh +
      `如果剛剛有付款還沒完成，約 ${PENDING_ORDER_HOLD_MINUTES} 分鐘後會釋出保留的額度。這次沒有建立訂單，也沒有扣款。`,
    `Paket ini melebihi batas isi ulang NT$${MONTHLY_TOP_UP_CAP_TWD} per bulan per akun (dihitung ulang setiap tanggal 1, waktu Taipei). ` +
      nextStepId +
      `Jika ada pembayaran yang belum selesai, batasnya akan dilepas sekitar ${PENDING_ORDER_HOLD_MINUTES} menit lagi. Tidak ada pesanan yang dibuat dan tidak ada uang yang terpotong.`
  )
}

// 自動提交表單，無縫跳轉至藍新刷卡頁；TradeInfo／TradeSha 是我們自己算出的 hex，MerchantID 來自設定。
const renderGatewayForm = (
  gatewayUrl: string,
  trade: NewebPayTradeParams,
  scriptNonce: string
): string => `<!DOCTYPE html>
<html lang="zh-Hant">
  <head>
    <meta charset="utf-8">
    <title>正在前往藍新金流付款頁面 / Menuju halaman pembayaran</title>
  </head>
  <body>
    <p>正在前往藍新金流安全付款頁面，請稍候...<br>Sedang menuju halaman pembayaran aman, mohon tunggu...</p>
    <form id="newebpay-form" method="POST" action="${escapeHtml(gatewayUrl)}">
      <input type="hidden" name="MerchantID" value="${escapeHtml(trade.MerchantID)}" />
      <input type="hidden" name="TradeInfo" value="${escapeHtml(trade.TradeInfo)}" />
      <input type="hidden" name="TradeSha" value="${escapeHtml(trade.TradeSha)}" />
      <input type="hidden" name="Version" value="${escapeHtml(trade.Version)}" />
    </form>
    <script nonce="${scriptNonce}">document.getElementById('newebpay-form').submit();</script>
  </body>
</html>`

const renderReturnPage = (state: ReturnPageState, units?: number): string => {
  const copy = RETURN_PAGE_COPY[state]
  const unitsLine =
    state === "paid" && units !== undefined ? `<p><strong>+${units} units</strong></p>` : ""
  return renderPage(
    copy.title,
    `<h1 style="color:${copy.color};">${escapeHtml(copy.title)}</h1>
        <p>${escapeHtml(copy.zh)}</p>
        ${unitsLine}
        <p>請返回 LINE 聊天室繼續使用。</p>
        <hr>
        <p class="muted">${escapeHtml(copy.id)}<br>Silakan kembali ke LINE.</p>`
  )
}

// GET／POST 共用的簽章驗證閘門：只要密鑰未設定就 fail-closed 回 503，簽章過期或無效回 403，
// 確保未經驗證的請求完全碰不到 D1 的 tenants 與 prepaid_orders。
const rejectUnverifiedCheckout = async (
  params: { tenantId: string | null; exp: string | null; sig: string | null },
  env: Env
): Promise<
  { ok: true; link: CheckoutLinkParams } | { ok: false; html: string; status: 400 | 403 | 503 }
> => {
  const secret = getCheckoutLinkSecret(env)
  if (!secret) {
    safeLog({ type: "payment_checkout_link_secret_missing" })
    return { ok: false, html: UNAVAILABLE_PAGE, status: 503 }
  }
  const verdict: CheckoutLinkVerdict = await verifyCheckoutLink(params, secret)
  if (verdict === "expired") {
    safeLog({ type: "payment_checkout_link_expired" })
    return { ok: false, html: EXPIRED_LINK_PAGE, status: 403 }
  }
  if (verdict !== "valid") {
    safeLog({ type: "payment_checkout_link_invalid", detail: verdict })
    return { ok: false, html: INVALID_LINK_PAGE, status: 403 }
  }
  const tenantId = params.tenantId ?? ""
  if (!LINE_TENANT_ID_PATTERN.test(tenantId)) {
    return { ok: false, html: INVALID_TENANT_PAGE, status: 400 }
  }
  return {
    ok: true,
    link: { tenantId, exp: params.exp!, sig: params.sig! }
  }
}

// 加值頁：只列出伺服器端目錄裡 active 的用量包，表單只帶 productId 與已簽章的連結欄位，沒有任何金額欄位可以改。
paymentRoute.get("/payment/checkout", async (c) => {
  // 旗標檢查排在簽章／tenantId 驗證之前：付費入口關閉時連「這個連結有沒有效」都不必回答，
  // 也讓這條路徑完全不碰 D1 與藍新設定。
  if (!isPaymentsEnabled(c.env)) {
    safeLog({ type: "payment_checkout_disabled" })
    return c.html(PAYMENTS_DISABLED_PAGE, 503)
  }

  if (!c.env.DB || !isGatewayConfigured(c.env)) {
    safeLog({ type: "payment_checkout_unavailable" })
    return c.html(UNAVAILABLE_PAGE, 503)
  }

  const verified = await rejectUnverifiedCheckout(
    {
      tenantId: c.req.query("tenantId") ?? null,
      exp: c.req.query("exp") ?? null,
      sig: c.req.query("sig") ?? null
    },
    c.env
  )
  if (!verified.ok) return c.html(verified.html, verified.status)

  try {
    // 讀不到本月加值金額就整頁回 503，而不是當作 0 列出全部商品：
    // 建單時仍會擋，但「列給你看、點了又被擋」比直接說暫時無法加值更讓人困惑。
    const now = new Date()
    const [products, usage] = await Promise.all([
      listActiveProducts(c.env.DB),
      getMonthlyTopUpUsage(c.env.DB, verified.link.tenantId, getTopUpCapWindow(now))
    ])
    return c.html(renderProductPage(verified.link, products, usage, now))
  } catch {
    safeLog({ type: "payment_catalog_read_failed" })
    return c.html(UNAVAILABLE_PAGE, 503)
  }
})

// 建單並產生藍新付款表單。順序很重要：先在 D1 建好訂單，再產生可付款的表單；
// 建單失敗就不給表單，否則使用者付了錢，callback 卻找不到訂單可入帳，變成無法對帳的孤兒交易。
paymentRoute.post("/payment/checkout", async (c) => {
  // 建單之前先擋：這是「不得建立訂單」真正生效的地方，GET 那道只是不給表單。
  if (!isPaymentsEnabled(c.env)) {
    safeLog({ type: "payment_checkout_disabled" })
    return c.html(PAYMENTS_DISABLED_PAGE, 503)
  }

  if (!c.env.DB || !isGatewayConfigured(c.env)) {
    safeLog({ type: "payment_checkout_unavailable" })
    return c.html(UNAVAILABLE_PAGE, 503)
  }

  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
  const verified = await rejectUnverifiedCheckout(
    {
      tenantId: readField(body, "tenantId") ?? c.req.query("tenantId") ?? null,
      exp: readField(body, "exp") ?? c.req.query("exp") ?? null,
      sig: readField(body, "sig") ?? c.req.query("sig") ?? null
    },
    c.env
  )
  if (!verified.ok) return c.html(verified.html, verified.status)
  const { tenantId } = verified.link

  const productId = readField(body, "productId") ?? c.req.query("productId") ?? ""
  // 刻意不讀 body 的 amount／units：就算前端多送了也會被忽略，價格只由 products 目錄決定。

  let product: PrepaidProduct | null
  try {
    product = await getActiveProduct(c.env.DB, productId)
  } catch {
    safeLog({ type: "payment_catalog_read_failed" })
    return c.html(UNAVAILABLE_PAGE, 503)
  }
  if (!product) {
    safeLog({ type: "payment_checkout_unknown_product" })
    return c.html(UNKNOWN_PRODUCT_PAGE, 400)
  }

  // 部署設定缺少或誤設 PUBLIC_APP_ORIGIN 時 fail-closed，而且必須在 createPrepaidOrder 之前檢查，
  // 否則即使最後回 503 仍會留下 pending 訂單、白白佔住租戶 NT$50 月上限 30 分鐘。
  // 僅允許本機測試 loopback 退回請求 origin，避免代理或異常主機標頭把回呼導向非預期網址。
  const requestUrl = new URL(c.req.url)
  const isLocalLoopback = requestUrl.hostname === "localhost" || requestUrl.hostname === "127.0.0.1"
  const origin = getPublicAppOrigin(c.env) ?? (isLocalLoopback ? requestUrl.origin : null)
  if (!origin) {
    safeLog({ type: "payment_public_origin_missing" })
    return c.html(UNAVAILABLE_PAGE, 503)
  }

  // 在建單前先驗證金流跳轉網址，避免誤設非 https（非本機請求亦拒絕 loopback http:）或帶 userinfo 的網址時，
  // CSP form-action 濾掉該 origin 導致瀏覽器擋下自動提交，卻已留下 pending 訂單佔住月上限。
  const gatewayUrl = (c.env.NEWEBPAY_PAY_GATEWAY_URL ?? DEFAULT_GATEWAY_URL).trim()
  if (!extractSafeOrigin(gatewayUrl, { allowLoopbackHttp: isLocalLoopback })) {
    safeLog({ type: "payment_gateway_url_invalid" })
    return c.html(UNAVAILABLE_PAGE, 503)
  }

  const orderId = generateOrderId()
  // 同一個 now 算上限範圍與說明頁的重置日期，避免剛好跨過午夜時兩邊講的是不同月份。
  const now = new Date()
  const capWindow = getTopUpCapWindow(now)
  let outcome: CreatePrepaidOrderOutcome
  try {
    outcome = await createPrepaidOrder(c.env.DB, {
      orderId,
      tenantId,
      productId: product.id,
      amount: product.amount,
      units: product.units,
      periodStart: getCurrentPeriodStart(),
      capWindow
    })
  } catch {
    safeLog({ type: "payment_order_create_failed", detail: orderId })
    return c.html(ORDER_FAILED_PAGE, 500)
  }

  // 超過月加值上限（Issue #117）：沒有建單，所以絕對不能產生付款表單，否則就是一筆無單可對帳的付款。
  // log 不記 tenantId，跟其他付款 log 一樣只記事件類型。
  if (outcome === "monthly_cap_reached") {
    safeLog({ type: "payment_checkout_monthly_cap_reached" })
    const usage = await getMonthlyTopUpUsage(c.env.DB, tenantId, capWindow).catch(() => null)
    return c.html(renderCapReachedPage(usage, now), 409)
  }

  const trade = await createNewebPayTrade(
    {
      orderId,
      tenantId,
      amount: product.amount,
      itemDesc: `照護翻譯預付用量包 ${product.units} units`,
      clientBackUrl: `${origin}/payment/return?orderId=${encodeURIComponent(orderId)}`
    },
    c.env,
    origin
  )

  safeLog({ type: "payment_checkout_created", detail: orderId })
  const scriptNonce = generateCspNonce()
  return c.html(renderGatewayForm(gatewayUrl, trade, scriptNonce), 200, {
    "Content-Security-Policy": buildPaymentHtmlCsp({
      scriptNonce,
      formActionOrigins: [gatewayUrl],
      allowLoopbackHttp: isLocalLoopback
    })
  })
})

// checkQuota 的 KV 快取存著 availableUnits，最長 24 小時；不清掉的話剛加值的人還會被舊餘額擋住。
const evictQuotaCache = async (tenantId: string, env: Env): Promise<void> => {
  if (!env.BOT_KV) return
  try {
    await env.BOT_KV.delete(`quota:${tenantId}`)
  } catch {
    safeLog({ type: "payment_quota_cache_evict_failed" })
  }
}

const buildTopUpMessage = (units: number, capReminder: string | null): string =>
  `✅ 加值成功！已為您加上 +${units} units，可以繼續使用翻譯了。\n想查看剩餘額度，輸入 /用量 即可。\n\n` +
  `Pembayaran berhasil! Kuota Anda bertambah +${units} unit, silakan lanjut menggunakan penerjemah.\n` +
  `Untuk melihat sisa kuota, ketik kuota.` +
  (capReminder ? `\n\n${capReminder}` : "")

// 月加值上限的 80%／100% 提醒（Issue #117）。只在達門檻時附上，平常不讓推播變長；
// 刻意搭在本來就要發的加值成功推播上，而不是另發一則：LINE push 可能計入訊息方案費用。
// 門檻與「還可以再加值」都只看「已收到錢」的金額：還沒付完的 pending 可能根本不會付，
// 算進去會出現「已加值 NT$40、還可以再加值 NT$0」這種自相矛盾的提醒。
const buildTopUpCapReminder = (usage: MonthlyTopUpUsage, now: Date): string | null => {
  if (usage.settledAmount >= MONTHLY_TOP_UP_CAP_TWD) {
    const reset = getNextTopUpResetLabel(now)
    return (
      `📌 本月加值已達上限 NT$${MONTHLY_TOP_UP_CAP_TWD}，${reset.zh}（台北時間）起可以再加值。\n` +
      `Batas isi ulang bulan ini (NT$${MONTHLY_TOP_UP_CAP_TWD}) sudah tercapai. Isi ulang bisa dilakukan lagi mulai ${reset.id} (waktu Taipei).`
    )
  }
  if (usage.settledAmount >= MONTHLY_TOP_UP_CAP_TWD * TOP_UP_CAP_WARNING_RATIO) {
    const remaining = MONTHLY_TOP_UP_CAP_TWD - usage.settledAmount
    return (
      `📌 本月已加值 NT$${usage.settledAmount}，每月上限 NT$${MONTHLY_TOP_UP_CAP_TWD}，還可以再加值 NT$${remaining}。\n` +
      `Bulan ini Anda sudah isi ulang NT$${usage.settledAmount} dari batas NT$${MONTHLY_TOP_UP_CAP_TWD} per bulan, masih bisa isi ulang NT$${remaining} lagi.`
    )
  }
  return null
}

// 入帳後的本月加總只拿來做提醒與超額告警，是錦上添花：查詢失敗回 null，
// 絕不能因為這一步讓已入帳的人收不到加值成功推播，或讓藍新收不到 1|OK。
const loadMonthlyTopUpUsage = async (
  tenantId: string,
  env: Env,
  now: Date
): Promise<MonthlyTopUpUsage | null> => {
  if (!env.DB) return null
  try {
    return await getMonthlyTopUpUsage(env.DB, tenantId, getTopUpCapWindow(now))
  } catch {
    safeLog({ type: "payment_cap_usage_read_failed" })
    return null
  }
}

// 入帳後本月已收款超過上限：錢已經收了，照常入帳，但要讓管理者知道，決定要不要人工退款。
// 會走到這裡的已知路徑是 ATM／超商代碼在保留時間後才繳費（見 TECHNICAL.md「已知缺口」），
// 沒有告警的話，這個缺口發生了也沒有人會發現。
const alertIfMonthlyCapExceeded = async (
  order: PrepaidOrder,
  usage: MonthlyTopUpUsage | null,
  env: Env
): Promise<void> => {
  if (!usage || usage.settledAmount <= MONTHLY_TOP_UP_CAP_TWD) return
  safeLog({ type: "payment_monthly_cap_exceeded", detail: order.id })
  await sendAlert(
    `本月加值 NT$${usage.settledAmount} 已超過每戶上限 NT$${MONTHLY_TOP_UP_CAP_TWD}（已照常入帳），請確認是否需要人工退款：${order.id}`,
    env
  )
}

// callback 與 /payment/return 刻意不跟著 PAYMENTS_ENABLED 關閉（Issue #89）：
// 旗標關上後不可能再有新訂單（兩道 checkout 都擋住了），這兩條路徑只剩下「旗標關閉前就已經建立的 pending 單」會走到。
// 把 callback 一起關掉的話，那些單會變成使用者付了錢卻永遠不入帳的孤兒交易，而且藍新收不到 1|OK 會持續重送。
// 入帳本身沒有對外曝光付款頁的問題，因此留著消化既有 pending 單是比較安全的一側。

// 只在真的入帳那一次推播；重複 callback 走不到這裡，使用者不會收到第二封。推播失敗不影響已完成的入帳。
const notifyTopUp = async (
  order: PrepaidOrder,
  usage: MonthlyTopUpUsage | null,
  now: Date,
  env: Env
): Promise<void> => {
  const capReminder = usage ? buildTopUpCapReminder(usage, now) : null
  const sent = await pushMessage(
    order.tenantId,
    buildTopUpMessage(order.units, capReminder),
    env.LINE_CHANNEL_ACCESS_TOKEN
  )
  safeLog({ type: "payment_push_sent", status: sent ? 200 : 500 })
}

// 藍新 server-to-server 通知：這是唯一會加值的入口。回傳頁只顯示狀態，不入帳。
paymentRoute.post("/payment/callback", async (c) => {
  try {
    const hashKey = c.env.NEWEBPAY_HASH_KEY
    const hashIv = c.env.NEWEBPAY_HASH_IV
    if (!hashKey || !hashIv) {
      safeLog({ type: "payment_callback_unconfigured_keys" })
      return c.text("payment gateway unconfigured", 500)
    }

    const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
    const verified = await verifyNewebPayNotification(body, hashKey, hashIv)
    if (!verified.ok) {
      // 沒驗過章的通知一律不碰資料庫；回 400 讓藍新後台看得出通知沒被接受。
      const invalidSha = verified.reason === "invalid_sha"
      safeLog({ type: invalidSha ? "payment_callback_invalid_sha" : "payment_callback_unreadable" })
      return c.text(invalidSha ? "invalid sha signature" : "invalid notification", 400)
    }
    const notification = verified.notification

    if (!c.env.DB) {
      safeLog({ type: "payment_callback_no_database" })
      return c.text("payment storage unconfigured", 500)
    }
    if (!notification.merchantOrderNo) {
      safeLog({ type: "payment_callback_missing_order" })
      return c.text("0|MISSING_ORDER", 400)
    }

    const order = await getPrepaidOrder(c.env.DB, notification.merchantOrderNo)
    if (!order) {
      // 查無此單：可能是舊版訂閱流程或偽造的單號；沒有訂單就沒有可入帳的租戶與 units。
      safeLog({ type: "payment_callback_unknown_order", detail: notification.merchantOrderNo })
      return c.text("0|UNKNOWN_ORDER", 200)
    }

    if (notification.status !== "SUCCESS") {
      // 失敗、取消、逾時：只記狀態，不加值；已付清的單不會被晚到的失敗通知改回去。
      await markPrepaidOrderFailed(c.env.DB, order.id, notification.status)
      safeLog({ type: "payment_failed", detail: order.id })
      return c.text("0|FAILED", 200)
    }

    if (notification.amount !== order.amount) {
      // 驗過章仍金額不符，代表金鑰外洩或程式錯誤；寧可不入帳並告警，也不要照閘道說的數字加值。
      await markPrepaidOrderMismatch(c.env.DB, order.id, notification.tradeNo, notification.status)
      safeLog({ type: "payment_callback_amount_mismatch", detail: order.id })
      await sendAlert(`付款金額與訂單不符，未入帳，請人工對帳：${order.id}`, c.env)
      return c.text("0|AMOUNT_MISMATCH", 200)
    }

    if (!notification.tradeNo) {
      safeLog({ type: "payment_callback_missing_trade_no", detail: order.id })
      return c.text("0|MISSING_TRADE_NO", 400)
    }

    const outcome = await settlePrepaidOrder(c.env.DB, order, {
      gatewayTradeNo: notification.tradeNo,
      gatewayPaymentType: notification.paymentType
    })

    if (outcome === "trade_no_conflict") {
      safeLog({ type: "payment_callback_trade_no_conflict", detail: order.id })
      await sendAlert(`同一筆藍新交易被掛到第二張訂單，未入帳，請人工對帳：${order.id}`, c.env)
      return c.text("0|TRADE_NO_CONFLICT", 200)
    }
    if (outcome === "ledger_conflict") {
      safeLog({ type: "payment_callback_ledger_conflict", detail: order.id })
      await sendAlert(
        `訂單已標記付清但帳本早有同一筆 credit，未重複加值，請確認：${order.id}`,
        c.env
      )
      return c.text("1|OK", 200)
    }
    if (outcome === "already_settled") {
      // 藍新重送或人為重播：訂單早已入帳，回 OK 但什麼都不做，這就是冪等。
      safeLog({ type: "payment_callback_duplicate", detail: order.id })
      return c.text("1|OK", 200)
    }

    safeLog({ type: "payment_success", detail: order.id })
    await evictQuotaCache(order.tenantId, c.env)
    // 同一次查詢同時給超額告警與推播提醒用；sendAlert 與 loadMonthlyTopUpUsage 都不會拋錯，不影響 1|OK。
    const now = new Date()
    const usage = await loadMonthlyTopUpUsage(order.tenantId, c.env, now)
    await alertIfMonthlyCapExceeded(order, usage, c.env)
    await notifyTopUp(order, usage, now, c.env)
    return c.text("1|OK", 200)
  } catch {
    safeLog({ type: "payment_callback_error" })
    return c.text("error", 500)
  }
})

const stateFromOrder = (order: PrepaidOrder): ReturnPageState => {
  switch (order.status) {
    case "paid":
      return "paid"
    case "failed":
      return "failed"
    case "mismatch":
      // mismatch 是自動流程的終點、需要人工對帳，沒有「幾分鐘內自動完成」這回事，不能跟 pending 共用文案。
      return "mismatch"
    default:
      // pending 是 callback 還沒到，唯一還會自動變成功或失敗的狀態。
      return "pending"
  }
}

// 回傳頁只讀 D1 的訂單狀態決定顯示什麼；瀏覽器帶回來的結果不能拿來入帳，因為 callback 可能比使用者晚到、也可能根本沒到。
const resolveReturnState = async (
  env: Env,
  orderId: string | null,
  gatewaySucceeded: boolean | null
): Promise<{ state: ReturnPageState; units?: number }> => {
  if (env.DB && orderId) {
    try {
      const order = await getPrepaidOrder(env.DB, orderId)
      if (order) return { state: stateFromOrder(order), units: order.units }
    } catch {
      safeLog({ type: "payment_return_lookup_failed" })
    }
  }
  if (gatewaySucceeded === null) return { state: "unknown" }
  return { state: gatewaySucceeded ? "pending" : "failed" }
}

// 藍新 ReturnURL 是由使用者瀏覽器 POST 回來的，帶同一組 TradeInfo／TradeSha；驗章只是為了安全地讀出單號。
paymentRoute.post("/payment/return", async (c) => {
  const hashKey = c.env.NEWEBPAY_HASH_KEY
  const hashIv = c.env.NEWEBPAY_HASH_IV
  if (!hashKey || !hashIv) {
    safeLog({ type: "payment_return_unconfigured_keys" })
    return c.html(renderReturnPage("unknown"), 503)
  }

  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
  const verified = await verifyNewebPayNotification(body, hashKey, hashIv)
  if (!verified.ok) {
    safeLog({ type: "payment_return_invalid" })
    return c.html(renderReturnPage("unknown"), 400)
  }

  const { state, units } = await resolveReturnState(
    c.env,
    verified.notification.merchantOrderNo,
    verified.notification.status === "SUCCESS"
  )
  return c.html(renderReturnPage(state, units))
})

// ClientBackURL（付款頁「返回商店」）與使用者稍後重新整理都走這裡，用建單時放進網址的 orderId 查狀態。
paymentRoute.get("/payment/return", async (c) => {
  const orderId = c.req.query("orderId") ?? null
  const { state, units } = await resolveReturnState(c.env, orderId, null)
  return c.html(renderReturnPage(state, units))
})

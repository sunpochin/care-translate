<!--
檔案用途：說明預付用量包的藍新（NewebPay）結帳、冪等 callback 入帳與回傳頁設計，以及 staging／正式金流的設定邊界。
所在層：docs/payment，是 TECHNICAL.md「PAYG-4」段落的詳細版；產品價格假設見 docs/product/payg-pricing-mvp.md。
主要關聯：src/routes/payment.ts、src/routes/securityHeaders.ts、src/payment/newebpay.ts、src/db/orders.ts、src/db/products.ts、src/db/schema.sql 與 test/routes/payment.test.ts。
-->

# 預付用量包付款與冪等 callback（Issue #35）

狀態：已接上 staging 可用的預付用量包結帳流程；**尚未啟用正式收款**，預設仍指向藍新測試環境。

## 目標

把舊的「NT$50／月、付款後直接升級 Pro」改成伺服器端決定的預付用量包：使用者只選商品，
金額與 units 由後端目錄決定；付款成功只經過驗過章的 server-to-server callback 入帳，而且同一張訂單只入帳一次。
第一版不做自動續扣（原因見 [docs/product/payg-pricing-mvp.md](../product/payg-pricing-mvp.md)）。

## 資料流

```
LINE 使用者（在群組或私訊傳送 `/加值` 或 `/線上付款`，由 bot 以 `CHECKOUT_LINK_SECRET` 簽發 60 分鐘有效連結）
  └─ GET  /payment/checkout?tenantId=<LINE id>&exp=<unix>&sig=<hmac>  先常數時間驗簽，通過才列出 products 裡 active 的用量包
       └─ POST /payment/checkout {tenantId, productId, exp, sig}
            ├─ 先常數時間驗簽（未設密鑰回 503、過期或缺簽／竄改回 403，不碰資料庫）
            ├─ 查 products（active = 1）取得 amount／units      ← 前端送來的 amount／units 一律忽略
            ├─ D1 batch：INSERT OR IGNORE tenants → 建 wallet → 條件式 INSERT prepaid_orders(pending)
            │     條件＝本月（台北時間）已計入金額 + 本次金額 <= NT$50（Issue #117）
            │     超過上限 → 寫入 0 列 → 回 409 雙語說明頁，不產生付款表單
            │     建單失敗 → 回 500，不產生付款表單（沒有可付款但無法對帳的孤兒交易）
            └─ 以 HashKey／HashIV 加密 TradeInfo，回自動提交表單跳轉藍新 MPG

藍新
  ├─ NotifyURL  POST /payment/callback   ← 唯一會加值的入口
  │     驗 TradeSha → 解密 → 查 prepaid_orders → 失敗記 failed／金額不符記 mismatch／成功才 settle
  │     settle 成功 → 清 KV quota 快取 → LINE push「加值成功」（只在真的入帳那一次）
  ├─ ReturnURL  POST /payment/return     ← 瀏覽器帶回同一組 TradeInfo；驗章後只讀 D1 狀態決定顯示
  └─ ClientBackURL GET /payment/return?orderId=… ← 「返回商店」按鈕；同樣只讀 D1
```

## 安全邊界與對應實作

| Issue 要求                                               | 實作                                                                                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 結帳連結必須由 bot 簽發，防止竄改 `tenantId` 跨戶建單    | `/加值`、`/線上付款` 以獨立 secret `CHECKOUT_LINK_SECRET` 簽出帶 `exp`（60 分鐘）與 `sig`（HMAC-SHA256）的連結；`GET`／`POST /payment/checkout` 在碰 D1 前驗簽，未設密鑰 fail-closed 回 503、無效或過期回 403 |
| 前端只傳 product id，金額與 units 由後端查設定           | `POST /payment/checkout` 只讀 `tenantId`／`productId`；價格來自 D1 `products`，測試「竄改 amount／units」確認 TradeInfo 裡的 `Amt` 仍是目錄價                                                            |
| callback 驗證 TradeSha 後才更新訂單                      | `verifyNewebPayNotification()` 先以常數時間比對壓碼，失敗回 400，不碰資料庫                                                                                                                              |
| 同一 gateway trade number 或 order callback 只能入帳一次 | `settlePrepaidOrder()` 單一 D1 batch：`UPDATE … WHERE status IN ('pending','failed')` 改到 0 列就不寫帳本；`credit_ledger.idempotency_key = order:<id>` UNIQUE；`prepaid_orders.gateway_trade_no` UNIQUE |
| 付款失敗、取消、逾時不加值                               | 非 `SUCCESS` 只把 pending 標成 `failed`，不進 settle；已 paid 的單不會被晚到的失敗通知改回去                                                                                                             |
| 不在資料庫保存信用卡卡號                                 | adapter 只回傳 status／單號／TradeNo／Amt／PaymentType，`Card6No`／`Card4No`／IP／授權碼在 adapter 層就丟掉；測試檢查訂單列裡找不到這些值                                                                |
| checkout 建單失敗不可產生可付款但無法對帳的孤兒流程      | 先建單再產生表單；建單 throw 就回 500 雙語頁，測試以會 reject 的假 D1 驗證                                                                                                                               |
| 每戶每月加值上限 NT$50（Issue #117）                     | 上限檢查與建單是同一句 `INSERT … SELECT … WHERE`；台北時間月界線，算 `paid`／`mismatch` 與 30 分鐘內的 `pending`；付款頁帶 `TradeLimit=900` 讓它在保留時間內過期；GET 結帳頁只列放得下的包；callback 不擋（錢收了就入帳），但入帳後超過上限會 `sendAlert`。細節見 `TECHNICAL.md`「每戶每月加值上限 NT$50（Issue #117）」 |
| 金流跳轉網址驗證與付款頁 CSP（Refs #22）                  | `POST /payment/checkout` 在 `generateOrderId()`／`createPrepaidOrder()` 前先以 `extractSafeOrigin()` 驗證 `NEWEBPAY_PAY_GATEWAY_URL`（只允許不含 userinfo 的 `https:`；僅當請求本身來自本機 loopback 時例外允許 `http://127.0.0.1` 與 `http://localhost`；空值／無效／含 userinfo／非本機請求之 `http:` 一律 fail-closed 回 `503` 並只記 `payment_gateway_url_invalid`，避免留下佔住月上限的 `pending` 訂單）。全站由 `securityHeadersMiddleware` 統一補齊安全標頭；所有付款 HTML 預設套用 `script-src 'none'`，僅藍新自動提交表單頁使用單次 128-bit 隨機 base64 nonce（`script-src 'nonce-<nonce>'`）並將已驗證的 gateway origin 加入 `form-action 'self' <origin>` |

金額不符（驗過章仍 `Amt ≠ orders.amount`）代表金鑰外洩或程式錯誤，不入帳、標成 `mismatch`、保留 TradeNo 供人工退款，並透過 `sendAlert` 通知管理者。

## 資料表

- `products`：以 `INSERT OR IGNORE` 種入 `pack_100`（NT$10／100 units）、`pack_500`（NT$30／500）、`pack_1000`（NT$50／1,000）。
  停售用 `UPDATE products SET active = 0`，不要 DELETE：D1 預設強制外鍵，`credit_ledger` 與 `prepaid_orders` 都指向它。
- `prepaid_orders`：`id`（藍新 MerchantOrderNo，30 字內英數底線）、`tenant_id`、`product_id`、建單時快照的 `amount`／`units`、
  `status`（`pending`／`paid`／`failed`／`mismatch`）、`gateway_trade_no`（UNIQUE）、`gateway_payment_type`、`gateway_status`、`paid_at`。
- `credit_ledger`：入帳一筆 `kind = 'credit'`，`idempotency_key = order:<orderId>`，`product_id` 指向購買的包。
- `wallets.available_units`：與帳本同一個交易內加上 units。

舊的 `orders` 表保留不動，也不再寫入；新表獨立建立是因為 SQLite 沒有 `ADD COLUMN IF NOT EXISTS`，
沿用單一可重複執行的 `schema.sql` 才能在全新與既有資料庫都套用（#40 的原則）。

### 訂單狀態機

```
pending ──SUCCESS 且金額相符──▶ paid（終態；重複 callback 回 1|OK 但不再入帳）
pending ──非 SUCCESS──────────▶ failed ──之後驗過章的 SUCCESS──▶ paid
pending / failed ──金額不符───▶ mismatch（自動流程終態，人工對帳）
```

## callback 回應與 log

| 情況                 | HTTP | body                    | log type                                     |
| -------------------- | ---- | ----------------------- | -------------------------------------------- |
| 壓碼錯誤             | 400  | `invalid sha signature` | `payment_callback_invalid_sha`               |
| 解不開或不是 JSON    | 400  | `invalid notification`  | `payment_callback_unreadable`                |
| 查無訂單             | 200  | `0\|UNKNOWN_ORDER`      | `payment_callback_unknown_order`             |
| 非 SUCCESS           | 200  | `0\|FAILED`             | `payment_failed`                             |
| 金額不符             | 200  | `0\|AMOUNT_MISMATCH`    | `payment_callback_amount_mismatch` + alert   |
| 第一次入帳           | 200  | `1\|OK`                 | `payment_success`、`payment_push_sent`       |
| 重複 callback        | 200  | `1\|OK`                 | `payment_callback_duplicate`                 |
| TradeNo 已掛在別張單 | 200  | `0\|TRADE_NO_CONFLICT`  | `payment_callback_trade_no_conflict` + alert |
| 入帳後本月超過上限   | 200  | `1\|OK`                 | `payment_success`、`payment_monthly_cap_exceeded` + alert（照常入帳，Issue #117） |

log 只記訂單號與狀態，不記解密後的通知內容。

## 回傳頁顯示規則

回傳頁絕不入帳。POST（ReturnURL）驗章後、GET（ClientBackURL）用 `orderId`，都只依 D1 的訂單狀態顯示：

| D1 狀態            | 顯示                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `paid`             | 加值成功！額度已經加到您的帳號（+units）／ Pembayaran berhasil! Kuota sudah masuk ke akun Anda               |
| `pending`          | 付款確認中，通常幾分鐘內完成、會用 LINE 通知，請勿重複付款 ／ Pembayaran sedang diproses                     |
| `mismatch`         | 需要人工確認，沒有自動處理結果，請透過 LINE／email 聯繫客服 ／ Perlu diperiksa langsung oleh petugas         |
| `failed`           | 付款未完成；已完成付款流程的話會在確認後自動加值，不需要重付 ／ Pembayaran belum berhasil                    |
| 查無訂單或驗章失敗 | 我們暫時查不到這筆付款的結果，可回 LINE 輸入「/用量」確認 ／ Kami belum bisa memastikan hasil pembayaran ini |

`mismatch` 是自動流程的終點（閘道回傳金額與訂單不符），不會自動轉為 `paid` 也不會自動通知使用者，回傳頁文案不能沿用 `pending` 的「幾分鐘內完成」說法，必須引導使用者走人工客服管道。

## staging gateway 設定

> ⚠️ **這份流程需先完成 staging 資料隔離才能照做。** `wrangler.jsonc.example` 的 `env.staging` 指向 placeholder（`<YOUR_STAGING_D1_DATABASE_ID>`／`<YOUR_STAGING_KV_NAMESPACE_ID>`），讓未填入真實 ID 的 `wrangler deploy --env staging` 直接失敗，避免誤寫**正式資料庫**。在使用者依 [`docs/ops/staging-data-isolation.md`](../ops/staging-data-isolation.md) 建好 staging 專屬的 D1／KV、填入未進版控的 `wrangler.jsonc`（或 GitHub Secrets）、成功重新部署，並完成該文件「步驟 5」的隔離驗證之前，付款流程只能用 `wrangler d1 execute --local` 或另開拋棄式 D1 驗證下面第 3、5 步（套 `schema.sql`、用測試卡跑完整付款流程）。完成隔離驗證後，這份流程才能直接對 staging 環境照做。

1. 向藍新申請**測試**商店（ccore），取得測試用 MerchantID／HashKey／HashIV。
2. 在 staging Worker（`wrangler secret put <NAME> --env staging`）設定 `NEWEBPAY_MERCHANT_ID`、`NEWEBPAY_HASH_KEY`、`NEWEBPAY_HASH_IV` 與獨立簽章密鑰 `CHECKOUT_LINK_SECRET`（例如 `openssl rand -base64 32`，須至少 32 bytes 且不可與 `LINE_CHANNEL_SECRET` 共用），並確認 staging 設定已開啟 `PAYMENTS_ENABLED="true"` 與純 HTTPS origin 的 `PUBLIC_APP_ORIGIN`（不可含路徑或 query）。`NEWEBPAY_PAY_GATEWAY_URL` 不設就是測試環境 `https://ccore.newebpay.com/MPG/mpg_gateway`；若自行指定，須為不含 userinfo 的 `https:` URL（僅當請求本身來自本機 loopback 時例外允許 `http://127.0.0.1`／`http://localhost`），否則會於建單前 fail-closed 回 `503`。未設定／過短 `CHECKOUT_LINK_SECRET` 或缺失／無效 `PUBLIC_APP_ORIGIN` 時，`/payment/checkout` 會 fail-closed 回 `503`（不建立訂單）、`/加值` 會推播告警並回暫停提示。
3. 對 staging 的 D1 執行一次 `src/db/schema.sql`（可重複執行），確認 `products` 已有三個用量包。
4. NotifyURL／ReturnURL／ClientBackURL 使用 `PUBLIC_APP_ORIGIN` 組成（`https://<staging worker>/payment/callback`）；非本機 loopback 未設或誤設時直接 fail-closed 回 `503`，不退回請求標頭推算。
5. 在 LINE 對 staging bot 傳送 `/加值`（或 `/線上付款`）取得帶簽章的結帳連結（`/payment/checkout?tenantId=<測試 LINE id>&exp=…&sig=…`，有效 60 分鐘；直接手打未簽章的 `/payment/checkout?tenantId=…` 會回 `403`），點開連結並用藍新測試卡號付款，再用 `/用量` 或 D1 查 `wallets`、`credit_ledger` 對帳；重送同一筆 callback 應回 `1|OK` 且餘額不變。
6. `LINE_CHANNEL_ACCESS_TOKEN` 必須是 staging bot 的 token，付款成功的 push 才會送到測試帳號。

## 正式金流申請（本票不執行）

- 需以公司／個人名義向藍新申請正式特店，完成合約與固定交易費確認；#39 的 7 天匿名 token p95 校準與固定費確認是開正式收款的閘門。
- 正式環境要另外設 `NEWEBPAY_PAY_GATEWAY_URL=https://core.newebpay.com/MPG/mpg_gateway`，並換成正式特店的三組金鑰；程式碼不需要改。
- 正式 D1 也要重跑一次 `schema.sql` 才會有 `products` 種子與 `prepaid_orders`。
- 上線前再決定 NT$10 小包是否保留（固定費不划算就 `UPDATE products SET active = 0 WHERE id = 'pack_100'`）。

## 尚未包含（follow-up）

- ~~每租戶月消費上限（NT$50，#34）~~：已由 #117 實作（見上方「安全邊界與對應實作」表格）。餘額提醒、LINE 內的購買入口文案與 `/用量` 顯示 units 已由 #38 完成。
- 退款流程：帳本已預留 `refund` kind，但沒有退款 API（手動記帳方式見 `TECHNICAL.md` 的「PAYG 退款、人工調整與部署 rollback（Issue #37）」一節）。
- 正式電子發票：第一版完全沒有串接發票（無論是隨機碼、手機條碼或會員載具），`prepaid_orders`／`credit_ledger` 也沒有任何發票相關欄位。要開始收真實款項前必須先確認**是否需要開立統一發票**（依稅籍身分與每月銷售額而定，不一定需要）以及需要時的串接方式，這件事跟 #39 的成本閘門一樣，是正式收款前的另一個前置事項。確認步驟與三種可能結果追蹤於 #118。
- 舊 `orders` 表與 Pro tier 升級邏輯的移除。

`/線上付款` 指令舊文案「NT$50／月」已在 #50 修掉：它現在跟 `/加值` 共用同一段邏輯（伺服器端 `products` 目錄 + `buildTopUpFlexContainer()`），不再自己組訊息，詳見 `TECHNICAL.md` 的「`/線上付款` 併入 `/加值` 邏輯，checkout base URL 明確設定（Issue #50）」一節。

## Rejected alternatives

- **ALTER 既有 `orders` 加欄位**：需要另一套 migration 追蹤機制才能在既有資料庫只跑一次；違背 #40「單一可重複執行 schema」的原則。
- **在回傳頁入帳**：瀏覽器帶回的結果可能比 callback 早、也可能被使用者重播；只信 server-to-server callback。
- **價格寫死在程式碼**：無法在不部署的情況下停售 NT$10 包；D1 `products` 的 `active` 就是為此設計。
- **訂單 UPDATE 與帳本寫入分成兩個 batch**：第一個 batch 成功、第二個失敗會留下「已付但沒加值」且重送也不會補的洞；改成單一交易。
- **用 `Math.random()` 產生訂單號**：回傳頁可用 `orderId` 查狀態，號碼改用 `crypto.getRandomValues`。
- **收到重複 callback 回 4xx**：藍新不會依回應碼重送，回 `1|OK` 只是誠實表示「這筆我們已處理」。

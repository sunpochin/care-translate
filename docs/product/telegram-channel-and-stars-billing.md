<!--
檔案用途：Telegram 通道與 Telegram Stars 收費的規劃書：可行性與費率查證、定價試算、租戶身分與通道抽象設計、Stars 付款狀態機對應既有帳本、分階段 Issue 與待拍板事項。
所在層：docs/product，與 payg-pricing-mvp.md（NT$ 定價與 units）、entitlement-model.md（訂閱權益）互補；本檔只談 Telegram 這條通道，不改藍新流程。
主要關聯：Epic #108 與 sub-issue #109–#112；實作時會碰到 src/routes/webhook.ts、src/webhook/*、src/auth/quota.ts、src/db/orders.ts、src/db/schema.sql 與 src/config/env.ts。
-->

# Telegram 通道與 Telegram Stars 收費規劃

狀態：規劃完成、**尚未實作**（2026-09-27）。原規劃對應工作項：Epic #108（#109 通道 MVP、#110 語音與照片、#111 Stars 預付用量包、#112 Stars 月訂閱）。

## 一句話結論

加 Telegram 通道**可以收費**，但只能用 Telegram Stars 收，不能把 Telegram 使用者導去藍新。開發者每 1 Star 淨收約 US$0.013（≈ NT$0.46），使用者在 App 內買 Stars 約 US$0.02／Star，所以走 App 內購買的有效抽成約 30–35%，比藍新的 2–3% 高一個量級；入帳是加密貨幣（TON），每筆要等 21 天、湊滿 1,000 Stars 才能提。技術上跟既有帳本可以接得很乾淨，真正的門檻是**稅務與定價要先拍板**。

<!-- ponytail: 這份文件的數字先講「怎麼算」再講「算出多少」，Telegram 改匯率時只要換一個常數重算，不要把結論當成常數抄進程式碼。 -->

## 1. 可行性與規則（查證結果）

來源分三級：【官方】Telegram 官方頁面（規劃環境的網路政策擋住 `core.telegram.org`、`telegram.org`、`fragment.com`，**無法直接讀取**，以下官方規則是由多個引用官方文件的次級來源交叉比對而來，開工前請依第 9 節清單親自對一次）、【次級】2026 年的開發者文章與計算器、【推算】本文件依假設算出的數字。

| 規則 | 內容 | 等級 |
| --- | --- | --- |
| 數位服務只能用 Stars | bot 賣數位商品／服務一律用 Telegram Stars（幣別代碼 `XTR`），`sendInvoice`／`createInvoiceLink` 的 `provider_token` 留空；第三方金流（Stripe 之類的 provider token）只能賣實體商品。**因此不能在 Telegram 對話裡貼藍新結帳連結賣 units。** | 官方（經次級來源引用） |
| 付款流程 | `sendInvoice` → 使用者按付款 → bot 收到 `pre_checkout_query`，**10 秒內**要用 `answerPreCheckoutQuery` 回 ok／拒絕，逾時交易取消 → 成功後 bot 收到帶 `successful_payment` 的 message，內含 `telegram_payment_charge_id`、`invoice_payload`、`total_amount`。 | 官方（經次級來源引用） |
| 價格欄位 | Stars 的 `prices` 必須只有一個項目；不支援小費。單張 invoice 上限文件沒寫死，次級來源說整體付款上限約等值 US$1–10,000；我們的包最多一百多 Stars，遠低於任何上限。 | 官方＋次級 |
| 退款 | `refundStarPayment(user_id, telegram_payment_charge_id)` 全額退，無罰金。bot **必須**回應 `/paysupport` 指令並處理付款問題；爭議由開發者負責，Telegram 不介入。 | 官方（經次級來源引用） |
| 訂閱 | `subscription_period` 目前只允許 `2592000`（30 天）；每期上限 10,000 Stars；續期由 Telegram 從使用者的 Stars 餘額自動扣，bot 每期收到一則新的 `successful_payment`（`is_recurring`、`is_first_recurring`、`subscription_expiration_date`）；bot 端可用 `editUserStarSubscription` 取消。 | 官方（經次級來源引用） |
| 對帳工具 | `getStarTransactions`（交易清單）、`getMyStarBalance`（bot 目前餘額，Bot API 9.1 起）。 | 官方（經次級來源引用） |
| Webhook 安全 | `setWebhook` 帶 `secret_token`，之後每個請求都帶 `X-Telegram-Bot-Api-Secret-Token` header；bot 用常數時間比對。這是 LINE `x-line-signature` 的對應物，但它是共享密鑰不是簽章。 | 官方（經次級來源引用） |
| 測試環境 | Telegram 有測試環境（`api.telegram.org/bot<token>/test/`），但**買不到測試用 Stars**（tdesktop issue #30037），完整付款迴圈只能真錢測、再用 `refundStarPayment` 退。 | 次級 |

## 2. 費率：使用者付多少、我們拿多少

假設：匯率 NT$35／US$（沿用 [payg-pricing-mvp.md](payg-pricing-mvp.md) 的內部假設）。

| 項目 | 數字 | 等級 |
| --- | --- | --- |
| 使用者 App 內購買（App Store／Google Play） | 100 Stars ≈ US$1.99 → 約 US$0.020／Star ≈ NT$0.70／Star | 次級（多來源一致） |
| 使用者走 Fragment／網頁購買 | 約 US$0.013–0.017／Star ≈ NT$0.46–0.60／Star（沒有商店抽成） | 次級 |
| 開發者每 Star 淨收 | Telegram 條款基準 **US$0.013／Star**（≈ NT$0.455）；2026-06 Fragment 換 TON 的市價約 US$0.014 | 次級（引用條款） |
| 有效抽成 | 使用者 App 內購買：1 − 0.013／0.020 ≈ **35%**（含 Apple／Google 抽成）；使用者走 Fragment 購買：約 0–10% | 推算 |
| 提領條件 | 每筆 Stars 收到後 **21 天**才可提；最低 **1,000 Stars**（≈ NT$455 淨收）；只能經 Fragment 換成 TON；Fragment 換匯另有約 5% 費用（單一次級來源，待確認） | 次級 |
| TON → TWD | 需要台灣交易所（次級來源指 BitoPro 有 TON／GRAM 交易對；MAX 未確認）＋ KYC ＋ 交易所手續費；TON 已更名 GRAM | 次級 |

### 跟藍新比

| 項目 | LINE ＋ 藍新（現況） | Telegram Stars |
| --- | --- | --- |
| 開始收費的前置 | 特店審核（#53，尚未通過）、電子發票串接未決 | 不需審核，BotFather 建 bot 即可；但稅務要先拍板 |
| 使用者付款方式 | 信用卡等，付 NT$ | App 內買 Stars（Apple／Google 抽 30%）或 Fragment 用 TON 買 |
| 平台抽成 | 約 2–3% ＋ 固定費（合約未定，推估） | App 內購買約 35%；Fragment 購買約 10% 以內 |
| 入帳幣別與時程 | NT$ 撥款到銀行，依藍新週期 | Stars → 21 天後 → TON → 交易所 → NT$ |
| 退款 | 人工走藍新 | `refundStarPayment` 一個 API |
| 訂閱 | 藍新定期定額（未做） | 內建 30 天自動續訂 |
| 稅務 | 一般營業收入 | 加密貨幣所得；發票義務不明 |

<!-- ponytail: 抽成 35% 看起來很兇，但藍新那條現在根本還不能收錢；Stars 的價值是「今天就能開始收」，代價是拿到的是幣不是錢。 -->

## 3. 定價試算：既有用量包換算成 Stars

計算式：`Stars = ceil(目標淨收 NT$ ÷ 0.455)`，再進位到好記的數字。**每次 Telegram 調整匯率就重算一次**，數字放 D1 `product_prices`，改價用 `UPDATE`，不改程式。

### 方案 A：成本安全線（建議）

目標是每包淨收不低於現行 NT$ 價，這樣 Telegram 使用者不會比 LINE 使用者便宜，也不會在最壞成本情境（1 unit ≈ NT$0.05）虧錢。

| 商品 | units | LINE 價 | Stars | 淨收（≈ NT$） | 使用者 App 內付（≈ NT$） | 使用者 Fragment 付（≈ NT$） | 最壞成本（NT$） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pack_100 | 100 | 10 | **25** | 11.4 | 17.5 | 12.5 | 5 |
| pack_500 | 500 | 30 | **70** | 31.9 | 49 | 35 | 25 |
| pack_1000 | 1,000 | 50 | **115** | 52.3 | 80.5 | 57.5 | 50 |
| plan_premium_monthly | 1,000／月 | 50／月 | **115／30 天** | 52.3 | 80.5 | 57.5 | 50 |

代價：Telegram 使用者 App 內購買要付 LINE 價的 1.6–1.75 倍。文案上要老實說明「Telegram 內購買會多付 Apple／Google 的抽成，用網頁買 Stars 較便宜」。

### 方案 B：使用者價格對齊（不建議）

讓 Telegram 使用者 App 內付的錢跟 LINE 一樣：14／43／71 Stars，淨收只剩 NT$6.4／19.6／32.3。標準包與大包在最壞成本情境（NT$25／50）會**倒貼**，pack_100 也只剩 NT$1.4 的空間。除非 units 成本用實際 p95 校準後證明遠低於 NT$0.05，否則不要走這條。

### 現金流提醒

- 最低提領 1,000 Stars ≈ 40 個小包或 9 個大包；再加 21 天等待。前幾個月的 Stars 會一直躺在 bot 餘額裡，這是正常現象，不是入帳失敗。
- 退款是從 bot 的 Stars 餘額扣；餘額被提領到剩太少時退不出來，ops 文件要寫「保留一個安全餘額再提領」。

## 4. 產品假設（要驗證，不是結論）

1. **印尼看護或雇主真的在用 Telegram。** 查到的台灣調查：LINE 使用率 99.4%、WhatsApp 8.5%；印尼移工社群較活躍的是 Facebook、TikTok、Bigo Live 這類平台，沒有找到 Telegram 在這個族群的使用數據。**這是整個 Epic 最大的未知**，建議先問現有的看護與雇主，不要先寫程式。
2. Telegram 通道的價值可能不在「多一個入口」而在「今天就能收費」；如果藍新審核很快會過，Stars 的 35% 抽成就不划算，這個 Epic 可以只做通道、不做收費。
3. 使用者願意為了省錢學會在網頁買 Stars：不一定，文案要當作大多數人會在 App 內買來估收入。

## 5. 架構設計

### 5.1 租戶身分：前綴，不遷移

現況：`tenants.id`、`wallets.tenant_id`、`credit_ledger`、`entitlement_events`、KV `quota:<id>`、`recent_image:<id>` 全部以 LINE 的 `U…`／`C…`／`R…` 字串當 tenantId，`src/routes/payment.ts` 用 `LINE_TENANT_ID_PATTERN` 擋非 LINE 格式。

設計：

- Telegram 私聊 → `tg:u:<user_id>`；群組／超級群組 → `tg:c:<chat_id>`（chat_id 是負整數，前綴後仍是合法 TEXT 主鍵與 KV key）。
- LINE id **維持原樣**，不加前綴、不跑資料遷移；所有表都是 `TEXT` 主鍵，不需要 schema 變更。
- `UNLIMITED_TENANT_IDS` 是逗號分隔字串，直接放 `tg:u:123` 即可，不改程式。
- 藍新結帳頁的 `LINE_TENANT_ID_PATTERN` 維持只認 LINE id：藍新只服務 LINE 使用者，這是刻意的（見第 1 節「數位服務只能用 Stars」）。
- 已知邊界：Telegram 群組升級成超級群組時 chat_id 會變（`migrate_to_chat_id`），錢包會留在舊 id 上；第一版用人工 `adjustment` 搬餘額，不做自動遷移。
- 不採用：`identities` 對照表（同一個人 LINE 與 Telegram 共用一個錢包）。現在沒有這個需求，而且對照表會把「誰是誰」變成要保護的個資；等真的有人兩邊都用再開票。

### 5.2 通道抽象：把「回覆」抽成 port（純搬移）

現況：三個 handler 都直接吃 LINE 的 `ParsedTextEvent`（帶 `replyToken`），透過 `replyTextWithAlert(replyToken, …)` 回覆，卡片用 Flex Message。Telegram 沒有 reply token，也沒有 Flex。

設計（比照 Issue #51 的拆分原則：純搬移、行為不變、既有測試斷言不改）：

```
InboundTextEvent { channel: 'line' | 'telegram', tenantId?, eventId, text, userId?, chatId? }
ChannelReplier   { replyText(text): Promise<boolean>, replyCard(card: CardModel): Promise<boolean> }
```

- handler 改成 `(event, replier, env)`；LINE adapter 用 `replyToken` 實作 `ChannelReplier`，Telegram adapter 用 `chat_id` ＋ `reply_parameters.message_id`（回覆會掛在原訊息下，體驗最接近 LINE reply）。
- `CardModel` 是通道無關的卡片模型（標題、幾行文字、幾顆按鈕）；`src/line/flexMessage.ts` 負責渲染成 Flex，`src/telegram/render.ts` 渲染成純文字＋inline keyboard。
- Telegram 送純文字、不用 `parse_mode`：使用者內容裡的 `_`、`*` 會讓 Markdown 模式 400，而且照護訊息不需要格式。
- README「只用 Reply API 不用 Push」是 LINE 計費規則（push 算進訊息方案）。Telegram 沒有每則計費，這條規則在 Telegram 對應成「只回覆觸發事件所在的 chat，不主動推播」；付款成功通知不需要 push，因為 `successful_payment` 本身就是那個 chat 裡的一則訊息，直接回覆即可。
- 告警維持走 LINE push 給 owner（`src/ops/alert.ts`），不另做 Telegram 告警通道。

### 5.3 Webhook 路由

```
Telegram → POST /telegram/webhook (src/routes/telegramWebhook.ts)
  ├─ TELEGRAM_BOT_TOKEN 未設定 → 404，整條路由不處理（跟藍新未設定時「付款功能尚未啟用」同一種 fail-closed）
  ├─ X-Telegram-Bot-Api-Secret-Token 常數時間比對 TELEGRAM_WEBHOOK_SECRET；secret 未設定或不符 → 401
  ├─ pre_checkout_query → 同步 answerPreCheckoutQuery 後才回 200（10 秒限制；只有一次 D1 讀＋一次 fetch）
  └─ 其他 update → 立刻回 200，waitUntil 背景處理（POSTMORTEM 的教訓，不得改回同步等模型）
       ├─ message.text            → processTextEvent（指令攔截 → 短句 → 額度預檢 → 翻譯 → 扣量）
       ├─ message.voice           → processAudioEvent（getFile 下載，60 秒與 20 MB 上限）
       ├─ message.photo           → 存 file_id 到 KV，回 inline keyboard「Baca Teks / 讀取文字」
       ├─ callback_query          → answerCallbackQuery → readPhotoAndReply
       └─ message.successful_payment → settleStarOrder
```

- 冪等：`update_id` 當 eventId，扣量鍵仍是 `${tenantId}:${messageType}:${eventId}`。Telegram 對非 2xx 會重送**同一個** `update_id`，跟 LINE 的 `webhookEventId` 語意一致。
- `setWebhook` 只訂閱 `message`、`callback_query`、`pre_checkout_query`（`allowed_updates`），第一次設定帶 `drop_pending_updates`。
- 白名單：`TELEGRAM_ALLOWED_USER_IDS`、`TELEGRAM_ALLOWED_CHAT_IDS`，語意比照 LINE（未設定＝不限制）。**建議上線先設白名單**：Telegram bot 用 username 就搜得到，比 LINE 官方帳號更容易被陌生人打到；每日 30 units 軟限流與月額度只能擋單一租戶的成本，擋不住租戶數量。
- 群組模式要在 BotFather 關閉 privacy mode，否則 bot 在群組裡只收得到指令與 @ 提及；這是拍板事項，第一版先預設私聊。
- BotFather 只接受 ASCII 指令名稱：登記 `/usage`、`/help`、`/topup`、`/paysupport`；`/用量`、`kuota` 這些字串照樣以文字進來，`textCommands.ts` 的比對維持不變。

### 5.4 Stars 付款狀態機（對應既有帳本）

原則跟藍新那條一模一樣：**金額與 units 只從伺服器目錄來，入帳只在單一 D1 交易裡發生，同一筆付款只入帳一次**；差別只在「誰告訴我們付款成功」從藍新的 server-to-server callback 變成 Telegram webhook 裡的 `successful_payment`。

新表（只新增、不 ALTER，沿用單一可重跑 `schema.sql` 的原則）：

```sql
-- 非 TWD 幣別的價目；products.amount 仍是 NT$ 的唯一真相，藍新流程完全不碰這張表。
CREATE TABLE IF NOT EXISTS product_prices (
  product_id TEXT NOT NULL REFERENCES products(id),
  currency TEXT NOT NULL CHECK (currency IN ('XTR')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (product_id, currency)
);

-- Stars 訂單。跟 prepaid_orders 分開：幣別、狀態集合與退款語意都不同，硬塞會讓每個查詢先判斷 currency。
CREATE TABLE IF NOT EXISTS star_orders (
  id TEXT PRIMARY KEY,                       -- 'SORD_' 前綴，也是 invoice_payload
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  telegram_user_id TEXT NOT NULL,            -- refundStarPayment 需要；只存數字 id
  product_id TEXT NOT NULL REFERENCES products(id),
  stars INTEGER NOT NULL CHECK (stars > 0),  -- 建單時從 product_prices 快照
  units INTEGER NOT NULL CHECK (units > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'mismatch', 'refunded')),
  telegram_payment_charge_id TEXT UNIQUE,    -- 同一筆 Telegram 付款不可能掛在兩張單上
  paid_at TEXT,
  refunded_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

狀態機：

```
pending ──pre_checkout 通過、successful_payment 且 total_amount = stars──▶ paid（終態；重送同一 charge id 只回 already_settled）
pending ──successful_payment 但 total_amount ≠ stars──────────────────▶ mismatch（人工對帳，alert）
paid ────refundStarPayment 成功────────────────────────────────────────▶ refunded（帳本多一列 refund）
```

沒有 `failed`：Stars 沒有「付款失敗」回呼，沒付的 invoice 就一直是 pending。`pre_checkout_query` 被拒絕時訂單也留在 pending，同一張 invoice 訊息之後還能再按；商品停售或改價由 pre_checkout 擋。

`pre_checkout_query` 的拒絕條件（回 `ok=false` 附雙語原因）：訂單不存在、狀態不是 pending、`total_amount ≠ stars`、`from.id ≠ telegram_user_id`、商品或價目已 `active = 0`。

`settleStarOrder()` 單一 D1 batch，跟 `settlePrepaidOrder()` 同一套 `changes()` 串接：

1. `ensureWalletStatement`
2. `UPDATE star_orders SET status='paid', telegram_payment_charge_id=?, paid_at=… WHERE id=? AND status='pending' AND stars=?`
3. `INSERT OR IGNORE INTO credit_ledger (…, idempotency_key='order:<id>') … WHERE changes() = 1`
4. `UPDATE wallets SET available_units = available_units + ? WHERE tenant_id=? AND changes() = 1`

batch 之前先查 `telegram_payment_charge_id` 是否掛在別張單（`charge_id_conflict`，alert）。入帳後清 KV `quota:<tenantId>`，在同一 chat 回「加值成功」雙語。`idempotency_key` 沿用 `order:<id>` 命名空間，`SORD_` 前綴保證跟藍新的 `ORD_` 不會撞。

一定用 `sendInvoice`（每個 chat 一則 invoice 訊息），**不用** `createInvoiceLink`：連結可以被多個人、多次付款，跟「一張訂單只入帳一次」衝突。

退款（第一版是 ops 操作，不開放使用者自助）：`refundStarPayment` 成功 → `credit_ledger` 記 `refund:order:<id>` → `star_orders` 改 `refunded`；錢包要不要扣回，沿用 TECHNICAL.md「PAYG 退款、人工調整與部署 rollback（Issue #37）」的規則（只加不減，扣回另議）。`/paysupport` 回雙語說明與最近 3 筆訂單狀態，讓客訴有單號可對。

旗標：`TELEGRAM_PAYMENTS_ENABLED`（fail-closed，判讀同 `isPaymentsEnabled`），**獨立於** `PAYMENTS_ENABLED`：Stars 不依賴藍新審核，只依賴稅務拍板；兩個旗標綁在一起會讓其中一邊白等。

### 5.5 訂閱（#112，最後做）

- `subscription_plans` 增加 XTR 價（沿用 `product_prices` 的機制）；`sendInvoice(subscription_period=2592000)`。
- 首購與每次續期都是一則新的 `successful_payment`、新的 `telegram_payment_charge_id` → `grantSubscription({ idempotencyKey: 'entitlement:tgcharge:<charge_id>', source: 'purchase', periodDays: 30 })`，續期從既有 `ends_at` 延長（[entitlement-model.md](entitlement-model.md) 既有規則，不重算）。
- 使用者在 Telegram 端取消 → 不再有續期事件 → 權益到期由 `checkQuota` 的讀取路徑自然降級，不需要排程。
- 退款一期 → `revokeEntitlement` ＋ `refundStarPayment`。

### 5.6 語音與照片（#110）

- 語音：Telegram voice 是 OGG/Opus，`voice.duration` 是秒（LINE 是毫秒，換算時別搞混），60 秒上限沿用；`getFile` 下載上限 20 MB。Gemini 文件列出 `audio/ogg` 與 `audio/opus` 支援，但**還沒用 Telegram 檔實測**，#110 第一步是拿真實語音檔跑 `scripts/verify-audio.ts` 的流程做 spike。
- 照片：`message.photo[]` 取最大尺寸；inline keyboard 的 `callback_data` 只放短 key，`file_id` 存 KV `recent_image:<tenantId>`；扣量鍵用 callback 那次的 `update_id`，重複點按鈕不重複扣量（跟 LINE 用觸發辨識的 event id 而非照片 id 同一原則）。

## 6. 分階段與 Issue

| 階段 | Issue | 範圍 | 阻擋條件 |
| --- | --- | --- | --- |
| 1 | #109 | 通道 MVP：文字、白名單、冪等扣量、`/用量` `/說明`、通道抽象純搬移 | BotFather 建 bot、secrets 設定 |
| 2 | #110 | 語音（OGG/Opus spike）、照片（inline keyboard） | #109 |
| 3 | #111 | Stars 預付用量包、`/paysupport`、退款 SOP、提領與對帳 ops 文件 | #109、#91（staging 隔離）、#53（公開收費頁）、第 8 節拍板 |
| 4 | #112 | Stars 月訂閱接權益帳本 | #111、entitlement Phase 1 訂單設計 |

每個階段都能用旗標關閉狀態合併：`TELEGRAM_BOT_TOKEN` 未設定整條路由不處理，`TELEGRAM_PAYMENTS_ENABLED` 未開 `/加值` 只回「尚未開放」。這樣不違反 Production Release Policy 的批次發布原則。

## 7. 風險與紅線

- **稅務與法遵（最高風險）**：收入是加密貨幣。2026 年台灣的實務是加密貨幣所得依所得稅法第 14 條第 1 項第 7 類「財產交易所得」課稅，換成法幣時實現；OECD CARF 自 2026-01-01 起交易所開始蒐集用戶資料。是否需要開統一發票、Apple／Google／Telegram 誰是名義上的賣方，都要會計師確認，不是工程能決定的。
- **Telegram 條款**：數位服務必須用 Stars；必須實作 `/paysupport`；爭議由開發者負責。違反可能被停 bot。
- **匯率風險**：Telegram 可調整 Stars 換 TON 的比率；價目放 D1 用 `UPDATE` 改，並在 ops 文件要求每季重算第 3 節的表。
- **重複入帳**：Telegram 重送 update、使用者重按 invoice，都靠 `telegram_payment_charge_id UNIQUE` 與 `status='pending'` 條件 UPDATE 擋；這兩條要有真 D1 測試釘住。
- **成本曝險**：bot 可被任何人搜到；白名單＋每日軟限流＋月額度三層都要在，第一版不要開放註冊。
- **隱私**：Telegram user id、chat id 與 `telegram_payment_charge_id` 都是 operational identifier，不進 Git、不進文件範例（範例一律用假 id）；log 不記訊息內容；`star_orders` 不存 username 或姓名。
- **staging**：#91 完成前，Stars 真錢煙霧測試不能打 staging（它還綁著正式 D1）；只能等隔離完成，或用 `--local` 跑到 `successful_payment` 的假 payload 為止。

## 8. 需要使用者拍板（阻擋 #111）

1. 稅務與提領路徑：接受 Stars → TON → 台灣交易所？找會計師確認申報方式與發票義務。
2. 定價：方案 A（建議）或 B，或另訂 Telegram 專屬包。
3. 目標用戶驗證：先問三個看護與三個雇主「你有 Telegram 嗎、平常用嗎」。答案是否定的，就停在 #109 或整個 Epic 暫緩。
4. Telegram 通道是否比照 LINE 走推廣期 300 units／月與每日 30 units。
5. 是否要群組模式（BotFather 關 privacy mode）。

## 9. 開工前要親自對的官方數字

規劃環境讀不到官方頁，下面這些數字**只經次級來源交叉比對**；#111 開工第一步是用自己的帳號打開官方頁面逐項核對，並把核對日期寫回本文件：

| 要核對的數字 | 本文件採用值 | 官方頁 |
| --- | --- | --- |
| 開發者每 Star 淨收 | US$0.013 | https://telegram.org/tos/stars 、 https://telegram.org/tos/bot-developers |
| 提領等待天數 | 21 天 | 同上、 https://fragment.com |
| 最低提領 Stars | 1,000 | https://fragment.com |
| Fragment 換 TON 費用 | 約 5%（單一來源） | https://fragment.com |
| pre_checkout 回應時限 | 10 秒 | https://core.telegram.org/bots/payments-stars |
| 訂閱期間與每期上限 | 2592000 秒、10,000 Stars | https://core.telegram.org/bots/api （sendInvoice、createInvoiceLink） |
| 單張 invoice 上限 | 未查到明確值 | https://core.telegram.org/bots/api |
| 目前 Bot API 版本與 Stars 相關變更 | 9.1 起有 `getMyStarBalance` | https://core.telegram.org/bots/api-changelog |

## 10. 不採用的替代方案

- **在 Telegram 對話裡貼藍新結帳連結**：違反 Telegram 對數位服務的 Stars 規定；而且藍新那條現在也還不能收。
- **用 `createInvoiceLink` 產生可分享的付款連結**：一個連結可被多人多次付款，與「一張訂單只入帳一次」衝突；`sendInvoice` 每個 chat 一則才對得上訂單。
- **把 Stars 訂單塞進 `prepaid_orders`**：沒有 `currency` 欄位，`amount` 會變成「有時是 NT$、有時是 Stars」，而且 SQLite 沒有 `ADD COLUMN IF NOT EXISTS`，改欄位違反單一可重跑 schema 的原則。
- **LINE id 也加 `line:` 前綴做統一**：要遷移 tenants、wallets、兩本帳本與 KV 的所有 key，風險大、沒有收益；前綴只加在新通道上。
- **為 Telegram 複製一份 handler**：三條流程各兩份，之後每個 PAYG 修改都要改兩次；先抽 `ChannelReplier` 才是 #51 的延續。
- **等 Telegram 測試環境能買 Stars 再做付款**：目前買不到測試 Stars，等下去沒有終點；用 1 Star 商品真錢測＋退款成本不到 NT$1。
- **第一版就做 LINE／Telegram 共用錢包**：需要身分對照表與合併規則，還會製造新的個資；等有實際需求再開票。

## 來源

官方（規劃環境無法讀取，開工前請親自核對）：

- Bot Payments API for Digital Goods and Services — https://core.telegram.org/bots/payments-stars
- Bot Payments API — https://core.telegram.org/bots/payments
- Telegram Bot API（`sendInvoice`、`answerPreCheckoutQuery`、`refundStarPayment`、`getStarTransactions`、`getMyStarBalance`、`setWebhook`）— https://core.telegram.org/bots/api
- Bot API changelog — https://core.telegram.org/bots/api-changelog
- Terms of Service for Telegram Stars — https://telegram.org/tos/stars
- Telegram Bot Platform Developer Terms of Service — https://telegram.org/tos/bot-developers
- Telegram Stars: Pay for Digital Goods and More（官方部落格）— https://telegram.org/blog/telegram-stars
- Star subscriptions — https://core.telegram.org/api/subscriptions

次級（本文件費率數字的來源，均為 2026 年文章）：

- I built a paid Telegram bot. Here's what Telegram Stars actually pay — https://dev.to/__747bb5a1521/i-built-a-paid-telegram-bot-heres-what-telegram-stars-actually-pay-3fo
- How to withdraw Telegram Stars: limits and real rate (2026) — https://adminhub.tools/blog/withdraw-telegram-stars/
- Telegram Stars Guide 2026: Fees, Withdrawals & Bot Payments — https://grambase.ai/blog/telegram-stars-guide-2026
- Telegram Stars Calculator — https://starsearn.com/calculator
- Telegram Stars Payments Guide with GramIO — https://gramio.dev/guides/telegram-stars
- Telegram Stars Refunds: refundStarPayment How-To — https://autogram.ninja/en/blog/refundstarpayment-telegram-stars-refund
- Allow purchasing Telegram Stars in test environment（tdesktop issue #30037）— https://github.com/telegramdesktop/tdesktop/issues/30037
- Telegram Stars to TON: How to Withdraw and Convert — https://blog.invitemember.com/telegram-stars-to-ton-how-to-withdraw-and-convert-2025/
- Gemini API Audio understanding（支援 `audio/ogg`、`audio/opus`）— https://ai.google.dev/gemini-api/docs/audio
- 2026 年個人虛擬資產報稅（KPMG）— https://udn.com/news/story/7243/9518812
- 2026 加密貨幣報稅完整攻略 — https://chainee.io/taiwan-cryptocurrency-tax
- 台灣 10 大熱門社交和通訊軟件（LINE 99.4%、WhatsApp 8.5%）— https://www.hk01.com/%E5%8F%B0%E7%81%A3%E6%96%B0%E8%81%9E/60213277/whatsapp%E5%83%85%E6%8E%92%E7%AC%AC%E5%85%AB-%E5%8F%B0%E7%81%A310%E5%A4%A7%E7%86%B1%E9%96%80%E7%A4%BE%E4%BA%A4%E5%92%8C%E9%80%9A%E8%A8%8A%E8%BB%9F%E4%BB%B6-fb-ig%E6%8E%92%E7%AC%AC%E5%B9%BE

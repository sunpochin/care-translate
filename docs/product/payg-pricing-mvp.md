<!--
檔案用途：記錄 PAYG 預付用量包的產品假設、成本估算與雙語文案。
所在層：docs/product，供 Issue #39 產品決策與後續付款／配額實作引用。
主要關聯：TECHNICAL.md、src/auth/quota.ts、src/routes/payment.ts、src/routes/webhook.ts 與現有 D1/KV 配額資料層。
-->

# PAYG 預付用量包 MVP

狀態：Issue #39 的工作決策。#35 已把結帳改成這裡的預付用量包並接上冪等 callback（設計見 [docs/payment/newebpay-prepaid.md](../payment/newebpay-prepaid.md)），仍只連藍新測試環境，尚未啟用正式收款。

## 為什麼採預付而不是月訂閱

照護家庭最怕月底出現看不懂的帳單；第一版先像手機預付卡，使用者只購買自己需要的額度。這也避開變動金額月底扣款、自動續訂失敗與退款對帳的額外風險。

<!-- ponytail: 先做固定商品與固定價格；沒有真實使用量和金流費率前，不建立月底後付帳單引擎。 -->

之後若要加上訂閱制方案，權益（誰是 premium、到期何時、退款怎麼撤）的資料模型與階段路線見 [docs/product/entitlement-model.md](entitlement-model.md)；預付與訂閱共用同一套 units 計量與同一個錢包，差別只在「買一次性 units」還是「買一段有效期間」。

## 暫定價格

| 商品 | 價格 | units | 備註 |
| --- | ---: | ---: | --- |
| Free | NT$0 | 每月 100（推廣期加碼為 300） | 只給基本試用，不可累積；推廣期數字見下節 |
| 小包 | NT$10 | 100 | 需求測試價，先確認金流固定費 |
| 標準包 | NT$30 | 500 | 若 NT$10 手續費不划算，正式最低價改用此包 |
| 大包 | NT$50 | 1,000 | 預設每月消費上限也是 NT$50 |

所有價格都必須由伺服器端產品目錄決定；前端只能傳商品 ID，不能傳金額或 units。正式價格仍要在申請 NewebPay 特店後，依實際固定費、退款費與稅務流程確認。

## 每日軟限流（Issue #90）

月上限只管成本天花板，擋不住「前幾天用上癮、一次燒完整月額度」這種推廣期最怕的情況，也擋不住單日爆衝。因此在月上限之外加一層獨立的每日軟限流：

- **每天 30 units**（≈ 30 則文字，或 6 則語音），對外文案講「約 30 則訊息」；內部一律以 units 計算，不以「則」計，因為語音（每 30 秒 5 units）跟走 OpenAI 的文字（3 units）單日成本可以差到十倍。
- 白名單租戶與管理者本人在的群組不受影響，與月額度的無限使用判斷一致。
- 日界線用台北時間（UTC+8），跟月界線用 UTC 不一致，是刻意的：細節與程式實作見 [`TECHNICAL.md`](../../TECHNICAL.md) 的「每日軟限流層（Issue #90）」一節。
- 這是節奏限流，不是餘額問題：額度用完的提示只說「明天可以繼續用」，不會叫使用者去 `/加值`。

## 推廣期限時加碼（Issue #89）

藍新特店審核尚未通過，無法正式收款，但翻譯功能可用。策略是先以免費推廣把看護雇主帶進來，付費入口整批關閉，過審後再用同一個旗標打開。

- **加碼數字**：每月免費額度 100 → **300 units**（≈ 300 則 Gemini 文字、或 60 則 30 秒語音）。
- **定位為限時**：這不是新的常態值。所有對外文案都必須寫明「推廣期」，之後調回 100 才不會像是收回承諾。
- **結束條件**：藍新過審後約一個月。屆時 NT$10 小包（100 units）剛好等於「再買一個月的量」，是清楚好講的升級理由。**結束程序見下方「推廣期結束要做什麼」——只改常數與 schema DEFAULT 是不夠的。**
- **成本邊界**：以下方保守 envelope（1 unit ≈ NT$0.02〜0.05）估算，月 300 units ≈ NT$6〜15／戶／月；100 個活躍租戶約 NT$600〜1,500／月。本次不含用量告警，推廣期需要有人盯著實際用量。
- **早鳥 grandfather**：`tenants.monthly_limit` 本來就是 per-row 欄位，要讓早期使用者維持 300 時一句 UPDATE 即可，現在不做。

### 推廣期結束要做什麼（三步，缺一不可）

`CREATE TABLE IF NOT EXISTS` 不會改既有的列，而補額腳本已經把每個免費租戶的 `tenants.monthly_limit` 寫成 300。`checkQuota` 與跨月重置讀的是**那個 per-row 欄位**，不是 schema DEFAULT，所以只改程式常數的話，既有租戶會無限期繼續拿 300 —— 等於在不知情的狀況下把所有人都 grandfather 了。

1. `src/auth/quota.ts` 的 `FREE_MONTHLY_LIMIT_UNITS` 改回 100，`src/db/schema.sql` 的 `tenants.monthly_limit` DEFAULT 改回 100（這兩個只影響**新**租戶）。
2. 對外文案從「推廣期」改成常態說法，並把付費入口旗標打開（`PAYMENTS_ENABLED=true`）。
3. **既有租戶要跑這一句**，否則第 1 步對他們完全沒有效果：

   ```sql
   UPDATE tenants
   SET monthly_limit = 100, updated_at = CURRENT_TIMESTAMP
   WHERE tier = 'free' AND monthly_limit = 300;
   ```

   **不需要**同時動 `wallets`：本月已經發出去的 300 units 照樣讓他們用完（不回收已給的額度），下一次跨月重置會依新的 `monthly_limit` 只補 100。重置公式用的是 `MAX(free_units - used_count, 0)`，`free_units` 仍是這個月實際發出的基準線，所以降額只要等月界線自然生效，不必做期中的錢包手術 —— 期中改 `wallets` 才是會算錯錢的那條路（理由同補額腳本第 3 句的註解）。

   若屆時決定給早鳥 grandfather 待遇，就在 `WHERE` 加上排除條件（例如 `AND created_at > '...'`）；`monthly_limit` 本來就是 per-row 欄位，這是它存在的用途。

### 付費入口開關 `PAYMENTS_ENABLED`

`/加值`、`/訂閱`、`/線上付款` 與 `/payment/checkout`（GET 與 POST）都掛在這個旗標下，關閉時不建立任何訂單、也不組出 checkout 連結。判讀是 **fail-closed**：變數未設定、拼錯或寫成 `false` 一律視為關閉——寫成 fail-open 會在審核未過時把付款頁曝光，屬於合規風險。

**旗標關閉時「只開價目」**（2026-09-27）：`/加值`、`/訂閱`、`/線上付款` 不再只回一段純文字，而是回一張列出 `products` 目錄價格的卡片，雙語寫明「推廣期免費、付款即將開放」，**卡片上沒有任何按鈕或 checkout 網址**。理由：讓使用者提早知道之後的價格，藍新審核（#53）本來也要求服務與收費說明公開；而付款按鈕在審核前只會連到藍新測試閘道，任何人用公開測試卡號就能免費拿到 units，所以付款本身仍維持關閉。價目與付款版共用 `buildTopUpFlexContainer`（`checkoutUrl` 傳 `null`），價格仍只有 `products` 一個真相來源；目錄為空或讀取失敗時退回原本的推廣期純文字。`/訂閱` 在推廣期同樣回價目卡，而不是舊的「NT$50/月專業版」卡片，因為那張卡還是預付制之前的說法。

`/payment/callback` 與 `/payment/return` 刻意**不**跟著關閉：旗標關上後不可能再有新訂單，這兩條只剩「關閉前就已建立的 pending 單」會走到；把 callback 一起關掉會讓那些單變成付了錢卻不入帳的孤兒交易，而且藍新收不到 `1|OK` 會持續重送。

### 既有租戶補額

改 `monthly_limit` 對既有租戶**不會當月生效**：實際扣款走 `wallets.available_units`，而 `wallets` 只在跨月重置時才依 `monthly_limit` 補額。因此推廣期開始時要執行一次 `src/db/promo-2026-q3-bonus.sql`（由使用者執行，不由 Agent 對正式 D1 套用）。該腳本只加差額、可重複執行，並在 `credit_ledger` 留一筆 `kind='adjustment'`。細節與執行後要清的 KV 快取寫在腳本自身的註解裡。

## 加權 units

units 不是「訊息數」，而是成本預算。原因是文字在設定 `OPENAI_API_KEY` 時會先走 GPT-5.6 Sol，失敗才回 Gemini；音訊還會做轉錄與翻譯兩段處理。

| 成功處理 | 扣量 |
| --- | ---: |
| 本地固定短句 | 0 |
| Gemini 文字翻譯 | 1 |
| OpenAI GPT-5.6 Sol 文字翻譯 | 3 |
| 音訊，每 30 秒 | 5 |
| 圖片／藥單辨識 | 5 |

音訊最多 60 秒，因此單段最多扣 10 units。provider 失敗、LINE 重送、重複事件、超長音訊被拒絕，都不扣量。必要的歷史資料查看與 `/用量`、`/說明` 等系統指令也不應被額度鎖死。

## 成本估算邊界

估算只作定價下限參考，不把它誤稱為 production 精算：

1. 目前 `src/gemini/client.ts` 的文字 fallback 是 `gemini-2.5-flash`，`wrangler.jsonc` 的音訊／圖片模型是 `gemini-3.6-flash`。Google 官方列出的 Standard 價格為 2.5 Flash 輸入每百萬 tokens US$0.30、輸出 US$2.50；3.6 Flash 至 2026-12-31 為輸入 US$0.75、輸出 US$3.75，2027-01-01 起會提高，因此 units 必須保留調整空間。
2. 若設定 `OPENAI_API_KEY`，目前文字 adapter 預設使用 `gpt-5.6-sol`；OpenAI 官方列為輸入每百萬 tokens US$4、輸出每百萬 tokens US$20，且促銷價至少到 2026-11-21。這是小包不能用「每則訊息一 unit」估算的主要原因。
3. 以 1,000 input + 128 output tokens 作文字保守測試 envelope、匯率用 NT$35/US$ 作內部假設：Gemini 2.5 Flash 約 NT$0.022／次、Gemini 3.6 Flash 約 NT$0.043／次、Sol 約 NT$0.230／次；這尚未包含金流固定費、退款、監控與模型實際 token 波動。因此 Sol 文字暫定 3 units，正式上線前仍要用匿名 token metadata 的 p95 重新校準。
4. 目前回覆主要使用 LINE Reply API；LINE 官方說 reply messages 不計入訊息方案的 message count，但 payment callback 的 push confirmation 可能計入，因此不要把每次付款成功 push 當成免費的隱形成本。
5. D1、KV 與 Worker 先以既有免費／基礎額度監控；它們不是把 AI 成本變成零，超過平台額度或開啟付費方案後仍要納入每月固定成本。

成本來源：

- [Google Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [OpenAI GPT-5.6 Sol pricing](https://developers.openai.com/api/docs/models/gpt-5.6-sol)
- [LINE Messaging API pricing](https://developers.line.biz/en/docs/messaging-api/pricing/)
- [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

## 上線前紅線與驗證

- 先收集至少 7 天只含 token 數、provider、message type 的匿名 metadata；不保存原始照護內容。
- 用實際 p95 input/output tokens 重算三種文字與多媒體成本；若 NT$10 扣除金流固定費後沒有安全餘裕，停用小包，只開 NT$30 起。
- 每個租戶預設月上限 NT$50；達到 80% 與 100% 時用中印雙語提醒。**已實作（Issue #117）**：月界線用台北時間，提醒附在加值成功推播上，細節見 [`TECHNICAL.md`](../../TECHNICAL.md)「每戶每月加值上限 NT$50（Issue #117）」。
- 付款成功必須以驗證過的 server-to-server callback 入帳；前端回傳頁不能自行開通權限。
- 所有加值、扣量、退款與人工調整都必須可在 append-only ledger 對帳；同一 callback 或 LINE event 只能處理一次。
- 正式收款、正式部署與任何資料庫遠端套用都不在本票範圍。

## 中印雙語對外文案

| 用途 | 繁體中文 | Bahasa Indonesia |
| --- | --- | --- |
| 方案說明 | 預付用量包，沒有自動續訂 | Paket kuota prabayar, tanpa perpanjangan otomatis |
| 免費額度（推廣期） | 推廣期本月免費額度：300 units | Kuota gratis masa promosi bulan ini: 300 unit |
| 加值入口 | 加值用量 | Isi ulang kuota |
| 低餘額（推廣期） | 您的推廣期免費額度即將用完，下個月初會自動重置 | Saldo kuota gratis Anda hampir habis, akan direset otomatis awal bulan depan |
| 低餘額（付費入口開啟後） | 額度快用完了，請先加值 | Kuota hampir habis, silakan isi ulang |
| 付款成功 | 加值成功！額度已經加到您的帳號，可以繼續使用翻譯了。謝謝您的支持。 | Pembayaran berhasil! Kuota sudah masuk ke akun Anda, silakan lanjut menggunakan penerjemah. Terima kasih. |
| 付款等待 | 您的付款正在確認中，通常幾分鐘內就會完成。加值成功後，LINE 會傳訊息通知您，請不要重複付款。 | Pembayaran Anda sedang diproses, biasanya selesai dalam beberapa menit. Setelah berhasil, Anda akan menerima pesan di LINE. Mohon jangan membayar lagi. |
| 付款失敗 | 這筆付款目前顯示未完成。若您已經完成付款流程，我們會在收到確認後自動為您加值，不需要再付一次；若您還沒有付款，或想重新開始，請回到 LINE 重新開啟加值連結。若您發現有重複扣款，歡迎透過 LINE 聯繫我們協助確認。 | Pembayaran ini saat ini belum berhasil. Jika Anda sudah menyelesaikan proses pembayaran, kami akan menambahkan kuota begitu konfirmasi diterima, tidak perlu membayar lagi. Jika Anda belum membayar atau ingin mencoba lagi, silakan buka kembali tautan isi ulang di LINE. Jika ada uang yang terpotong dua kali, silakan hubungi kami lewat LINE. |
| 需人工確認（mismatch） | 這筆付款需要由客服人工確認，暫時還沒有自動處理的結果，請透過 LINE 傳送「/客服」或聯繫 email 協助處理。 | Pembayaran ini perlu diperiksa langsung oleh petugas kami dan belum diproses otomatis. Silakan hubungi kami lewat LINE atau email. |

## 不採用的替代方案

- **每則訊息固定一 unit**：忽略 Sol、音訊雙呼叫與圖片成本，低價方案可能倒貼。
- **第一版直接做月底後付**：需要變動金額扣款、失敗重試、退款與爭議處理，超出低風險 MVP。
- **把 OpenAI Sol 永遠當成所有使用者的成本**：會把 Gemini-only 使用者價格推高；先用 provider-aware units，後續再依實際 token log 調整路由。
- **用前端傳來的 amount 決定收費**：會讓價格可竄改；伺服器產品目錄才是唯一真相。

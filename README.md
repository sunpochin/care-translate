<!-- 檔案用途：本檔是專案的公開說明書，說明這個 LINE 翻譯 bot 的定位、架構、開發與部署步驟，以及常見問題排查。 -->
<!-- 所在層：repository root，是維護者與新加入者的第一份入口文件。 -->
<!-- 主要關聯：協作規則以 AGENTS.md 為唯一來源，技術決策與資料流見 TECHNICAL.md，工具轉接說明見 CLAUDE.md。 -->

# 好溝通翻譯 Care-translate（LINE Gemini Care Translator）

![CI](https://github.com/sunpochin/care-translate/actions/workflows/ci.yml/badge.svg)
![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/sunpochin/care-translate/main/badges/coverage.json)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![Hono](https://img.shields.io/badge/Hono-4-E36002?logo=hono&logoColor=white)
![LLM](https://img.shields.io/badge/LLM-OpenAI%20%2B%20Gemini-4285F4)
![License](https://img.shields.io/github/license/sunpochin/care-translate)

私人 LINE bot，協助台灣家庭與印尼籍看護之間用繁體中文/印尼文互相翻譯，語氣溫暖、不做醫療診斷。詳細規格見 [CLAUDE.md](CLAUDE.md)。

想知道這個專案處理過什麼真實的生產環境事故（例如訊息「已讀不回」與長訊息推理額度耗盡的根因排查），可以看 [POSTMORTEM.md](POSTMORTEM.md)——裡面也用白話文解釋了 webhook、race condition、fail-closed 這些名詞。

## 專案亮點與工程導覽

- **架構與可靠性**：Cloudflare Workers + Hono 4 Serverless Edge 架構；`POST /webhook` 先以 Web Crypto API 驗證 HMAC-SHA256（raw body）並立即回 200，再以 `waitUntil` 背景處理避免 LINE 逾時；透過翻譯 Provider Router 抽象層實現 OpenAI / Gemini 任務分層與備援（見 [TECHNICAL.md](TECHNICAL.md)、[docs/AGENT_MAP.md](docs/AGENT_MAP.md)）。
- **品質工程、AI 評測與安全防線**：
  - 900+ 支自動化測試（Vitest + Miniflare 真實 D1 SQLite 驗證帳本冪等扣款、跨月重置與訂閱權益降級）與 98% 語句覆蓋率。
  - **54 題**雙語照護翻譯評測規格與可執行硬性規則檢查（分層檢核人物方向、否定、數字／劑量／跨國日期與 `setengah 9` 等陷阱，禁止合併成單一加權分數，見 [docs/quality/care-translation-benchmark.md](docs/quality/care-translation-benchmark.md)；實際打 API 跑分腳本由本機帶金鑰手動執行）。
  - **16 類、245 題**確定性照護危險訊號偵測規則與語料（涵蓋否定／假設／病史／問句抑制，量測數值一律解析比較不寫正則區間，刻意不依賴 LLM 以確保翻譯中斷時仍可運作，見 [docs/safety/danger-signal-detection.md](docs/safety/danger-signal-detection.md)）。
- **產品定價、風控與合規閘門**：PAYG 預付用量包與成本加權 `units`（本地短句 0／Gemini 文字 1／OpenAI 3／語音每 30 秒 5／照片 5）、每日 30 units 軟限流、每戶每月 NT$50 上限、藍新金流冪等 callback 狀態機，以及 `PAYMENTS_ENABLED` fail-closed 發布開關（審核通過前維持免費推廣期、對外僅呈現價目卡而不建立測試訂單，見 [docs/product/payg-pricing-mvp.md](docs/product/payg-pricing-mvp.md)、[docs/payment/newebpay-prepaid.md](docs/payment/newebpay-prepaid.md)、[docs/product/entitlement-model.md](docs/product/entitlement-model.md)）。
- **真實 Production 事故回顧**：完整記錄 Webhook 同步逾時（`Canceled`）與長訊息推理 token 吃光 `max_output_tokens` 導致假備援靜默失敗的根因排查與回歸測試（見 [POSTMORTEM.md](POSTMORTEM.md)）。
- **多 Agent 協作治理**：以 [AGENTS.md](AGENTS.md) 為單一真理來源，搭配 [CLAUDE.md](CLAUDE.md) 與 [GEMINI.md](GEMINI.md) 薄轉接器，落實 Review Feedback Gate、生產發布隔離與資料隱私邊界。

## 線上互動評測與安全詞面板（Live Demo）

本專案提供一個免 API Key、公開唯讀的 Nuxt 3 靜態基準儀表板（[`apps/eval-viewer/`](apps/eval-viewer/README.md)），直接在瀏覽器執行與線上 Worker 同源的 `runHardChecks()` 與 `detectDangerSignals()`：

- **GitHub Pages 網址**：`https://sunpochin.github.io/care-translate/`
- **四個主要檢視**：
  - `/`：三層嚴格分離的翻譯評測模型對照（Tier 1 硬性 PASS 率／Tier 2 獨立風格／Tier 3 語氣分布）
  - `/benchmark`：54 題雙語照護翻譯題庫檢視與篩選
  - `/safety`：16 類、245 題確定性危險訊號與防誤報抑制語料檢驗
  - `/playground`：0ms 純前端同構規則沙盒（無外部網路傳輸）
- **隱私與資料邊界**：預設顯示明確標註的內建示範快照（全為虛構照護語料）；若匯入本機跑分 JSON，所有解析僅在瀏覽器記憶體完成，不會上傳至任何伺服器。

### 首次啟用 GitHub Pages（一次性設定）

部署流程由 [`.github/workflows/deploy-eval-viewer.yml`](.github/workflows/deploy-eval-viewer.yml) 自動執行，維護者或 Fork 使用者只需在 GitHub repo 啟用一次：

1. 前往 repository 的 **Settings → Pages**。
2. 在 **Build and deployment → Source** 選擇 **GitHub Actions**。
3. 之後只要 `main` 分支異動 `apps/eval-viewer/**`、`scripts/benchmarkRules.ts`、`src/translate/safetyGuard.ts` 或 `scripts/fixtures/**`（或該 workflow 本身），就會自動測試、預渲染並發布；也可到 **Actions → Deploy Eval Viewer (GitHub Pages) → Run workflow** 手動觸發部署。

## 開發

需要 Node 22 以上（wrangler 4 與測試用的 miniflare 都要求）。

```bash
npm install
npm run typecheck
npm run test
```

付款與帳本的測試會用 wrangler 內建的 miniflare 啟動一個記憶體內的 D1，套用 `src/db/schema.sql` 後跑真的 SQL，不需要任何雲端資源或金鑰。

## 本機測試 (wrangler dev)

1. 複製 `.env.example` 為 `.dev.vars`（此檔案已在 `.gitignore`，不會被 commit）並填入本機測試金鑰：

   ```bash
   cp .env.example .dev.vars
   ```

   或手動建立包含以下內容的 `.dev.vars`：

   ```
   LINE_CHANNEL_SECRET=your-local-test-secret
   LINE_CHANNEL_ACCESS_TOKEN=your-local-test-token
   GEMINI_API_KEY=your-real-or-test-gemini-key
   ```

2. 啟動本機開發伺服器：

   ```bash
   npm run dev
   ```

3. 用假造的 LINE webhook payload 打 `/webhook`，確認：
   - 缺少或錯誤的 `x-line-signature` 會被拒絕（401）
   - 合法簽章的文字訊息會依語言呼叫 Gemini 並組出正確格式
   - 含危險詞（暈倒、跌倒、胸痛等）的訊息會附加提醒句

   簽章需用 `.dev.vars` 裡的 `LINE_CHANNEL_SECRET` 對 raw body 做 HMAC-SHA256 + base64 計算，可參考 `test/routes/webhook.test.ts` 裡的 `signBody` 寫法自己刻一支小工具或用 Node 直接算。

## 部署到 Cloudflare Workers

這個專案可透過 Cloudflare Workers Git 整合或本機 `wrangler deploy` 部署：
- push 到 `main` → 部署到 production：`https://<your-worker>.workers.dev`
- push 其他 branch → 產生 preview 網址：`https://<branch-hash>-<your-worker>.workers.dev`

若使用 Cloudflare Workers Git 整合，平時不需要手動跑 `wrangler deploy`：先在 preview 或 staging 環境驗證，確認沒問題後把 branch merge 進 `main`。

### 本機與開源設定檔管理（重要）

為避免真實 Cloudflare KV/D1 ID 與金鑰流入公開 Git 歷史，本專案將 `wrangler.jsonc` 與 `.dev.vars` / `.env` 列入 `.gitignore`，只在 repo 中保留範本檔：

- `cp wrangler.jsonc.example wrangler.jsonc`：本機與手動 `wrangler deploy` 會讀取未進版控的 `wrangler.jsonc`，請在裡面填入您自己的 KV / D1 ID 與 `PUBLIC_APP_ORIGIN`。
- `cp .env.example .dev.vars`：本機 `wrangler dev` 使用的測試環境變數與密鑰。
- 正式與 staging 環境的所有密鑰一律透過 `wrangler secret put` 保管在 Cloudflare 上：

```bash
wrangler secret put LINE_CHANNEL_SECRET
wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
wrangler secret put GEMINI_API_KEY
# optional：白名單使用者
wrangler secret put ALLOWED_USER_IDS
# optional：白名單群組（只在這些群組/多人聊天室裡回應，不影響一對一聊天）
wrangler secret put ALLOWED_GROUP_IDS
# optional：偵測到危險詞時，回覆訊息會附上這支電話號碼
wrangler secret put EMERGENCY_CONTACT
# optional：藍新金流預付用量包（未設定時 /payment/* 會回「付款功能尚未啟用」）
# 預設連到藍新測試環境；正式收款的申請與切換步驟見 docs/payment/newebpay-prepaid.md
wrangler secret put NEWEBPAY_MERCHANT_ID
wrangler secret put NEWEBPAY_HASH_KEY
wrangler secret put NEWEBPAY_HASH_IV
```

### 初始化 Cloudflare D1 資料庫與 KV 命名空間

若欲自行部署或 Fork 本專案，請依序建立您自己的 Cloudflare KV 與 D1 資源：

```bash
# 1. 建立您的 KV 命名空間
npx wrangler kv namespace create BOT_KV

# 2. 建立您的 D1 資料庫
npx wrangler d1 create bahasa-bot-db

# 3. 複製公開設定檔範本為本機 wrangler.jsonc（已被 .gitignore 排除，不會進 Git）
cp wrangler.jsonc.example wrangler.jsonc

# 4. 初始化 D1 資料表結構（可重複執行；既有資料庫升級時也重跑同一支，會補上用量包種子與 prepaid_orders 表）
npx wrangler d1 execute bahasa-bot-db --remote --file=./src/db/schema.sql
```

建立完成後，請將您本機 `wrangler.jsonc` 中的 `kv_namespaces.id`、`d1_databases.database_id` 與 `PUBLIC_APP_ORIGIN` 替換為您於上述指令取得的實際值（參考 [wrangler.jsonc.example](wrangler.jsonc.example)）。

## 選擇 Gemini 模型

型號設定分兩層：

- **文字模型**：在 `src/gemini/client.ts` 的程式碼預設（`DEFAULT_MODEL`）設定為 `gemini-2.5-flash`，`wrangler.jsonc` 中並**無** `GEMINI_TEXT_MODEL` 或 `GEMINI_MODEL` 的 vars 設定。
- **語音／照片模型**：在 `wrangler.jsonc` 的 `vars` 區塊中分別設定：

```jsonc
// wrangler.jsonc 的實際設定
"vars": {
  "OPENAI_TEXT_MODEL": "gpt-5.6-sol",
  "GEMINI_AUDIO_MODEL": "gemini-3.6-flash",
  "GEMINI_PHOTO_MODEL": "gemini-3.6-flash"
}
```

目前 production 設定：

- **文字**：當 `OPENAI_API_KEY` 已設定時優先使用 OpenAI（成本較高但品質優先）；OpenAI 失敗或未設定時回退 `gemini-2.5-flash`（Gemini 保守用 Flash 避免照護訊息誤解）
- **語音與照片**：使用 `gemini-3.6-flash`（降低轉錄／OCR 錯誤風險）

先前文字翻譯曾改用 `gemini-2.5-flash-lite` 降成本，但實測在「安裝」「浴室抽風機」「床包」這類居家照護語境出現語意偏差；因此文字翻譯選擇品質優先而非最低成本，確保動作與物品理解正確。

高風險的醫療/法律內容不應該只靠 bot 自動翻譯後就當最終答案，這點不管用哪個模型都一樣。

## 設定 LINE Developers Console

1. 進入該 Channel 的 Messaging API 設定頁
2. Webhook URL 填入 **production** 網址：`https://<your-worker>.workers.dev/webhook`（不要填 preview 網址，preview 網址會隨 branch/build 變動）
3. 開啟「Use webhook」
4. 關閉「自動回應訊息」與「加入好友歡迎訊息」（避免與 bot 邏輯衝突）
5. 用「Verify」按鈕測試 Cloudflare Worker 是否能收到並回應 200

## 驗收測試

用實際 LINE 帳號傳送：
- 繁體中文訊息 → 應收到印尼文翻譯（純內容，無標題、無重複原文、無額外說明）
- 印尼文訊息 → 應收到繁體中文翻譯（純內容，無標題、無重複原文、無額外說明）
- 含危險詞的訊息（例如「阿公剛剛胸痛」）→ 回覆應附加「這可能需要立即聯絡家人或醫療人員。」，若有設定 `EMERGENCY_CONTACT` 應該還會多附上那支電話號碼
- **語音訊息**（傳中文或印尼文語音給 bot）→ 會自動偵測語音內容是中文還是印尼文，回覆該語言的逐字稿加上另一種語言的翻譯（中文語音回「中文逐字稿＋印尼文翻譯」，印尼文語音回「印尼文逐字稿＋中文翻譯」）。可先於本機帶 `GEMINI_API_KEY` 執行 `npm run verify:audio` 驗證 `scripts/fixtures/audio/` 合成語音檔，並在 LINE 實測時搭配 `wrangler tail` 觀察 `audio_content_fetch_*` 與 `gemini_call_*` checkpoint。
- **照片訊息**（拍藥單、藥袋、回診/掛號單傳給 bot）→ 有設定 `BOT_KV` 時，先收到一則帶「Baca Teks / 讀取文字」快速回覆按鈕的訊息，按下按鈕才會真正辨識並扣量；沒有設定 `BOT_KV` 則會直接辨識。辨識完成後應收到固定格式的回覆，依序包含「辨識原文」「印尼文翻譯」「中文摘要」「需要確認的地方」四段；照片太模糊或角度不對時，回覆應該老實說看不清楚並請重新拍攝，不會捏造內容。⚠️ 若修改照片 prompt 或模型，可先在本機用合成測試圖跑 `GEMINI_API_KEY=xxx npm run verify:photo` 做手動回歸驗證（不會進 `npm test` 或 CI，詳見 [scripts/fixtures/photo/README.md](scripts/fixtures/photo/README.md)）；真實照片仍建議在實機上確認。LINE 實測時可搭配 `wrangler tail` 觀察 `photo_content_fetch_*` 與 `gemini_call_*` checkpoint。

## 安全注意事項

- 只使用 LINE Reply API，不使用 Push API
- Webhook 一律先驗證 `x-line-signature`（用 raw body），驗證失敗回 401
- 正式環境不可記錄原始使用者訊息內容，僅記錄事件類型/狀態碼/時間戳
- 所有密鑰一律用 `wrangler secret put` 管理，不寫入任何進版控的檔案
- 私人 bot 建議設定 `ALLOWED_USER_IDS`（限制哪些人可以用）跟 `ALLOWED_GROUP_IDS`（限制在哪些群組回應），否則任何人只要加到好友或把 bot 拉進群組，都能觸發翻譯、消耗 Gemini API 額度
- 只設 `ALLOWED_USER_IDS`、不設 `ALLOWED_GROUP_IDS`（推廣期「群組開放、私訊關閉」）時，不在名單上的人一對一私訊 bot 會收到一則中印雙語的「請把 bot 拉進雇主與看護的群組使用」提示，不會翻譯也不扣額度；兩個都設時維持完全不回應

## 疑難排解

用 `npx wrangler tail bahasa-tw-bot --format pretty` 即時看 production log，再叫對方傳一則訊息，觀察下面這些 checkpoint log 出現到哪一步：

文字訊息：`gemini_call_start` → `gemini_call_end` / `gemini_api_error` / `gemini_retry` / `gemini_timeout` / `gemini_fetch_error` / `gemini_empty_response` → `line_reply_start` → `webhook_reply_sent`。

語音訊息：`audio_content_fetch_start` → `audio_content_fetch_end` / `audio_content_fetch_error` / `audio_content_fetch_failed` → `gemini_call_start` → ... → `line_reply_start` → `webhook_reply_sent`。

照片訊息：`photo_content_fetch_start` → `photo_content_fetch_end` / `photo_content_fetch_error` / `photo_content_fetch_failed` → `gemini_call_start` → ... → `line_reply_start` → `webhook_reply_sent`。

### LINE Console 按 Verify 出現 404 Not Found
Webhook URL 少填 `/webhook` 路徑。這個 Worker 根目錄 `/` 沒有實作任何 route，只有 `/webhook` 和 `/health`，裸網域一定 404。確認 URL 是 `https://<your-worker>.workers.dev/webhook`。

### LINE Console 按 Verify 出現 500 Internal Server Error
最常見原因是 `LINE_CHANNEL_SECRET` 這個 secret 是空值（例如當初 `wrangler secret put` 貼上時終端機沒吃到內容）。空的 channel secret 會讓 HMAC key 匯入時丟出 `DataError: Imported HMAC key length (0) ...` 這種未攔截的例外。用 `wrangler secret list` 只能看到 secret 名字存在，看不出值是不是空的，唯一的確認方法是重新 `wrangler secret put LINE_CHANNEL_SECRET` 貼一次真正的值。`src/line/signature.ts` 已經加了防呆（`channelSecret` 為空就直接回傳 `false`／401），所以理論上這個情境現在不會再 500，但如果又看到 500，一樣先用 `wrangler tail` 看實際例外訊息。

### 傳訊息給 bot 沒有任何回應，Cloudflare log 顯示 outcome 是 `Canceled`
這是 2026-07-01 遇到的根因 bug：原本的 webhook handler 會等 Gemini 翻譯 + LINE Reply API 都呼叫完才回 200 給 LINE。只要 Gemini 那次呼叫稍微慢一點（觀察過最久到 ~12 秒），LINE 那邊等不到回應就斷線，Cloudflare 偵測到呼叫端斷線就把整個 Worker 執行標記成 `Canceled`——這時 `logs` 通常是空的或停在 `gemini_call_start`，因為 `webhook_reply_sent` 那行還沒機會印出來。

修法（已經是目前的架構，`src/routes/webhook.ts`）：驗證完簽章、解析完事件就馬上 `return c.text("ok", 200)`，實際呼叫 Gemini + 送 LINE Reply 的邏輯（`processTextEvent`，實作在 `src/webhook/textHandler.ts`）丟進 `c.executionCtx.waitUntil(...)` 在背景跑，不卡住要回給 LINE 的 HTTP response。**之後如果要改這條 route，不要把 Gemini/LINE 呼叫改回同步 await 在 response 之前**，否則同樣的 `Canceled` 問題會再發生。

### Gemini 回 429 / 503
Google 那邊暫時過載或超過速率限制，`src/gemini/client.ts` 已經內建重試一次（等 500ms 後重試），失敗才會真的回傳 `null` 讓使用者收到「抱歉，目前無法完成翻譯」的 fallback 訊息。如果頻繁出現，考慮換更寬鬆的 `GEMINI_MODEL` 或跟 Google 那邊確認額度。

### 語音訊息收到「抱歉，目前無法處理語音訊息」的回覆
代表 `fetchAudioContent`（`src/line/contentClient.ts`）從 LINE 的 Content API 抓語音檔案失敗，log 會看到 `audio_content_fetch_error`（LINE 回非 200，看 status 判斷）或 `audio_content_fetch_failed`（fetch 本身丟例外，例如網路問題）。這條路徑完全不會呼叫到 Gemini。

### 語音訊息轉出來的文字怪怪的，或危險詞沒被偵測到
語音訊息先由 Gemini 做逐字稿（`src/gemini/prompt.ts` 的 `buildAudioTranscriptionPrompt`，內容可能是中文或印尼文），再由 `detectLanguageMode` 自動判斷是哪種語言，接著翻成另一種語言，最後由 `formatAudioReply`（`src/translate/audioReply.ts`）組成「逐字稿＋翻譯」的雙段回覆。危險詞偵測是直接對逐字稿原文做的，不受翻譯結果影響。如果逐字稿本身就有問題（例如夾雜其他語言、簡體字、或多加了說明文字），需要靠 `wrangler tail` 看 `gemini_call_end` 之後實際的逐字稿內容判斷。

### 照片訊息收到「抱歉，目前無法處理這張照片」的回覆
代表 `fetchPhotoContent`（`src/line/contentClient.ts`）從 LINE 的 Content API 抓照片失敗，log 會看到 `photo_content_fetch_error`（LINE 回非 200）或 `photo_content_fetch_failed`（fetch 本身丟例外）。這條路徑完全不會呼叫到 Gemini。

### 照片辨識結果格式跑掉、或漏了某一段
照片訊息固定用 `src/gemini/prompt.ts` 的 `buildPhotoTranslationPrompt`，要求 Gemini 固定輸出「辨識原文／印尼文翻譯／中文摘要／需要確認的地方」四段，並由 `src/translate/photoGuard.ts` 的 `applyPhotoGuard` 攔截缺段、順序錯、空白段或摘要數字與原文不一致。如果 Gemini 頻繁觸發守門退回 fallback，可先用 `GEMINI_API_KEY=xxx npm run verify:photo` 搭配 `scripts/fixtures/photo/` 的合成測試圖重現並檢查模型輸出，再配合 `wrangler tail` 看線上 log（`photo_guard_failed`）。

## AI 協同開發與規則架構 (AI Rule Architecture)

本專案採用 **單一真理來源與薄轉接器 (Single Source of Truth + Thin Adapters)** 架構，確保所有 AI 輔助工具在開發時保持一致的工程標準：

- **最高憲法 [AGENTS.md](AGENTS.md)**：包含所有 AI Agent（Claude Code、Antigravity/Gemini、Cursor 等）共通的最高原則、小朋友解說 (ELI5)、繁體中文為什麼註解、Pull Request CI 線上測試閘門與安全界線。
- **Gemini 轉接卡 [GEMINI.md](GEMINI.md)**：專屬 Antigravity / Gemini 的輕量轉接器，指引遵循 `AGENTS.md` 並專注於架構規劃、UI 原型與輔助測試。
- **Claude 轉接卡 [CLAUDE.md](CLAUDE.md)**：專屬 Claude Code 的輕量轉接器，指引遵循 `AGENTS.md` 並負責核心工程重構與最終程式碼審查。

完整的事故回顧報告、以及 webhook、race condition、fail-closed 這些名詞的白話文解釋，見 [POSTMORTEM.md](POSTMORTEM.md)。

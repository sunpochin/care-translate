<!--
檔案用途：記錄尚未執行或暫緩的改進事項、已完成項目的收尾說明，以及每一項的取捨理由。
所在層：repository root，與 TECHNICAL.md 並列；TECHNICAL.md 記「做了什麼與為什麼」，本檔記「還沒做、為什麼先不做」。
主要關聯：對照 src/translate/（翻譯 provider）、src/ops/alert.ts（告警）、scripts/（驗證腳本）與 CLAUDE.md 的產品規則。
-->

# TODO / 未來考慮事項

## 翻譯速度：考慮換成專用翻譯 API（步驟 1 與步驟 2 adapter/基準整合已完成，待帶 key 實測與步驟 3）

**現況**：用 Gemini 2.5 Flash 做翻譯，已關閉 thinking mode（`src/gemini/client.ts` 的 `thinkingConfig.thinkingBudget = 0`），單次翻譯延遲約 5 秒（優化前 7-12 秒）。這是通用 LLM 呼叫本身的延遲，比不上專用翻譯 API 的秒回速度。2026-09-18 起（Issue #52）Gemini 與 OpenAI 已經在同一個 provider 契約底下，webhook 與計費都不再直接認識任何一家，要接新 API 只需要多一個 adapter。

**方案：核心翻譯改用專用翻譯 API，Gemini 退居輔助角色（或整個換掉）**

候選 API：
- Google Cloud Translation API（v2/v3）
- DeepL API

優點：
- 延遲通常在幾百毫秒內，比 LLM 呼叫快一個量級
- 成本通常也更低

缺點 / trade-off：
- 純機器翻譯沒有「溫暖、尊重、不命令」這種語氣調整能力 —— [CLAUDE.md](CLAUDE.md) 要求的照護語氣，純翻譯 API 做不到，若要保留語氣可能還是得再過一層 LLM 潤飾，等於沒省到多少時間
- 危險訊號偵測（暈倒、跌倒、胸痛等）在 `src/translate/safetyGuard.ts` 用本地規則比對（Issue #82 後改成子句＋否定抑制的規則引擎，見 `docs/safety/danger-signal-detection.md`），不依賴 Gemini，換翻譯引擎不影響這塊，可以放心
- 多一組 API key/secret 要管理，多一個外部服務依賴

**如果之後要做，建議步驟**：
1. ✅ **已完成（2026-09-18，Issue #52）**：在 `src/translate/` 下加了翻譯 provider 抽象層——契約在 `src/translate/provider.ts`，Gemini／OpenAI adapter 在 `src/translate/providers/`，選路、fallback 與計價查詢在 `src/translate/providerRouter.ts`；設計說明見 [TECHNICAL.md](TECHNICAL.md)「翻譯 provider 抽象層」。新 provider 實作契約後加進 `TRANSLATION_PROVIDERS` 與 `TASK_PROVIDER_ORDER` 即可並存。純翻譯 API 的 adapter 要把 `capabilities.caregiverTone` 設成 `false`，router 會讓它可被比較腳本呼叫、但不會直接拿它的輸出回覆使用者。
2. 🟡 **adapter 與跑分整合已完成，待帶真實金鑰實測**：已新增 `src/translate/providers/googleTranslate.ts`（Google Cloud Translation API v2，`capabilities.caregiverTone: false`、`pricing: {}`、未進 `TASK_PROVIDER_ORDER`）並納入 `scripts/benchmark-translation.ts` 基準比較（缺 `GOOGLE_TRANSLATE_API_KEY` 時安全略過；有金鑰時並排比較硬性 PASS 率、延遲 ms 與差異題目輸出）。下一步是在本機帶真實 API key 實測家庭照護情境的延遲、口語與台灣用詞，判準與題庫見 [docs/quality/care-translation-benchmark.md](docs/quality/care-translation-benchmark.md)。
3. 如果品質夠但語氣生硬，評估「翻譯 API 出結果 + 一句固定的溫暖前綴/語尾」這種輕量後處理，不一定要整句重新丟給 LLM；做好這層並決定定價之後，才把該 provider 的 `caregiverTone` 翻成 `true`、補上 `pricing` 並加入 `TASK_PROVIDER_ORDER`

**暫緩原因（實測與步驟 3）**：需要新申請 API 帳號與 key，且可能影響翻譯語氣品質；架構抽象層（步驟 1）與 adapter／benchmark 接線（步驟 2 前置）已完成，待取得金鑰實測後再決定是否推進步驟 3。

## 自動告警（2026-07-02 已完成）

`src/ops/alert.ts` 透過 LINE Push API（`src/line/pushClient.ts`）通知開發者本人（`ALERT_LINE_USER_ID`，選填環境變數），範圍與理由見 [CLAUDE.md](CLAUDE.md)「Automatic alerting」段落——只針對「使用者完全收不到任何回覆」的兩種情境（`process_*_event_failed` 例外、`replyMessage()` 回傳 `false`），不是每個 Gemini 失敗都告警。

**已知取捨、未來如果要處理**：沒有資料庫，沒有做 debounce/dedup。如果 Gemini 或 LINE 發生大範圍中斷，短時間內可能連續收到多則重複告警訊息。以目前私人單一家庭的用量規模（一天頂多幾十次請求）可以接受，先不做節流。如果之後用量成長、或告警噪音真的造成困擾，可以考慮：
- 最簡單的做法：用 Cloudflare Workers 的全域變數做「同一個 isolate 內」的簡易節流（不保證跨 isolate 有效，但在低流量情境下可能已經夠用）
- 比較徹底的做法：需要某種共享狀態（KV 之類），但這會牴觸目前「MVP 不用資料庫」的原則，等於要重新評估這條規則，跟「定時提醒」那項的取捨類似

## 其他曾提到、還沒做的事

- **`npm run verify:audio` 手動驗證腳本（2026-07-02 規劃，已於 Issue #47 完成，2026-09-20 補記）**：語音功能的單元測試全部用假位元組 + mock Gemini 回應，不會發現「真實 Gemini API 對真實音檔的行為退化」。`scripts/verify-audio.ts` 已實作完成：直接 import `src/` 現有函式（`buildAudioTranscriptionPrompt`、`callGemini`、`detectLanguageMode`、`buildTranslationPrompt`、`formatAudioReply`），用 `scripts/fixtures/audio/` 下的中文/印尼文合成語音檔跑完整三段式流程，讀 `GEMINI_AUDIO_MODEL`／`GEMINI_TEXT_MODEL`（或 `GEMINI_MODEL` 退回值）而不是套用 library 預設模型，除了語言比對外還驗證逐字稿內容與重複輸出的迴圈偵測。需要顯式帶 `GEMINI_API_KEY` 才執行，不放進 `npm test` 與 CI，理由不變。詳見 `TECHNICAL.md`。

- **`npm run verify:photo` 手動驗證腳本（已完成）**：比照 `verify:audio`，`scripts/verify-photo.ts` 直接 import `buildPhotoTranslationPrompt`、`callGemini`、`OUTPUT_TOKEN_BUDGET.photo`（讀 `GEMINI_PHOTO_MODEL`／`GEMINI_MODEL`），搭配 `scripts/fixtures/photo/` 的三張全虛構合成圖片（繁體中文假藥袋、故意模糊圖、手寫風格雙語便條）手動驗證真實 Gemini 視覺辨識；純函式驗證規則抽在 `scripts/verifyPhotoRules.ts`（複用 `applyPhotoGuard`，並補強劑量不遺漏與模糊圖不捏造／重拍檢查），由 `test/scripts/verifyPhotoRules.test.ts` 跑在 `npm test` 中，但真實 API 呼叫需要顯式帶 `GEMINI_API_KEY` 才執行、不進 CI。詳見 `TECHNICAL.md`。

- **獨立測試用 LINE 官方帳號（2026-07-02 規劃，已建立，2026-09-20 補記）**：staging 應使用獨立的 LINE Channel 與獨立的 Cloudflare Workers 環境（`wrangler.jsonc` 的 `env.staging`，service 名稱 `bahasa-tw-bot-staging`），webhook 不再只指向 production。`env.staging` 的 D1 資料庫與 KV namespace 在公開範本 `wrangler.jsonc.example` 中為 placeholder（`<YOUR_STAGING_D1_DATABASE_ID>`／`<YOUR_STAGING_KV_NAMESPACE_ID>`），使用者須依 [`docs/ops/staging-data-isolation.md`](docs/ops/staging-data-isolation.md) 建立獨立 D1／KV 並填入未進版控的 `wrangler.jsonc` 或 GitHub Secrets。

- **定時提醒**（吃藥時間、回診提醒）：2026-07-01 的天馬行空發想裡提到，但故意沒做，因為需要：
  1. 重新啟用 Push API（跟現在的「一律 Reply API」規則衝突，之前為了別的原因〔雙訊息體驗不好〕已經 revert 過一次 Push API 的用法，這次會是不同的用途，需要重新評估）
  2. 某種排程機制——Cloudflare Workers 的 [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) 可以做固定時間觸發（例如每天 9:00、18:00），不需要資料庫，只要 wrangler.toml 設定固定時間表即可，符合「MVP 不用資料庫」的限制
  3. 但如果要做「使用者自訂提醒時間/內容」這種動態功能，就會需要儲存狀態，牴觸目前 no-DB 的原則，等於要重新評估這條規則
  - **如果之後要做，建議先從最簡單的版本開始**：固定時間、固定內容的每日提醒（寫死在 wrangler.toml 的 cron 設定裡），不要一開始就做「使用者自己設定提醒」這種需要資料庫的版本

## Telegram 通道與 Telegram Stars 收費（2026-09-27 規劃完成，尚未實作）

規劃書在 [docs/product/telegram-channel-and-stars-billing.md](docs/product/telegram-channel-and-stars-billing.md)，追蹤票 Epic #108（sub-issue #109–#112）。
**暫緩原因**：不是技術問題，是三件事要先拍板：(1) 收入是加密貨幣（Stars → TON → 台灣交易所），稅務與發票義務要會計師確認；
(2) Telegram 內數位服務只能用 Stars 收費，App 內購買的有效抽成約 35%，定價要選「成本安全線」還是「使用者價格對齊」；
(3) 還沒有證據顯示印尼看護與雇主在用 Telegram，要先問過真實使用者再寫程式。第一階段（#109，只做通道不收費）沒有這些阻擋，
可以在有餘裕時先做。

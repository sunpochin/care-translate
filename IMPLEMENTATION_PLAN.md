<!-- 檔案用途：記錄系統實作規劃與產運檢查清單，包含 webhook 流程、簽章驗證、模型呼叫、錯誤處理與測試缺口。 -->
<!-- 所在層：repository root，供維護者與 Agent 快速定位關鍵問題與設定來源。 -->
<!-- 主要關聯：webhook 流程對應 src/routes/webhook.ts，模型設定對應 src/translate/providerRouter.ts 與 wrangler.jsonc。 -->

# Implementation Plan — Production Readiness Review

寫於 2026-07-02，針對目前已上線、caretaker 正在實際使用的 bot 做一次系統性盤點：現況是什麼、還有哪些沒補的洞、優先順序是什麼。

## 1. Webhook flow

`LINE Platform → POST /webhook (src/routes/webhook.ts)`：

1. 讀 `x-line-signature` header 和 raw body
2. 驗證簽章（`src/line/signature.ts`），失敗回 401，流程結束
3. `JSON.parse(rawBody)` 解析成 `LineWebhookBody`
4. 過濾出純文字訊息事件（`src/line/eventParser.ts`），非文字/非 message 事件直接略過
5. 對每個保留下來的事件檢查白名單（`ALLOWED_USER_IDS`，選填）
6. 把實際翻譯 + 回覆的工作丟進 `c.executionCtx.waitUntil(processTextEvent(...))` 背景執行
7. 立刻回 200 給 LINE（不等背景工作做完）

這個「先回 200 再背景處理」的設計是 2026-07-01 修過的 bug（原本同步等 Gemini + Reply 導致 LINE 斷線、請求被 Cloudflare 標記 `Canceled`）留下的架構，不要改回同步等待。

## 2. LINE 簽章驗證在哪裡

`src/line/signature.ts` 的 `verifyLineSignature()`：用 `LINE_CHANNEL_SECRET` 對 **raw body**（不是 parsed JSON）算 HMAC-SHA256 + base64，跟 header 比對。空 secret 或缺 header 都直接回 `false`（fail closed），在 `src/routes/webhook.ts:37-41` 呼叫，是整個 handler 的第一道關卡，驗證失敗後面完全不執行。

## 3. 翻譯 provider 呼叫點

三個 webhook event handler（`processTextEvent`、`processAudioEvent`、`processPhotoEvent` 在 `src/webhook/` 裡）分別呼叫 `runTextTranslation`、`runAudioTranscription`、`runPhotoRecognition`（`src/translate/providerRouter.ts`），再由 router 依 `TASK_PROVIDER_ORDER` 依序嘗試 provider chain；只有 `src/translate/providers/gemini.ts` adapter 才會呼叫底層的 `src/gemini/client.ts` 的 `callGemini()`。組 prompt 用 `src/gemini/prompt.ts`。模型設定：

- **文字模型**：`GEMINI_TEXT_MODEL` 退回 `GEMINI_MODEL` 退回 `gemini-2.5-flash`（`src/gemini/client.ts:5` 程式碼預設）
- **語音模型**：`GEMINI_AUDIO_MODEL` 取值 `wrangler.jsonc` vars（預設 `gemini-3.6-flash`）
- **照片模型**：`GEMINI_PHOTO_MODEL` 取值 `wrangler.jsonc` vars（預設 `gemini-3.6-flash`）
- 文字也會先查 `OPENAI_TEXT_MODEL` 嘗試 OpenAI；當 `OPENAI_API_KEY` 存在且 OpenAI 可用時優先用 OpenAI，失敗才回退 Gemini
- 關閉 thinking（`thinkingConfig.thinkingBudget = 0`）換取速度
- `maxOutputTokens` 由各 provider adapter 依任務調整（見 `src/translate/providers/gemini.ts`）
- 429/503 最多重試 2 次，每次間隔 500ms
- 15 秒 abort timeout 是整個呼叫（含重試）的總預算，不是每次重試各自 15 秒

## 4. 錯誤處理現況

- 簽章不符 → 401，安全
- Gemini 呼叫任何失敗（HTTP 錯誤、逾時、空回應、內容被截斷）→ `callGemini` 內部全部吃下來回傳 `null`，`formatReply(null)` 給出道歉訊息，**一定會**送出某個回覆給使用者，不會靜默失敗
- LINE Reply 呼叫失敗 → 目前只是記 log（狀態碼，不含原文），不會重試
- **⚠️ 目前唯一真的會讓使用者完全收不到任何回覆的情境**：`processTextEvent` 整個函式沒有包 try/catch。如果 `replyMessage()` 內的 `fetch()` 本身拋出例外（不是回傳 `ok:false`，是真的 network-level throw，例如 DNS 失敗、TLS 錯誤），這個例外會讓丟進 `waitUntil` 的 promise reject，沒有人接住 —— caretaker 什麼都不會收到，也不會有道歉訊息，只有 Cloudflare 內部會記一個 unhandled rejection，不會出現在我們自己的 `safeLog` 裡。**這是這次盤點找到的真實 gap，已經動手修（見下方）。**
- `JSON.parse(rawBody)`（`src/routes/webhook.ts:43`）沒有 try/catch。LINE 平台送的 payload 理論上一定是合法 JSON，這個機率極低，先記錄不修。

## 5. 測試缺口

- ~~`processTextEvent` 拋出例外時沒有對應測試~~ → 已補（見下方修復）
- 沒有測試模擬 LINE 對同一個 event 重複送 webhook（LINE 在沒收到即時 200 時會重試；我們架構已經很快回 200，機率低，且沒做 event id 去重）
- 沒有速率限制（rate limiting）在 `/webhook` 上 —— 簽章驗證擋掉了非 LINE 來源，但這仍是額外一層防護的缺口，對目前私人單一家庭使用的規模來說優先度不高

## 優先順序與已完成項目

| 項目 | 風險 | 狀態 |
|---|---|---|
| `processTextEvent` 缺 try/catch，背景例外會讓使用者收不到任何回覆 | 高 | ✅ 已修（本次） |
| `JSON.parse` 沒防呆 | 低（LINE 平台保證送合法 JSON） | 暫不修，先記錄 |
| LINE webhook 重複送達沒去重 | 低（架構已快速回 200，機率低） | 暫不修，先記錄 |
| `/webhook` 沒有 rate limiting | 低（單一家庭私人使用規模） | 暫不修，先記錄 |
| 沒有自動告警，失敗都要人工查 log | 中 | ✅ 已修（2026-07-02，`src/ops/alert.ts`，只針對使用者完全收不到回覆的情境用 LINE Push 通知開發者，範圍與取捨見 [CLAUDE.md](CLAUDE.md)「Automatic alerting」段落） |

其餘曾討論但屬於「未來考慮」而非「production-safety 漏洞」的項目（換翻譯 API、獨立測試環境），記在 [TODO.md](TODO.md)，不重複列在這裡。

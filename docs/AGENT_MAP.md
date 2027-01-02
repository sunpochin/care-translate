<!-- 檔案用途：小範圍任務前的定位索引，列出各模組職責、入口點與對應測試，讓 Agent 不必每次重新爬整個 src/。 -->
<!-- 所在層：docs/，被 AGENTS.md「Scoped-change Fast Path」指定為開始搜尋前必讀的地圖。 -->
<!-- 主要關聯：詳細架構決策與資料流仍以 TECHNICAL.md 與 docs/ 下對應主題文件為準；本檔只做導航，過期內容以程式碼與那些文件為準。 -->

# Agent Map（模組定位索引）

用途：在動手搜尋前，先用這份表定位「這件事歸哪個檔案／目錄負責」與「改完要跑哪些測試」。
本檔**不取代**：`AGENTS.md`（規則）、`TECHNICAL.md`（架構決策與資料流細節）、`docs/` 下的主題文件。三者衝突時，以那三者為準，回頭更新本檔。

## 入口點

- `src/index.ts`：Hono app，掛載 `webhookRoute` / `healthRoute` / `paymentRoute`，本身不含業務邏輯。
- LINE webhook 進來：`POST /webhook` → `src/routes/webhook.ts`。
- 付款相關：`src/routes/payment.ts`（結帳頁、NewebPay callback、回傳頁）。
- 健康檢查：`src/routes/health.ts`。

## 依任務找檔案

| 想改的行為 | 先看這些檔案 | 對應測試 |
| --- | --- | --- |
| Webhook 驗簽、白名單過濾、事件分派 | `src/routes/webhook.ts`、`src/line/signature.ts`、`src/webhook/eventAccess.ts`、`src/line/eventParser.ts` | `test/routes/webhook.test.ts` |
| 陌生人一對一私訊被擋下時的「請到群組使用」提示（涵蓋貼圖等所有訊息種類） | `src/webhook/groupOnlyHint.ts`（判斷與送出）、`src/line/eventParser.ts` 的 `parseMessageEventSources`、`src/webhook/messages.ts` 的 `GROUP_ONLY_HINT_MESSAGE` | `test/webhook/groupOnlyHint.test.ts`、`test/routes/webhook.test.ts`、`test/line/eventParser.test.ts` |
| 群組首次拉入雙語新手引導卡（`join` 事件；`follow` 維持沉默） | `src/webhook/groupJoinHandler.ts`、`src/line/eventParser.ts` 的 `parseJoinEvents`、`src/line/flexMessage.ts` 的 `buildGroupJoinWelcomeFlexContainer` | `test/webhook/groupJoinHandler.test.ts`、`test/line/eventParser.test.ts`、`test/line/flexMessage.test.ts`、`test/routes/webhook.test.ts` |
| 文字訊息翻譯流程 | `src/webhook/textHandler.ts` → `src/translate/providerRouter.ts` | `test/webhook/textHandler.test.ts` |
| 極短窗對話上下文（`SHORT_CONTEXT_ENABLED`，KV 180s TTL，預設關閉） | `src/translate/shortContext.ts`、`src/config/env.ts`（`isShortContextEnabled`）、`src/gemini/prompt.ts` | `test/translate/shortContext.test.ts`、`test/gemini/prompt.test.ts`、`test/webhook/textHandler.test.ts` |
| 語音轉錄＋翻譯流程 | `src/webhook/audioHandler.ts`、`src/translate/audioReply.ts` | `test/webhook/audioHandler.test.ts`、`test/translate/audioReply.test.ts` |
| 照片 OCR／辨識流程、重點分區 Flex Card 與手動回歸驗證 | `src/webhook/photoHandler.ts`、`src/translate/photoGuard.ts`（四段解析、模糊重拍判斷、劑量／時間重點抽取與數字守門）、`src/line/flexMessage.ts` 的 `buildPhotoRecognitionFlexMessage`（含純文字 fallback）、`scripts/verify-photo.ts`、`scripts/verifyPhotoRules.ts`（fixtures 在 `scripts/fixtures/photo/`） | `test/webhook/photoHandler.test.ts`、`test/translate/photoGuard.test.ts`、`test/line/flexMessage.test.ts`、`test/scripts/verifyPhotoRules.test.ts` |
| `/用量` `/常用語` `/加值` `/訂閱` `/說明` 等指令 | `src/webhook/textCommands.ts`、`src/line/flexMessage.ts`（`/常用語` 讀 `src/translate/commonPhrases.ts`） | `test/webhook/textCommands.test.ts`、`test/line/flexMessage.test.ts` |
| 新增／調整翻譯 provider（Gemini、OpenAI、Google Translate 基準對照…）與熔斷策略 | `src/translate/provider.ts`（契約＋失敗分類）、`src/translate/providers/*.ts`（adapter，含 `googleTranslate.ts`）、`src/translate/circuitBreaker.ts`（in-isolate 熔斷器）、`src/translate/providerRouter.ts`（選路＋fallback＋熔斷跳過）、`scripts/benchmark-translation.ts`（基準對照，直接呼叫 adapter） | `test/translate/provider*.test.ts`、`test/translate/circuitBreaker.test.ts`、`test/translate/providers/*.test.ts`、`test/scripts/benchmarkTranslationJudge.test.ts` |
| Gemini／OpenAI 實際 API 呼叫、prompt | `src/gemini/client.ts`、`src/gemini/prompt.ts`、`src/openai/client.ts` | `test/gemini/*.test.ts`、`test/openai/client.test.ts` |
| 常用短句本地翻譯（免費、不叫模型） | `src/translate/commonPhrases.ts` | `test/translate/commonPhrases.test.ts` |
| 語言偵測、輸出格式化 | `src/translate/languageDetect.ts`、`src/translate/formatter.ts` | 對應同名 `test/translate/*.test.ts` |
| 照護危險訊號偵測（緊急提示附加） | `src/translate/safetyGuard.ts`，類別清單、抑制規則與待拍板項目見 [`docs/safety/danger-signal-detection.md`](safety/danger-signal-detection.md)；語料在 `scripts/fixtures/safety/danger-signals-v0.json` | `test/translate/safetyGuard.test.ts` |
| AI 照護評測與安全規則互動面板（Nuxt 3 + Vue 3 公開唯讀 SSG） | `apps/eval-viewer/`（共用根目錄 `scripts/benchmarkRules.ts`、`src/translate/safetyGuard.ts` 與 `scripts/fixtures/`），三層指標統計在 `apps/eval-viewer/utils/reportMetrics.ts`；GitHub Pages 自動部署在 `.github/workflows/deploy-eval-viewer.yml` | `apps/eval-viewer/tests/*.test.ts`（於 `apps/eval-viewer` 執行 `npm test` 與 `npm run typecheck`） |
| 管理者 `/後台` 統計（用戶數、活躍、用量排行，只限 `ALERT_LINE_USER_ID` 本人 1:1） | `src/webhook/textCommands.ts`（權限閘門）、`src/db/adminStats.ts`（唯讀 SQL）、`src/line/flexMessage.ts` 的 `buildAdminStatsFlexContainer` | `test/webhook/adminCommand.test.ts`、`test/db/adminStats.test.ts`（真 D1） |
| 計費／扣量單一入口 | `src/billing/metering.ts`（唯一扣量入口，價格查 provider，不自行推算） | `test/billing/metering.test.ts`、`test/webhook/quotaMetering.test.ts` |
| 配額檢查、餘額不足文案、低餘額提醒節流、跨月重置、權益到期降級 | `src/auth/quota.ts` | `test/auth/quota.test.ts`（假 D1）、`test/auth/quotaMonthlyReset.test.ts`（真 D1，跨月補回免費額度）、`test/auth/quotaEntitlement.test.ts`（真 D1，訂閱權益） |
| 白名單（群組／使用者）與無限額度名單 | `src/auth/allowedGroups.ts`、`src/auth/allowedUsers.ts` | `test/auth/allowedGroups.test.ts`、`test/auth/allowedUsers.test.ts` |
| 用量帳本（credit/debit、冪等扣款） | `src/db/ledger.ts`，`changes()` 語義與冪等邊界的查證結論見 TECHNICAL.md「扣量帳本冪等邊界的對抗式審查（Issue #83）」 | `test/db/ledger.test.ts`（假 D1）、`test/db/ledgerD1.test.ts`（真 D1，重送／餘額不足／外鍵前提） |
| 訂單／用量包商品 | `src/db/orders.ts`、`src/db/products.ts`、`src/db/schema.sql`（D1 schema，`IF NOT EXISTS` 累加式） | `test/db/orders.test.ts` |
| 每戶每月加值上限 NT$50（台北時間月界線、pending 保留 30 分鐘） | `src/billing/topUpCap.ts`（規則）、`src/db/orders.ts` 的 `createPrepaidOrder`／`getMonthlyTopUpUsage`（條件式建單與加總）、`src/routes/payment.ts`（結帳頁、409 說明頁、推播提醒），設計見 TECHNICAL.md「每戶每月加值上限 NT$50（Issue #117）」 | `test/billing/topUpCap.test.ts`、`test/db/orders.test.ts`（真 D1）、`test/routes/payment.test.ts` |
| 訂閱權益（premium）授予、撤銷、到期判定 | `src/db/entitlements.ts`（append-only 權益帳本；開通一律走 `grantSubscription`），設計與階段路線見 [`docs/product/entitlement-model.md`](product/entitlement-model.md) | `test/db/entitlements.test.ts`（真 D1）、`test/auth/quotaEntitlement.test.ts`（真 D1，到期降級與只降不升） |
| 藍新金流（NewebPay）串接、簽章、callback 狀態機 | `src/payment/newebpay.ts`、`src/routes/payment.ts`，詳細狀態機見 [`docs/payment/newebpay-prepaid.md`](payment/newebpay-prepaid.md) | `test/payment/newebpay.test.ts`、`test/routes/payment.test.ts` |
| LINE API 呼叫（回覆、推播、抓內容） | `src/line/replyClient.ts`、`src/line/pushClient.ts`、`src/line/contentClient.ts` | 對應同名 `test/line/*.test.ts` |
| LINE 雙語圖文選單（Rich Menu）規格、SVG 與部署腳本 | `src/line/richMenu.ts`、`scripts/setup-rich-menu.ts`，操作手冊見 [`docs/ops/rich-menu.md`](ops/rich-menu.md) | `test/line/richMenu.test.ts`、`test/scripts/setupRichMenu.test.ts` |
| 失敗告警（LINE 推播給 owner） | `src/ops/alert.ts`（`sendAlert`；高頻失敗用 `sendThrottledAlert` 15 分鐘節流），統一走 `src/webhook/replyWithAlert.ts` 的固定順序 | `test/ops/alert.test.ts`、`test/auth/quotaDbFailureAlert.test.ts` |
| 翻譯金絲雀（排程主動探測、瞬斷抑制、KV 連續失敗計數與恢復通知） | `src/ops/canary.ts`、`src/config/env.ts`（`CANARY_ENABLED`、`CANARY_FAILURE_THRESHOLD`）、`src/index.ts`（`scheduled`） | `test/ops/canary.test.ts`、`test/ops/scheduled.test.ts` |
| Log 不得外洩個資的邊界 | `src/privacy/logGuard.ts` | `test/privacy/logGuard.test.ts` |
| 環境變數與 Cloudflare bindings 型別 | `src/config/env.ts` | — |
| 雙語系統文案（婉拒、語音上限提示等） | `src/webhook/messages.ts` | — |

## 三條 webhook 流程共同的骨架

```
LINE Platform → POST /webhook (src/routes/webhook.ts)
  ├─ verifyLineSignature（失敗 401，之後不執行）
  ├─ parseTextEvents / parseAudioEvents / parseImageEvents
  ├─ parseMessageEventSources：所有訊息種類中被擋下的 1:1 私訊且群組開放 → 回「請到群組使用」提示（groupOnlyHint.ts）
  ├─ isEventAllowed（群組看群組白名單、1:1 看使用者白名單）
  └─ waitUntil(...) 後立刻回 200，背景處理：
       ├─ processTextEvent  → handleTextCommand → readPhotoAndReply
       ├─ processAudioEvent
       └─ processPhotoEvent
```

「先回 200 再背景處理」是既有架構決定，不得改回同步等待；細節見 TECHNICAL.md「Webhook 模組拆分（Issue #51）」。

## 翻譯 provider 抽象層（一句話版）

`webhook/*Handler.ts` 呼叫 `providerRouter` 依任務（text／audio／photo）取得已設定、支援該任務、且 `caregiverTone: true` 的 provider chain，依序試到第一個成功；`metering.ts` 的預估價與實際計費都透過 router 查各 provider 的 `pricing`，不自行猜測。`google_translate` 已登錄於 `TRANSLATION_PROVIDERS` 供 `scripts/benchmark-translation.ts` 基準對照，但因 `caregiverTone: false`、`pricing: {}` 且未進 `TASK_PROVIDER_ORDER`，不影響正式流量。完整設計與 rejected alternatives 見 TECHNICAL.md「翻譯 provider 抽象層（Issue #52）」。

## 何時這份地圖不夠用

- 任務涉及 auth／權限、D1 migration／資料模型、付款／配額、健康安全、PII、發布、依賴或跨 feature 架構 → 不適用 Scoped-change Fast Path，需完整讀 `AGENTS.md` 對應章節與相關 `docs/`（完整排除清單見 [AGENTS.md](../AGENTS.md) 「Scoped-change Fast Path」）。
- 找不到對應列的行為，或懷疑本表已過期 → 用 `rg`／`git log` 確認現況後，順手更新這份地圖。

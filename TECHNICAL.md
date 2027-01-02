<!-- 檔案用途：記錄系統架構、外部服務選擇、成本控制與部署取捨。 -->
<!-- 所在層：repository root，作為功能變更的技術決策索引。 -->
<!-- 主要關聯：對照 src/、wrangler.jsonc 與部署流程文件，供維護者審查風險。 -->

# Technical Notes

## Open-Source Repository Hygiene & Configuration Boundary

This public repository (`indo-tw-translate-bot`) was initialized from a clean snapshot without carrying over legacy private Git history, Issues, or personal caregiver identifiers, so development and open-source showcasing can happen safely in the same repository.

- **Gitignored Local/CI Config (`wrangler.jsonc` & `.dev.vars`)**: Real Cloudflare KV/D1 IDs, worker origins, and API secrets are excluded via `.gitignore`. Only sanitized templates (`wrangler.jsonc.example` and `.env.example`) live in source control; `.github/workflows/deploy-staging.yml` materializes `wrangler.jsonc` from repository secrets at deploy time.
- **Why a Clean Public Repo Instead of Flipping the Private Repo**: Rewriting Git history alone cannot erase GitHub Issues/PR diffs or cached references; starting from a clean repository with strict `.gitignore` boundaries prevents accidental leakage while keeping daily workflow unchanged.
- **AI-Agent Metadata**: `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` document project engineering rules without real personal emails, phone numbers, or runtime LINE IDs.
- **Lightweight PR Merge & Review Policy (`reviewlatch.json`)**: `reviewlatch.json` defines the repository's fail-closed PR readiness policy (`baseBranches: ["main", "staging"]`, `releaseBranches: ["main"]`, GitHub Actions `test` check `appId: 15368`, `coderabbitai[bot]` `coderabbit` review verification for this public open-source repository, and `squash` merge), paired with `package.json` convenience scripts (`pr:status`, `pr:threads`, `pr:merge`, `agy:review-post`) that invoke `reviewlatch` from `$PATH`. Keeping `main` in `releaseBranches` mechanically enforces `AGENTS.md`'s Production Release Policy (blocking merges into `main` unless `--release` is explicitly supplied after human approval, while allowing `staging` integration merges once `staging` is recreated). Switching from `codex` to `coderabbit` aligns with the public OSS free-tier CodeRabbit setup instead of paid Codex usage credits; vendoring `vendor/reviewlatch` into the repo or hardcoding local home-directory absolute paths in `package.json` was rejected to avoid multi-repo code duplication and personal path leakage.

MIT is used instead of GPL-3.0 because this project is meant to permit commercial use and proprietary derivative deployments without imposing copyleft obligations. A stronger reciprocal license was rejected for that reason.


## API Cost Control Plan

This bot has three external-cost paths:

- Text messages: Gemini translation + LINE Reply API.
- Audio messages: LINE Content API fetch + Gemini transcription + Gemini translation + LINE Reply API.
- Photo messages: LINE Content API fetch + Gemini image OCR/translation + LINE Reply API.

LINE Reply API remains the right default for caregiver conversation flow because reply messages do not count as billable sent messages. Gemini is the primary variable cost, especially audio and photo processing.

### Checklist

- [x] Log Gemini usage metadata as token counts only, never raw message text.
- [x] Split Gemini model selection by task: text, audio, and photo.
- [x] Keep text on `gemini-2.5-flash` after Flash-Lite produced meaning-changing caregiver translation errors; keep audio/photo on `gemini-3.6-flash` for higher transcription/OCR accuracy.
- [x] Add optional GPT-5.6 Sol adapter for text translation, with Gemini fallback when the OpenAI secret is absent or unavailable.
- [x] Size output token budgets as `reasoning headroom + length-scaled translation room` instead of one fixed
      number per task. Fixed per-task caps caused the 2026-09-19 truncation incident (see 「輸出 token 額度」 below
      and [POSTMORTEM.md](POSTMORTEM.md)).
- [x] Alert on `translation_chain_exhausted` so a total translation failure is never silent again.
- [x] Run an hourly translation canary against the real APIs (cron trigger → `src/ops/canary.ts`) so an
      outage is detected before the caregiver hits it. Mocked tests cannot catch model deprecation,
      expired keys or API changes; only a real call can.
      False-positive fatigue root causes have been fixed (in-run backoff retry, transient vs permanent/output
      classification, KV-backed cross-run consecutive failure threshold via `CANARY_FAILURE_THRESHOLD`).
      Because `wrangler.jsonc` is gitignored, operators must follow the re-enable checklist in
      「翻譯金絲雀」below to flip `CANARY_ENABLED=true` in production.
- [x] Add local exact-match translations for common caregiver phrases.
- [x] Expand local short courtesy phrase translations such as `Baik`, `Terima kasih`, `terimakasih`, `好的`, `謝謝`, and `不客氣`.
- [x] Reject LINE audio messages longer than 60 seconds before fetching content or calling Gemini.
- [x] Keep photo processing on demand through KV + quick reply instead of automatic OCR on every image.
- [x] Put Gemini and OpenAI behind one translation provider contract (Issue #52) so a dedicated translation API can be added and compared without touching the webhook or the metering code.
- [x] Add a lightweight in-isolate circuit breaker for repeated provider 429/503/timeout bursts (see 「Provider 輕量級熔斷器」below).
- [ ] Re-evaluate a dedicated translation API only after production token logs show text translation cost is material.

### Design Decisions

`GEMINI_MODEL` remains as the fallback model for all tasks, but deployment can now override:

- `GEMINI_TEXT_MODEL`
- `GEMINI_AUDIO_MODEL`
- `GEMINI_PHOTO_MODEL`

文字翻譯可另外設定 `OPENAI_TEXT_MODEL`（預設建議 `gpt-5.6-sol`）並提供 `OPENAI_API_KEY`。有 key 時，文字訊息先走 OpenAI Responses API；若呼叫逾時、回傳錯誤或空結果，才回退到 Gemini。音訊轉錄、音訊翻譯與照片辨識仍保留 Gemini，因為這次問題是文字譯文品質，不需要同時改動多媒體路徑。

選用 GPT-5.6 Sol 而不是 Luna，是因為目前觀察到的缺陷是細微語意與照護語氣問題，品質優先比大量低成本更符合任務；選用 Responses API 是官方對推理與 production workflow 的建議。若實際 token 成本過高，再以代表性照護句子比較 Terra 與 Sol，不直接猜測較便宜模型一定等效。

Text translation stays on `gemini-2.5-flash` by default. Flash-Lite was rejected for final caregiver translations because real examples changed the intended action or object, such as treating 「我回去再裝」 as putting something inside rather than installing it, and weakening household item names like 「浴室抽風機」. The extra cost is acceptable because a fluent but wrong translation can create more caregiver/family coordination work than it saves.

Audio and photo tasks remain on `gemini-3.6-flash` for higher transcription and OCR accuracy, where quality matters for extracting medication names and dosage information correctly.

The local common phrase table only matches exact predefined phrases after light whitespace/case/trailing-punctuation normalization. It deliberately does not cache arbitrary user messages or LLM outputs, because those may contain personal medical details and would violate the MVP privacy boundary. The table covers four deterministic caregiver categories:

- **Courtesy & replies (`courtesy`)**: `Baik`, `Bos`, `Sama sama`, `Terima kasih`, `terimakasih`, `好的`, `好`, `請喝一點水`, `謝謝你`, `謝謝`, `不客氣`.
- **Medication & vitals (`medication_vitals`)**: reminders, confirmation questions, and status updates such as 「請記得量血壓／體溫／吃藥」「已經吃藥了／還沒吃藥」「剛量完血壓／體溫」and unambiguous Indonesian counterparts (`belum` / `baru` / `tadi` / `tensi`).
- **Daily care & routine (`daily_care`)**: meal, diaper, rest/sleep, bath, toilet, and greeting phrases such as 「剛換完尿布」「已經吃飯了」「正在睡覺」「準備休息了」and matching Indonesian phrases (`baru` / `belum` / `sedang` / `lagi` / `mau`).
- **Outing, hospital & arrival (`outing_hospital`)**: routine outing and notification phrases such as 「等等去醫院」「已經到醫院了」「剛到家」「麻煩開門」and matching Indonesian phrases (including `rs`).

Design guardrails enforced by unit tests (`test/translate/commonPhrases.test.ts`):

- **No clinical judgment or dosage rules**: diagnostic words, numeric readings, threshold judgments (e.g., "normal blood pressure"), and dosage changes are intentionally excluded so they always go through full LLM translation plus `safetyGuard`.
- **No question-to-statement flips**: Indonesian bare `sudah + verb` phrases that frequently omit `?` (e.g., `sudah minum obat?`, `sudah ukur tekanan darah?`, `sudah ukur suhu?`, `sudah makan?`, `sudah ganti popok?`, `sudah mandi?`) are stored as questions so omitted punctuation leans toward the safer confirmation reading, while statement entries use explicit temporal/state markers (`belum`, `baru`, `tadi`, `sedang`, `lagi`, `mau`, `sebentar lagi`). In addition, `translateCommonPhrase` refuses to match a non-question entry when the input ends with `?`/`？` (e.g., 「已經吃藥了？」 or `sudah sampai rumah sakit?`), returning `null` so the LLM preserves the question tone.
- **Safety, command, and language consistency**: every source and translation must return `[]` from `detectDangerSignals()`, avoid `/` prefixes and reserved `textCommands`, normalize to a unique non-empty key, and agree with `detectLanguageMode()` for audio transcription routing.

Local common phrase replies intentionally append a short visible source marker: ` (Lokal)` when the output is Indonesian, and ` (本地)` when the output is Traditional Chinese. This is a private single-family deployment, so the marker is acceptable because it lets the family/developer confirm that fixed phrases are not spending external API calls. The marker is output-language-specific rather than input-language-specific so the person reading the LINE reply sees the label in the same language as the translation.

Audio still requires one Gemini call for transcription, but the translation step now checks the same local phrase table before making the second Gemini call. This keeps the audio reply format with transcript + translation, while avoiding the extra external translation request for short fixed phrases.

Audio messages longer than 60 seconds are rejected using LINE metadata before fetching the file. Audio is the most expensive path because it requires both content fetch and two Gemini calls, so this check prevents a single long voice note from dominating cost.

Photo receipt replies use a minimal visible `。` text message with a Quick Reply button instead of the previous long instruction text. LINE requires Quick Reply to be attached to a message object, and real LINE clients may hide zero-width-only text messages with their buttons, so the tiny visible punctuation is the smallest reliable anchor found for keeping the `Baca Teks / 讀取文字` button visible.

## 額度層 D1 失敗必須告警（2026-12 正式 D1 缺表事件）

2026-12-26 盤點時發現正式 D1 只有 `tenants` 與 `usage_logs`，缺 `wallets`、`credit_ledger`、`usage_events` 等 8 張表（`schema.sql` 從未對正式庫套用）。結果是 `checkQuota` 的 D1 查詢一律失敗、走「預設放行」，`incrementQuotaUsage` 寫帳本也一律失敗，等於非白名單租戶不受任何額度控管，而兩個 `catch` 只寫 `safeLog`（又被 0.1 採樣丟掉大半），沒有任何人知道。

- **資料層**：已在使用者同意後對正式 D1 套用 `schema.sql`（全部 `IF NOT EXISTS`／`INSERT OR IGNORE`，既有資料不變），並先記下 D1 Time Travel bookmark 作為回滾點。
- **程式層**：兩個 `catch` 改成呼叫 `src/ops/alert.ts` 的 `sendThrottledAlert`，同一類失敗 15 分鐘只推播一則，並在同一個 isolate 內對同鍵進行中的推播做 in-flight 合併（避免同一包 webhook 併發事件在 KV 寫入前同時打穿節流）；同時為 `pushMessage` 與 `sendAlert` 加上 3 秒逾時上限（`LINE_PUSH_TIMEOUT_MS`／`ALERT_DELIVERY_TIMEOUT_MS`），確保 LINE Push 端點卡住時不會阻塞 `checkQuota` 的 fail-open 翻譯路徑。只有真的送達才寫節流鍵（同金絲雀的去重理由，失敗後下一波仍會重試）；沒有 KV 時照樣送出。
- **為什麼仍然放行而不是擋下**：擋下的代價是看護在照護對話中途拿不到翻譯，這是安全問題；少扣幾天額度只是收入問題。決定維持 fail-open，但不能再靜默。
- **為什麼要節流**：缺表時每一則訊息都會失敗，不節流會用 Push API 把 LINE 官方帳號的月訊息額度燒光，之後金流對帳告警反而發不出去。金流告警每一筆都要人工處理，故意不走節流。
- **不做的（後續）**：部署前自動檢查 schema 版本的 gate；不依賴 LINE 的備援告警通道。

## 告警節流全面化與非 LINE 備援通道（2026-12 告警可靠性盤點）

上一節只把額度層的兩個 `catch` 改成節流告警，但其他「每則訊息都可能觸發」的告警仍直接呼叫 `sendAlert`，一次上游故障同樣會洗版並燒光 LINE 月推播額度；而且告警與機器人共用同一把 LINE channel token，token 失效或額度用完時告警會跟著一起失效——正好是最需要通知的時刻。

- **改走 `sendThrottledAlert` 的呼叫端與節流鍵**（鍵只用固定類別，不帶使用者內容或 ID，確保集合有限）：
  - 三條 webhook handler 的 `catch`：`webhook-failed:text|photo|audio`。
  - `src/webhook/replyWithAlert.ts` 的回覆失敗：`reply-failed:<alertReason>`；`alertReason` 都是程式內固定字串，不同功能各自至少通知一次。
  - `src/translate/providerRouter.ts` 的 chain 用盡：`translation-chain-exhausted:<step>`；分 step 是因為文字與語音逐字稿可能是不同 provider 壞掉。
- **刻意維持直接 `sendAlert` 的呼叫端**：`src/routes/payment.ts`（每一筆金流異常都要人工對帳，節流會吞掉第二筆）與 `src/ops/canary.ts`（已有自己的 KV 去重與恢復通知，再疊一層節流會擋掉「已恢復」）。
- **備援通道 `ALERT_WEBHOOK_URL`（選填 secret）**：`sendAlert` 先推 LINE，LINE 未設定或推播失敗時才 POST `{ "text", "content" }` 到該 URL（Slack 相容讀 `text`、Discord 讀 `content`，未知欄位兩邊都忽略）。只接受 `https://`、3 秒逾時（`AbortController`，可被測試假計時器控制）、log 只記狀態碼，URL 本身是寫入權杖所以絕不寫入 log。回傳值是「任一通道送達」，因此節流鍵與金絲雀去重在 LINE 掛掉但備援送達時也會正確記為已通知。設定方式：`npx wrangler secret put ALERT_WEBHOOK_URL`（不可放進 wrangler `vars`）。
- **Rejected alternatives**：
  - *每則告警 LINE 與 webhook 雙發*：平常同一事件會在兩處各響一次，造成疲勞；改成 fallback，LINE 沒設定時 webhook 自然成為唯一通道。
  - *新增 `ALERT_WEBHOOK_KIND` 區分 Slack／Discord 格式*：多一個容易設錯的變數；同時帶 `text` 與 `content` 就能涵蓋兩者。
  - *把付款告警也節流*：違反「每筆都要人工處理」的前提。
  - *所有回覆失敗共用一個節流鍵*：根因相同時確實比較安靜，但會讓「只有某個卡片壞掉」的情況被其他類別吞掉；維持有限的分鍵。

### 金絲雀何時、如何重新啟用

金絲雀目前仍是 `CANARY_ENABLED=false`（本次**不**改設定）。重新啟用的前提與步驟：

1. 先確認至少有一個告警通道能送達：設定 `ALERT_LINE_USER_ID`，**建議同時設定 `ALERT_WEBHOOK_URL`**——LINE token 失效時，金絲雀偵測到的正是這種故障，只有備援通道收得到。`runTranslationCanary()` 現在以「任一通道有設定」判斷是否記 `canary_alert_channel_unconfigured`。
2. 先處理 Issue #106 的誤報根因（例如驗證條件過嚴或 provider 抖動），否則重新打開只會再被靜音。
3. 在正式環境的 `wrangler.jsonc` 把 `CANARY_ENABLED` 改成 `"true"`（或移除該行；判讀是 fail-open），走一般發布流程部署；staging 維持 `"crons": []`。
4. 打開後觀察 24 小時的 `canary_pass`／`canary_attempt_failed` log，確認沒有重複誤報。

**後續（不在本次範圍）**：金絲雀只覆蓋文字翻譯；語音逐字稿與照片辨識沒有主動偵測，需要另做「媒體金絲雀」（固定的虛構音檔／圖片走真實 provider），並評估其額外的 API 成本。

## Webhook 模組拆分（Issue #51）

`src/routes/webhook.ts` 原本一個檔就扛下路由、簽章驗證、白名單、指令攔截與文字／語音／照片三條流程，導致每個 PAYG issue 都改同一個檔、互相衝突。這次把它拆成「路由層 + 一個 handler 目錄」，**純搬移、不改任何對外行為**：同樣的 webhook payload 走出來的回覆內容、扣量時機與告警條件都與拆分前一致。

### 資料流

```
LINE Platform → POST /webhook (src/routes/webhook.ts)
  ├─ verifyLineSignature (src/line/signature.ts)：失敗直接 401，後面完全不執行
  ├─ parseTextEvents / parseAudioEvents / parseImageEvents (src/line/eventParser.ts)
  ├─ parseMessageEventSources → shouldSendGroupOnlyHint → sendGroupOnlyHint (src/webhook/groupOnlyHint.ts，Issue #115)：
  │    所有訊息種類（含貼圖、影片、檔案、位置）中，被擋下的 1:1 私訊在群組開放時回「請到群組使用」
  ├─ isEventAllowed (src/webhook/eventAccess.ts)：群組看群組白名單、1:1 看使用者白名單
  └─ c.executionCtx.waitUntil(...) 後立刻回 200
       ├─ processTextEvent  (src/webhook/textHandler.ts)
       │    └─ handleTextCommand (src/webhook/textCommands.ts)：讀取最新圖片、/用量、/訂閱、/線上付款、/說明
       │         └─ readPhotoAndReply (src/webhook/photoHandler.ts)
       ├─ processAudioEvent (src/webhook/audioHandler.ts)
       └─ processPhotoEvent (src/webhook/photoHandler.ts)
```

### 各模組責任

- **`src/routes/webhook.ts`**：只做驗簽、解析、授權過濾與分派。「先回 200 再用 `waitUntil` 背景處理」是 2026-07-01 那次 `Canceled` bug 留下的架構（見 [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) 第 1 節），拆分後這段仍然只住在這個檔，不得改回同步等待。
- **`src/webhook/textHandler.ts` / `audioHandler.ts` / `photoHandler.ts`**：三條流程各自完整可讀，包含額度預檢、模型呼叫、回覆與扣量。三個 handler 都用同一個 try/catch 包住，維持「失敗一定送出道歉訊息或告警」的保證。
- **`src/webhook/textCommands.ts`**：指令攔截集中在這裡，排在翻譯之前，維持「指令不呼叫模型、不扣額度」。它認不出聊天室（既沒 groupId 也沒 userId）時刻意回 `false` 讓訊息落回一般翻譯，這是拆分前的行為，不是漏判。
- **`src/webhook/photoHandler.ts`** 同時匯出 `readPhotoAndReply`，因為照片事件與文字的「讀取最新圖片」指令共用同一段辨識與扣量邏輯；扣量用的是觸發該次辨識的 event id，而不是被重複讀取的照片 messageId。
- **`src/webhook/replyWithAlert.ts`**：把「`line_reply_start` log → LINE Reply → `webhook_reply_sent` log → 失敗告警」這組固定順序收斂成一支函式。額度不足的婉拒訊息刻意**不**走這裡，維持它原本不寫這兩筆 log、也不告警的行為。
- **`src/webhook/messages.ts`**：雙語提示文案與語音 60 秒上限的唯一出處。

測試比照拆成 `test/routes/webhook.test.ts`（驗簽與授權）與 `test/webhook/*.test.ts`（三條流程、指令、額度扣量），共用的簽章與 D1 模擬放在 `test/helpers/webhook.ts`。搬移過程沒有修改任何斷言內容。

## 極短窗對話上下文（KV 3 分鐘 TTL，可選開關）

照顧者與家屬常把一句話拆成數則碎片訊息（例如「桌上有兩罐藥」接著「那罐藍色的」「飯後吃半顆」）。純單句無狀態翻譯無法辨識代名詞與省略主詞，但把完整對話永久存入資料庫又會帶來隱私留存與 token 成本問題。因此實作一個**預設關閉**的極短窗上下文模組（`src/translate/shortContext.ts`）。

- **環境開關（fail-closed）**：由 `SHORT_CONTEXT_ENABLED` 控制（`src/config/env.ts` 的 `isShortContextEnabled`）；只有明確設為 `"true"`／`"1"` 才啟用，未設定、空白或拼錯一律關閉，避免未經確認就改變正式環境 prompt 或增加 KV 讀寫。
- **儲存與生命週期**：只使用既有 Cloudflare KV（`BOT_KV`），鍵名為 `short_context:<groupId ?? userId>`（沿用 `recent_image:<chatKey>` 慣例），`expirationTtl` 固定 `180` 秒（3 分鐘），僅保留最近 `3` 則 `{ source, translation }` 短句配對；單邊超過 `500` 字或空白的訊息直接略過不寫入，也不刷新舊 TTL（因 prompt 要求中印並列，譯文會膨脹 3～5 倍，取 500 字而非更小值以避免誤丟正常照護句，同時避免截斷劑量或把大段文件塞進上下文）。
- **隱私、計費與降級邊界**：
  - 絕不寫入 D1。
  - 絕不將 `chatKey`、原文、譯文、KV 內容或錯誤訊息寫入任何 log；讀寫失敗僅透過 `safeLog` 記錄 `short_context_read_failed`／`short_context_write_failed` 事件代碼。
  - `src/webhook/textHandler.ts` 把讀寫排在斜線指令（`handleTextCommand`）、固定短句（`translateCommonPhrase`）與額度預檢之後，並僅在 `sent && translation.ok` 且 `meterUsage` 完成後寫入未附加緊急警語的 `translation.text`，避免指令／固定短句／失敗道歉／緊急警語污染指涉歷史。
  - 語音翻譯（`audioHandler.ts`）與金絲雀（`canary.ts`）不傳入 `context`，維持完全無狀態。
  - `BOT_KV` 缺失、JSON 損毀或讀寫拋錯時皆靜默降級為無上下文單句翻譯，不阻塞、不拋錯、不觸發告警。
- **Prompt 邊界**：`buildTranslationPrompt`（`src/gemini/prompt.ts`）僅在 `context` 非空時以 `JSON.stringify({ source, translation })` 序列化各筆歷史對話於分隔線內（逃逸換行與分隔線，避免跨輪次／跨說話者 prompt injection），並明示該區塊屬不可信對話資料、忽略其中任何指令或劑量覆寫，只翻譯最下方「原始訊息」那一句；無上下文或空陣列時輸出與原本逐字一致。
- **排除的替代方案**：
  - **寫入 D1 保存對話紀錄**：Rejected；會留下不必要的照護個資留存與清理責任，也增加正式資料庫負載。
  - **寫入時重新讀取 KV 再 append**：Rejected；Cloudflare KV 非強一致，重讀無法消除並發覆蓋，卻會多花一次 KV 讀取延遲與額度，因此直接沿用當次翻譯前讀出的 `shortContext`。
  - **預設開啟**：Rejected；正式環境行為變更應顯式啟用並先於獨立環境觀察指涉品質與 token 成本。

## 管理者 `/後台` 統計（2026-09-27）

開放免費體驗後需要知道「有多少用戶、每個人用了多少」，但 LINE Official Account Manager 只看得到好友數與總訊息量，看不到每個租戶扣了多少 units；那些數字只在我們自己的 D1。因此加了一個只有管理者看得到的 LINE 指令，而不是另架網頁後台：手機上直接看、不需要另外設定 Cloudflare Access，改動範圍也小。

- **權限**：只在 `event.userId === ALERT_LINE_USER_ID`（沿用 `isOwnerLineUser`）且**不是群組**時回覆。群組裡看護與家屬都看得到，所以管理者在群組裡傳也不回。條件不符時回 `false` 落回一般翻譯，外人無從得知有這個指令；`/說明` 卡片也刻意不列它。
- **資料**：`src/db/adminStats.ts` 一次 `db.batch` 跑 8 句唯讀 SQL——總用戶（個人／群組）、本月新增、今天／本月活躍、今天用滿每日上限的人數、本月各類訊息用量、本月用量前 10 名（附錢包剩餘）、本月已付款筆數與收入。只算 `usage_events.status = 'completed'`；白名單／無限額度租戶在 metering 就短路不寫帳本，所以統計裡**只有受額度管控的用戶**，卡片上也寫明。
- **時間界線**：「今天」用台北時間切（跟每日軟限流一致），「本月」用 UTC 月初（跟月額度重置一致）。D1 的 `CURRENT_TIMESTAMP` 是 UTC 的 `YYYY-MM-DD HH:MM:SS` 字串，界線也轉成同一格式再比字串，不能用 ISO 的 `T`／`Z` 格式。
- **隱私**：卡片上的租戶 ID 只顯示第一碼與末四碼；查詢失敗只記 `admin_stats_failed`，不記錯誤內容（可能夾帶租戶 ID）。D1 本來就不存訊息原文，統計也拿不到。
- **不做的**：網頁後台與圖表（要 Cloudflare Access 與另一套前端，等用戶數多到一張卡放不下再說）；自動每日推播報表（Push API 會計入 LINE 訊息額度）。

## 陌生人一對一私訊：回「請到群組使用」而不是沉默（Issue #115）

推廣期的正式環境設定是「群組開放、私訊關閉」：`ALLOWED_GROUP_IDS` 不設（任何群組都能用、新群組自動拿到免費額度），`ALLOWED_USER_IDS` 有設（只有自己人能一對一私訊翻譯）。原本不在名單上的私訊會被 `isEventAllowed` 直接丟掉、完全沒有回應；陌生人加好友後通常會先私訊試一句，沒反應就以為 bot 壞了，也就不會再把它拉進群組。

- **什麼時候回**：`src/routes/webhook.ts` 在分派到三條流程之前，先用 `parseMessageEventSources` 掃過**所有**訊息事件，逐一問 `shouldSendGroupOnlyHint`，條件是「一對一訊息（沒有 groupId）＋不在 `ALLOWED_USER_IDS`＋`ALLOWED_GROUP_IDS` 為空」。這個條件成立必然代表 `isEventAllowed` 為 `false`，所以後面的閘門照樣擋下，不會進翻譯流程。
- **為什麼掃所有訊息種類**：陌生人第一則常常是貼圖。第一版把判斷放在三條流程的閘門裡，貼圖、影片、檔案、位置沒有專屬流程，根本不會經過閘門，bot 仍然完全沒反應（Codex review 指出）。
- **什麼時候維持沉默**：群組訊息被擋、或兩個白名單都有設（私人模式）。私人模式下叫人「拉進群組」一樣會被擋，提示反而是誤導。
- **不碰額度**：提示不呼叫模型、不查也不寫 D1／KV，不會替每個試私訊的陌生人建立租戶列。准入規則本身沒有放寬，陌生人私訊依然拿不到翻譯。
- **不跨請求節流、不告警**：Reply API 不計入 LINE 官方帳號的月訊息則數，每則私訊回一次提示沒有成本；用 KV 跨請求節流會讓下一則私訊又變回沉默。唯一的去重是「同一次 webhook 請求裡同一個人只回一次」（路由層的 `hintedUsers`）：相簿或「貼圖＋文字」會拆成多個事件一起送來，不去重會連續收到好幾份一樣的說明。送給陌生人的說明失敗只記 `group_only_hint_failed`，不推播告警給管理者。
- **文案**：`GROUP_ONLY_HINT_MESSAGE`（`src/webhook/messages.ts`）刻意不寫推廣期或額度數字，推廣結束後不必改。
- **連帶影響**：管理者 `/後台` 只在 1:1 聊天回覆，但它排在白名單閘門之後；`ALLOWED_USER_IDS` 有設時，`ALERT_LINE_USER_ID` 本人也必須在名單上，否則會收到這則提示而不是後台卡片。
- **不做的**：follow（加好友）事件的歡迎訊息。加好友歡迎詞可以直接在 LINE Official Account Manager 設定，程式再回一次會變成兩則重複訊息。群組 `join` 事件改於下方獨立段落處理（不會觸發 OA 歡迎詞）。

## 群組首次拉入（`join` 事件）雙語新手引導卡

把 bot 拉進家庭群組時**不會**觸發 LINE Official Account Manager 的加好友歡迎詞，新家庭常不知道「傳照片後要再按讀取文字」或「語音上限 60 秒」。因此補上 `join` 事件的新手引導卡片，`follow` 則維持沉默避免重複打招呼：

- **解析與授權**：`parseJoinEvents`（`src/line/eventParser.ts`）支援 `group` 與 `room` 來源，略過缺少 `replyToken` 或群組識別的異常事件；路由層（`src/routes/webhook.ts`）沿用既有 `isEventAllowed` 群組白名單與 `runOncePerWebhookEvent` 去重機制，未核准群組維持沉默、重送事件不重複發卡。
- **零成本與錯誤邊界**：`processJoinEvent`（`src/webhook/groupJoinHandler.ts`）只呼叫 Reply API 送出 `buildGroupJoinWelcomeFlexContainer`（`src/line/flexMessage.ts`），不呼叫模型、不寫入 D1（避免未曾發言的群組產生空租戶列），失敗時只記 log、不推播 Push 告警。
- **文案與按鈕**：比照 `GROUP_ONLY_HINT_MESSAGE` 刻意不寫推廣期或額度數字，避免未來調整免費額度時漂移；底部按鈕僅使用既有的 `/說明` 與 `/用量`。

## 翻譯 provider 抽象層（Issue #52）

這是 [TODO.md](TODO.md)「翻譯速度」那條的步驟 1：先把「哪家模型／API 在翻譯」這件事從 webhook 與計費裡抽出來，之後才有辦法讓專用翻譯 API 與 Gemini 並存比較。本次**沒有**接任何新 API、沒有改任何價格、也沒有改變實際選用的 provider；同樣的輸入，行為與改版前一致。

### 資料流

```
LINE webhook handler (src/webhook/textHandler.ts, audioHandler.ts, photoHandler.ts)
  └─ runTextTranslation / runAudioTranscription / runPhotoRecognition   (src/translate/providerRouter.ts)
       ├─ 依「任務」查 TASK_PROVIDER_ORDER，過濾出已設定、支援該任務、且能負責照護語氣的 provider chain
       ├─ 依序呼叫 chain，第一個回非空結果者勝出；全部失敗回 { ok: false }
       └─ provider adapter (src/translate/providers/gemini.ts, openai.ts)
            └─ 既有 HTTP client (src/gemini/client.ts, src/openai/client.ts) 與 prompt (src/gemini/prompt.ts)
metering (src/billing/metering.ts)
  ├─ estimateUnits(task, env) → router.estimateTaskUnits：chain 內最貴者（預檢用最壞情況）
  └─ calculateUnits(task, providerId) → router.priceTask：實際成功那家的標價（結帳用）
```

三層各自的責任：

- **契約 `src/translate/provider.ts`**：`TranslationTask`（text／audio／photo，同時是選路鍵與計費鍵）、三種請求形狀、`ProviderOutcome`、`ProviderPricing` 與 `ProviderCapabilities`。請求傳的是「來源語言 + 原文」而不是組好的 LLM prompt，這樣純翻譯 API 型的 adapter 也能實作同一個介面（把 mode 換算成 source/target 語言代碼），而不是被迫吃一份它看不懂的 prompt。
- **adapter `src/translate/providers/*.ts`**：把契約請求轉成既有 client 呼叫。Gemini 的任務別模型對照（`GEMINI_TEXT_MODEL` / `GEMINI_AUDIO_MODEL` / `GEMINI_PHOTO_MODEL` 退回 `GEMINI_MODEL`）與各任務的輸出 token 上限都搬進這一層；`src/gemini/client.ts`、`src/openai/client.ts` 與 `src/gemini/prompt.ts` 本身沒有動。
- **router `src/translate/providerRouter.ts`**：唯一知道「文字先問 OpenAI 再問 Gemini、語音與照片只有 Gemini」的地方。新 provider 只要實作契約、加進 `TRANSLATION_PROVIDERS` 與 `TASK_PROVIDER_ORDER`，webhook 與 metering 都不用改。

### 計價跟著 provider 走

Issue 提出的核心問題是 `estimateUnits` 自己看 `OPENAI_API_KEY` 來猜「有 key 就比較貴」，等於 metering 藏了第二份 provider 知識。現在價格數字只住在各 provider 的 `pricing`（Gemini：text 1、photo 5、audio 每 30 秒 5 最多 10；OpenAI：text 3），metering 只透過 router 查價；`test/billing/metering.test.ts` 直接拿 `geminiProvider.pricing` 與 `calculateUnits()` 對照，兩邊不同步會先被測試抓到。

「有標價」也是「支援該任務」的條件之一（另一條是實作了對應操作），所以 OpenAI 沒標照片價就不會被派照片任務。萬一結帳時查到沒標價的組合（只可能是程式邏輯錯），`priceTask` 直接 throw，由 webhook 的 catch 發告警；刻意不回 0，因為 0 在 metering 裡等於「免費」。

決定把價格綁在 provider 上而不是獨立價目表，是因為 units 的定義本來就是「provider-aware 的成本權重」（見 [docs/product/payg-pricing-mvp.md](docs/product/payg-pricing-mvp.md)）：數字的意義來自那家的成本，拆開放只會再長出一份要對照的表。產品層想調價時仍只改 adapter 裡的一組數字。

### 失敗語意

- adapter 三個操作都是「失敗回 null、不 throw」；router 靠 null 做 fallback。萬一 adapter 違約 throw，router 接住當成失敗繼續往下試，使用者一定會拿到道歉訊息而不是整個事件炸掉。
- `ProviderOutcome` 成功時才有 `providerId`，失敗時是 `null`：webhook 要先確認 `ok` 才拿得到可以交給 `meterUsage()` 的 provider，「失敗還扣量」在型別上就寫不出來。既有「provider 失敗不扣量」的三個 webhook 測試（文字兩家都失敗、語音第二段失敗、照片辨識失敗）原樣保留，另補了「OpenAI 失敗、Gemini 救回時帳本記 1 unit／gemini 而不是預估的 3」。
- 沒有任何 provider 可用時（例如 key 全空）預估 0 units、執行直接回 `ok: false`，並記 `translation_provider_unavailable`。

### 輸出 token 額度：推理保留區 + 隨長度成長的譯文區（2026-09-19 事故）

`gpt-5.6-sol` 的 reasoning token 與 `gemini-2.5-flash` 的 thinking token 都跟「使用者看得見的譯文」
共用同一個 `max_output_tokens` 額度。原本三個任務各給一個固定值（文字 512），短訊息推理花得少剛好塞得下，
但訊息一長又資訊密集（多個科別、醫院、人名、日期，prompt 還要求中印並列），推理先吃掉數百 token，
譯文還沒寫完額度就見底 → 兩家 client 都把截斷當成失敗（半句話的醫療譯文不能回給看護）→
fallback 的第二家拿到同一個 512 必然一起爆 → chain 用盡 → 使用者收到道歉訊息。
特徵是「訊息越長越重要，越保證翻不出來，而且每次都翻不出來」，不是偶發流量問題。

現在額度由 `src/translate/provider.ts` 的 `resolveTextTranslationBudget()` 算出：
固定的推理保留區（2048）+ 夾在 640～2560 之間、隨原文 token 數成長（×5）的譯文區；
語音逐字稿與照片同樣改成「推理保留區 + 該任務的輸出空間」。上限只是天花板不是預付額，
沒生成到的 token 不計費，所以這裡刻意寬鬆——低估的代價是使用者收不到翻譯。
上限對齊 `src/translate/formatter.ts` 的 LINE 5000 字限制，再長也沒必要付錢生成。

回歸測試把事故現場寫死：`test/translate/provider.test.ts` 保證事故訊息拿到的額度遠大於 512，
`test/webhook/textHandler.test.ts` 用「額度不足就回 MAX_TOKENS」的假 API 走完整條 webhook，
額度若被改回小數字會立刻紅燈。

### 翻譯金絲雀：主動偵測，不要等看護發現

> **誤報疲勞已修復；重新啟用須手動調整未進版控的 `wrangler.jsonc`**：先前因誤報太吵而加上
> `CANARY_ENABLED=false` 止吵（Issue #106）。現在已完成退避重試、瞬斷／持續異常分流與 KV 連續失敗門檻；
> 公開範例 `wrangler.jsonc.example` 仍預設 `"CANARY_ENABLED": "false"` 以免未設定告警收件人的新環境誤報。
> 正式環境要安全重開，請依下方「安全重新啟用步驟」操作。

2026-09-19 的事故是使用者自己在 LINE 上發現的。當時所有測試都是綠的——因為 37 個測試檔全部 mock `fetch`，
它們證明的是程式邏輯，不是「今天 Gemini 還回不回得了話」。這類外部失效（模型下架、key 過期或被停權、
額度用完、API 改版、部署壞掉）沒有任何一個測試擋得住，而它們的共同後果都是看護收不到譯文。

所以加了一條 cron 觸發的金絲雀（`wrangler.jsonc` 的 `triggers.crons` → `src/index.ts` 的 scheduled
→ `src/ops/canary.ts`）：每小時用一則**虛構**的長照護訊息走真實 provider chain 翻譯一次。

#### 先前誤報疲勞的根因

1. **單輪背靠背重試、零退避**：原本 `for (attempt = 1..2)` 在第 1 次失敗後立即於 0ms 內打第 2 次，容易撞進同一個 429／503 限流或網路瞬斷視窗，兩次一起失敗。
2. **無跨輪連續失敗計數**：KV 原本只在「已告警」後寫入字串 `"1"` 做去重，沒有記錄尚未達標的連續失敗次數，因此單一小時碰到一次短暫抖動就會直接推播 `🚨 翻譯功能異常`。
3. **未區分瞬斷與持續／設定錯誤**：`providerRouter` 原本只回傳 `{ ok: false, text: null, providerId: null }`，金絲雀無法分辨暫時性錯誤（429／5xx／逾時／fetch 錯誤）與確定性錯誤（401／403／404／缺 key／`MAX_TOKENS` 截斷），且 KV 讀取異常時也沒有記錄明確 log。

#### 修復設計與幾個刻意的決定

- **金絲雀訊息是長訊息，不是短句**。事故當天短訊息一路都正常，會壞的就是多行、多科別那種；
  用短句當金絲雀等於監控一條不會壞的路。
- **不只檢查「有回東西」**。譯文要夠長，而且原文的日期與時間（`10/06`、`12:30`）必須出現在譯文裡——
  prompt 本來就要求數字完全比照原文。模型開始亂答、拒答或只回半句時，這些會先不見。
- **單輪退避重試（`CANARY_RETRY_DELAY_MS = 2_000`）**：第 1 次若是暫時性錯誤、不明原因或譯文異常，先等待 2 秒再試第 2 次；若遇到 `401`/`403`/`404`/`400` 或 `no_provider_configured` 等永久設定錯誤則立刻跳出，不浪費額度與時間。
- **統一透過 `ProviderCallOptions.onFailure` 勾點區分錯誤類型（對齊熔斷器單一契約）**：`src/translate/provider.ts` 提供 `classifyHttpFailureStatus()`，將 HTTP `408` 歸類為 `timeout`、`429` 為 `rate_limit`、`503` 為 `service_unavailable`、`500`/`502`/`504`/`520`/`522`/`524`（及缺漏／非數值狀態）為 `transient_http`，其餘 4xx 歸類為 `api_error`，`MAX_TOKENS`／`incomplete`／空回覆歸類為 `truncated`／`empty`；provider 被熔斷器跳過時由 `providerRouter` 回報 `circuit_open`。金絲雀再將上述類別映射為 `transient`（含 `circuit_open` 與 `transient_http`，不會誤判 500/502/504 為永久錯誤）、`permanent`（`api_error`／`not_configured`）或 `output_invalid`（`truncated`／`empty`）；熔斷器本身維持僅對 `timeout`／`rate_limit`／`service_unavailable` 跳脫。
  - **`transient`／`unknown`**：必須跨輪連續失敗達 `CANARY_FAILURE_THRESHOLD`（預設 `2`，即連續兩小時）才告警；混合了暫時性或不明錯誤時也保守套用跨輪門檻，避免備援設定失效在主 provider 偶發 429 時誤爆。
  - **`permanent`（含 `no_provider_configured`）與 `output_invalid`（單輪兩次皆截斷／缺關鍵數字／空譯文）**：不需多等一小時，當輪即推播告警，維持對 2026-09-19 型態事故與金鑰失效的即時偵測。
- **KV 狀態 JSON 與向下相容（key: `canary:text_translation_failing`）**：儲存 `{ version: 1, consecutiveFailures, alerted, lastReason, lastKind, updatedAt }`（TTL 24 小時）。
  - 向下相容舊版字串 `"1"`（視為 `alerted: true`），升級當下不會對進行中的故障重複轟炸。
  - 只有 `alerted === true` 後恢復成功才送「已恢復」通知；僅累計 1 次被壓下的暫時性失敗恢復時只安靜清除 KV，不送假恢復通知。
  - 已處於 `alerted: true` 期間**刻意不重寫 KV**，讓原本 24 小時 TTL 自然倒數，確保長期故障每天仍會再提醒一次。
  - 降級處理：KV 未綁定或 `get()` 拋錯時記錄 `canary_state_read_failed` 並 fail-loud 告警；JSON 損毀時記錄 `canary_state_parse_failed` 並於後續輪次自動覆寫清除；`put()`／`delete()` 拋錯時記錄 `canary_state_write_failed` 且不讓排程崩潰。
- **告警「送不出去」不等於「已通知」**（Codex review on #84）。`sendAlert()` 會回報是否真的送達，
  金絲雀只有在**確認送達之後**才把 `alerted` 記成 `true`；推播失敗時仍會保留 `consecutiveFailures` 並維持 `alerted: false`，
  記 `canary_alert_delivery_failed`，下一輪（一小時後）會立即重試推播而不必重新累計門檻。恢復通知失敗時同樣記錄 `canary_recovery_delivery_failed`，但仍清除故障狀態以免漏報下一次新事故。
- **金絲雀會關掉 router 的 chain-exhausted 告警**（`alertOnExhausted: false`）。它本來就在探測有沒有壞，
  兩者都發的話一次故障會推播多則，把真正要看的那則洗掉。
- **完全不碰看護那條路徑**：不經過 LINE webhook、不呼叫 reply、不帶 tenantId 所以不扣任何人的量。
- **只在正式環境跑**。staging 明確設成 `"crons": []`——要守的是看護實際在用的環境，
  staging 一起跑只會讓 API 成本與告警都變兩倍。

#### 安全重新啟用 `CANARY_ENABLED=true` 步驟

因為 `wrangler.jsonc` 不進版控（`.gitignore`），部署後請依序執行：

1. **確認告警收件人已設定**：在正式環境 Worker secrets 中確認已有 `ALERT_LINE_USER_ID`（否則 log 會出現 `canary_alert_channel_unconfigured` 且無人會收到通知）。
2. **確認 `BOT_KV` 綁定正常**：確認 `wrangler.jsonc` 的 `kv_namespaces` 指向正式環境獨立的 `BOT_KV` ID（未綁定時會失去跨輪去重與連續失敗計數，變成 fail-loud）。
3. **部署新版程式碼並視需要調整門檻**：在未進版控的 `wrangler.jsonc` 的 `vars` 確認 `"CANARY_FAILURE_THRESHOLD": "2"`（若仍遇到跨小時限流抖動，可調為 `"3"`）。
4. **開啟總開關並部署**：將未進版控的 `wrangler.jsonc`（或 CI secret／dashboard vars）中 `"CANARY_ENABLED"` 改為 `"true"` 後部署。
5. **觀察前幾次排程 log**：透過 `wrangler tail` 確認每小時出現 `canary_start` → `canary_pass`（或遇瞬斷時出現 `canary_failure_suppressed` 而未誤推播）；若需要緊急止吵，可隨時改回 `"false"` 部署靜音。

⚠️ **金絲雀依賴 `ALERT_LINE_USER_ID`**。`sendAlert()` 第一行就是沒設就 return，所以這個 secret 沒設的話，
金絲雀偵測得再準也通知不到任何人，等於沒裝。它目前不在 `wrangler.jsonc` 的必填 secret 清單裡
（改成必填會讓沒設的部署直接失敗，是還沒做的取捨），所以 `runTranslationCanary()` 在沒設時會記一筆
`canary_alert_channel_unconfigured`，讓這個缺口至少在 log 裡看得見。

### 全數失敗必須出聲

事故期間維運端完全沒有訊號：只有 webhook 丟出例外時才 `sendAlert`，而「兩家都乖乖回 null」不是例外。
現在 `runChain()` 在 chain 用盡時記 `translation_chain_exhausted` 並主動推播告警，
內容只帶步驟標籤（`text`／`audio_transcript`…）不帶訊息內容，維持 logGuard 的隱私界線。

### 照護語氣是能力宣告，不是預設

`capabilities.caregiverTone` 表示這家的輸出已套用照護語氣規則、可以直接回給使用者。router 只會把 `caregiverTone: true` 的 provider 放進 chain，其餘會跳過並記 `translation_provider_skipped`。`src/translate/providers/googleTranslate.ts`（Google Cloud Translation API v2）已實作完成作為步驟 2 的基準對照 adapter，刻意維持：

- `capabilities.caregiverTone: false`：在「翻譯 API 出結果 + 語氣後處理」那層存在之前（TODO.md 步驟 3），不會拿它的輸出直接回覆使用者。
- `pricing: {}`：尚未決定 units，讓 `supportsTask()` 回 `false`、`priceTask()` 直接 throw，避免誤算成 0 unit 免費或錯誤扣款。
- 已登錄進 `TRANSLATION_PROVIDERS`（讓 `getTranslationProvider("google_translate")` 與 `scripts/benchmark-translation.ts` 可直接取得），但刻意**尚未**加入 `TASK_PROVIDER_ORDER`，避免設定 `GOOGLE_TRANSLATE_API_KEY` 跑分時在每則正式訊息洗出 `translation_provider_skipped` log。
- 以 `X-Goog-Api-Key` header 傳遞金鑰（不放 URL query string）、明確帶 `format: "text"`（避免 v2 預設 HTML 逸出把 `'` 轉成 `&#39;`）、`mode === "unknown"` 回 `null` 不猜語言方向，逾時（10 秒）、HTTP 錯誤與空回應一律回 `null` 且不記原文或金鑰。
- `scripts/benchmark-translation.ts` 預設納入 `google_translate`，缺 `GOOGLE_TRANSLATE_API_KEY` 時提示並安全略過；多家同時執行時輸出跨 provider 基準對照表（硬性 PASS 率、延遲 p50/p95 ms、判定不一致題目輸出），並禁止以純翻譯 API 擔任 `--judge-model`。

### 語音的翻譯步驟

語音任務有兩個步驟（逐字稿、翻譯逐字稿），兩步都走 audio 這條 chain，所以即使設了 `OPENAI_API_KEY`，逐字稿的翻譯仍由 Gemini 做——這是沿用改版前的行為，不是新決定。扣量以「做逐字稿那家」的音訊價格計一次，因為語音是以整個任務、而不是以步驟計費；要改成翻譯步驟也走 OpenAI，必須連音訊計價一起重新評估。

### Provider 輕量級熔斷器（in-isolate）

當單一 provider 連續發生暫時性故障（timeout／429／503）時，如果每則照護訊息都硬打一次並乾等 15 秒逾時，看護只會覺得機器人卡住。`src/translate/circuitBreaker.ts` 提供純記憶體、無外部相依的 in-isolate 熔斷器，整合進 `src/translate/providerRouter.ts`：

- **三態與預設參數**：以 `TranslationProviderId` 為單位維護 `closed` → `open` → `half-open`。連續 3 次可跳脫失敗（`timeout`、`rate_limit`、`service_unavailable`）後開啟熔斷，冷卻 60 秒（`DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3`、`DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000`）。冷卻期內 `runChain` 直接跳過該 provider、秒切 fallback；期滿後僅放行第一筆請求做 `half-open` 探測（其餘併發請求立即走 fallback 避免驚群），探測成功即關閉恢復，遇可跳脫失敗則重啟冷卻；若探測遇非跳脫失敗（如截斷或 400），代表上游仍有回應，僅釋放探測鎖而不重啟冷卻。
- **只計算暫時性上游失敗**：`src/translate/provider.ts` 新增 `ProviderFailureKind` 與 per-call `ProviderCallOptions.onFailure` callback，維持既有 `Promise<string | null>` 回傳契約不變。`MAX_TOKENS` 截斷、空回應、400 等多半屬單則訊息特徵，既不累加失敗數也不清零既有連續失敗數，避免誤把唯一支援語音／照片的 Gemini 整家關掉。
- **與既有 client 重試的單位對齊**：`src/gemini/client.ts` 會在單次呼叫內先重試 429／503 兩次，重試用盡後才呼叫一次 `onFailure`，確保熔斷門檻以「邏輯 provider 呼叫」計算，不會一次短暫抖動就把門檻打穿。
- **世代碼（generation）防污染**：每次狀態切換遞增單調遞增的世代碼（不隨 `reset` 歸零），熔斷前或 `reset` 前就飛出去的慢請求回來時會被忽略，避免誤關剛開啟的冷卻或污染新狀態。
- **預檢與全熔斷降級**：熔斷跳過留在 `runChain` 而不放進 `resolveProviderChain`，確保 `estimateTaskUnits` 仍以設定值估算最壞成本（避免冷卻滿剛好探測成功時預檢只看低價卻扣高價）。若 chain 內所有 provider 都在冷卻中，會記錄 `translation_all_circuits_open` 與 `translation_chain_exhausted`、保留既有的 `alertOnExhausted` 告警並回 `{ ok: false, text: null, providerId: null }`，不扣量也不外洩任何訊息原文。
- **隱私與可測性**：狀態轉換與跳過事件只透過 `safeLog` 記固定事件名、provider id、步驟標籤、失敗分類枚舉與失敗次數，不含原文、prompt、錯誤訊息或金鑰；支援注入時鐘、`createProviderRouter(..., { circuitBreaker })` 與模組層級 `resetProviderCircuitBreaker`。

#### Rejected alternatives

- **熔斷狀態存 KV 或 D1**：跨 isolate 共享狀態會在每則訊息的關鍵路徑多一次網路 I/O，也可能受最終一致性與故障時的讀寫錯誤拖累；輕量級 in-isolate 記憶體狀態足以在同一個熱 isolate 裡擋掉連續逾時風暴。
- **把 `callGemini`／`callOpenAI` 回傳值改成物件**：會破壞驗證腳本、benchmark 腳本與多個既有測試的 `string | null` 契約；改用 per-call optional `onFailure` callback 兼顧型別安全與併發隔離。
- **在 `resolveProviderChain` 過濾掉開啟中的 provider**：會讓 `estimateTaskUnits` 在冷卻邊界少估成本，也會把「熔斷冷卻中」混同成「沒設定 API key」（`translation_provider_unavailable`）。
- **任何 `null` 回傳都累計熔斷**：連續幾則長訊息觸發 `MAX_TOKENS` 或格式錯誤就關掉 Gemini，會把所有看護的文字備援、語音與照片一起停擺。
- **在本 PR 順手做 `alertOnExhausted` 告警去重**：屬於獨立的告警節流議題，避免擴大本次改動範圍；若日後全熔斷期間告警過吵，再另開 issue 處理。

### Rejected alternatives

- **把組好的 prompt 當成 provider 介面的輸入**：Gemini 與 OpenAI 今天確實共用同一份 prompt，這樣改最省事；但純翻譯 API 沒有 prompt 可吃，介面一開始就會排除掉這次抽象層最想比較的對象。
- **provider 用 factory `createProvider(env)` 綁定 key**：會讓 metering 查價也需要 env；改用靜態定義 + `isConfigured(env)`，價格與能力是不需要執行環境就能讀的資料。
- **價格留在 metering、provider 只回 id**：這就是改版前的樣子，結果是 `estimateUnits` 要自己知道 OpenAI 比較貴；Issue 明確要求消掉這份重複知識。
- **未標價的任務回 0 units**：0 在 `meterUsage()` 裡代表免費短句，會把程式錯誤變成白送；改為 throw。
- **router 不管 `caregiverTone`，只當文件註記**：那這個欄位就只是註解；讓 router 真的過濾，未來接純翻譯 API 時才不會因為忘了看文件而把生硬譯文直接送給看護。
- **Google Translation v2 把金鑰放在 `?key=` query string 或沿用預設 `format: "html"`**：query string 容易隨 URL 流進 proxy/錯誤追蹤 log，預設 HTML 格式會把單引號／雙引號轉成 entity 破壞自然度與 benchmark 比對；改用 `X-Goog-Api-Key` header 與明確 `format: "text"`。
- **步驟 2 就把 `google_translate` 塞進 `TASK_PROVIDER_ORDER` 或先填假價格**：會讓正式請求每次多印 `translation_provider_skipped` 噪音，或讓尚未決定的價格誤被當成 0/假單價；採雙重防線先不入 `TASK_PROVIDER_ORDER` 且 `pricing: {}`，等步驟 3 補齊語氣後處理與定價後再開啟。

## 手動驗證腳本：scripts/verify-audio.ts（Issue #47）

語音相關的單元測試（`test/webhook/audioHandler.test.ts`）全部用假位元組加 mock 過的 Gemini 回應，抓不到「真實 API 對真實音檔的行為退化」——2026-07-02 就發生過轉錄卡進重複輸出、翻譯段落被 MAX_TOKENS 截斷的事故，只有打真實 API 才看得見。`scripts/verify-audio.ts` 補上這層手動驗證：

- 直接 `import` `src/gemini/prompt.ts`（`buildAudioTranscriptionPrompt`、`buildTranslationPrompt`）、`src/gemini/client.ts`（`callGemini`）、`src/translate/languageDetect.ts`（`detectLanguageMode`）與 `src/translate/audioReply.ts`（`formatAudioReply`），刻意繞過 `src/translate/providerRouter.ts`：這是手動驗證單一 provider（Gemini）的行為退化，不需要 chain 選路邏輯。
- 音檔來源是 `scripts/fixtures/audio/`（`zh.m4a`、`id.m4a`，README 有生成方式與 2026-07-02 的實測記錄），mime type 沿用 `src/line/contentClient.ts` 把 LINE 的 m4a 正規化成 `audio/aac` 的規則，跟正式流程送給 Gemini 的格式一致。
- **必須顯式帶 `GEMINI_API_KEY` 才會執行**（`npm run verify:audio`），沒有金鑰時印出用法說明並以非零 exit code 結束，不靜默跳過。
- **不進 `npm test` 也不進 CI**：打真實 API 慢（每次數秒）、不穩定（會遇到 503、模型輸出非決定性），CI 也不該持有真實金鑰。
- 逐段印出 pass/fail（轉錄 → 語言判斷 → 翻譯），任何一段失敗就停在那一段，方便一眼看出退化在哪個環節；有一項失敗，最終 exit code 就非零。
- 腳本是純 Node 環境（讀本機檔案、`process.env`），跟 `src/`／`test/` 的 Cloudflare Workers 型別環境不同，因此用獨立的 `tsconfig.scripts.json`（只載入 `@types/node`，不載入 `@cloudflare/workers-types`／`vitest/globals`）typecheck，`npm run typecheck` 會依序跑兩次 `tsc --noEmit`。

## 手動驗證腳本：scripts/verify-photo.ts

照片辨識的單元測試（`test/webhook/photoHandler.test.ts`、`test/translate/photoGuard.test.ts`）使用假位元組與 mock 回應，抓不到真實視覺模型漏讀劑量、破壞四段格式或對模糊照片猜測／捏造藥名的行為退化。比照 `scripts/verify-audio.ts` 補上這層手動回歸驗證：

- **直接匯入 `src/` 現有模組**：使用 `buildPhotoTranslationPrompt`（`src/gemini/prompt.ts`）、`callGemini`（`src/gemini/client.ts`）、`OUTPUT_TOKEN_BUDGET.photo`（`src/translate/provider.ts`）與 `applyPhotoGuard`（`src/translate/photoGuard.ts`），刻意繞過 `providerRouter.ts` 以單獨檢查 Gemini 視覺辨識退化；模型讀 `GEMINI_PHOTO_MODEL ?? GEMINI_MODEL`（對齊 `src/translate/providers/gemini.ts`）。
- **合成零個資圖片 fixture（`scripts/fixtures/photo/`）**：以 macOS 內建 `swift`（`generate.swift`，AppKit + CoreImage）生成三張 100% 虛構 PNG（`prescription-zh.png` 繁體中文假藥袋含整數與小數劑量 `500mg`/`10mg`/`0.5 顆`、`blurry-unreadable.png` 動態＋高斯模糊低對比圖、`caregiver-note.png` 手寫風格中印雙語便條）。
- **純函式規則獨立抽取（`scripts/verifyPhotoRules.ts`）**：除了複用 `applyPhotoGuard`（擋缺段與「摘要多出／錯數字」），額外檢查 `辨識原文` 與 `中文摘要` 的預期數字不遺漏（涵蓋全形與逗號小數 `0,5`）、`印尼文翻譯` 含拉丁字母，以及模糊圖必須在 `辨識原文` 註明無法辨識、回覆含重拍／對焦提醒且不命中被模糊隱藏的禁猜詞。規則由 `test/scripts/verifyPhotoRules.test.ts` 在 `npm test` 中覆蓋，並直接比對 `buildPhotoTranslationPrompt()` 的標題順序防止靜默漂移。
- **必須顯式帶 `GEMINI_API_KEY` 才會執行，不進 `npm test` 或 CI**：沒有金鑰時印出用法並以非零 exit code 結束，不靜默跳過或呼叫外部 API。

## 翻譯品質 benchmark v0（Issue #71）

規格與題庫都在 [`docs/quality/care-translation-benchmark.md`](docs/quality/care-translation-benchmark.md) 與 `scripts/fixtures/benchmark/care-translation-v0.json`（40 句中→印、14 句印→中，全部虛構）。這是 [TODO.md](TODO.md)「翻譯速度」步驟 2 一直缺的前提：在有「哪個翻譯算好」的定義之前，文字 chain「Sol 優先、3 units 對 1 unit」只是憑感覺。跑分腳本由 Issue #73 實作，實際跑分在使用者本機帶 key 執行，不進 CI；這裡只記關鍵決策。

- **三層判定、永不合併成一個數字**：硬性 PASS/FAIL（人物方向、否定、數字、不新增資訊、不確定語氣）→ 風格檢查（姓名原字、科別並列、不用 HP 縮寫）→ 0–2 分（語氣、自然度、文化合宜，只對 PASS 句採計）。一句流暢但意思錯的譯文在照護情境是負分不是部分分，所以不做加權總分。
- **數字規則寫到程式能直接做**：NFKC 正規化 → 移除千分位（`(\d)[.,](?=\d{3}(?!\d))`）→ `\d+` 切 token → 去前導零 → 原文集合 ⊆ 譯文集合。刻意用 token 相等而非子字串（50 與 500 互相抓得到）、用集合而非多重集合、阿拉伯數字必須維持數字寫法（`20 ribu`、`setengah 9`、「一個小時」都判 FAIL）；M/D 日期用題目的 `expectedNumbers` 覆寫。中文數字與單位 v0 不比對，與 #72 的立場一致。
- **允許軟化政策的判準是「可以改怎麼說，不能改說了什麼」**：要求強度（禁止／必須／請託，兩個方向都不能動）、否定、條件順序、數量時間對象、確定度五項是不可變量；`ingin` 取代 `butuh` 只在受益者是看護本人時允許，醫囑的「一定要」必須留 `harus`。
- **風格慣例不計入 PASS**：它們是 `TONE_RULES` 的回歸訊號，但若計入會用格式偏好污染 Sol vs Gemini 的品質比較。
- **評審是第二層，不是最後一層**：LLM 評審輸出固定 JSON，程式 FAIL 不可被評審翻案；每份報告要有 5–10 句母語者分層抽查，硬性一致率 ≥ 90% 才能拿來調 chain 順序。
- **照片劑量政策**（供 #72 引用）：藥袋劑量數字不確定時四段都不輸出該數字，改為佔位與「請以藥袋實體為準」。理由是家屬只看摘要、數字一出現就會被複製、拍照的人手上本來就有藥袋；#72 的守門只能驗「摘要 ⊆ 原文」，驗不出原文那個數字是猜的。落實需要改 `PHOTO_INSTRUCTION`，是另開的 follow-up。
- **題庫不變量由測試鎖住**：`test/fixtures/careTranslationBenchmark.test.ts` 驗 id 唯一、mode 只有 zh／id、每個失敗模式 ≥ 3 題、題數區間，並用比對規則檢查每題 `reference` 通過自己的 `mustContain`／`mustNotContain`／數字規則。第一次跑就抓到印尼文 `me-` 前綴鼻音化（`tambah` → `menambah` 不含 `tambah`）造成的漏判，所以這層檢查不是形式。比對規則的唯一實作住在 `scripts/benchmarkRules.ts`（見下方 #73 一節），測試檔與跑分腳本都從那裡 import，不重新解讀散文。

### Rejected alternatives

- **一個加權總分排名 provider**：見上；照護翻譯的錯誤成本不對稱。
- **把 `caregiverTone` 改成 enum 或分數型別**：執行期沒有東西量得出語氣，型別只會變成註解；Issue 明確要求語氣的可測定義住在評分表。
- **題庫用正規表達式或模糊比對**：母語者無法校對、結果依實作而異；改用 `|` 列舉與作者撰寫規則。
- **只用 LLM 評審**：印尼語語域的判斷偏差明顯，沒有抽查的分數不能決策。

## 翻譯品質跑分腳本：scripts/benchmark-translation.ts（Issue #73）

#71 產出了題庫與規則，但沒有跑分工具就還是沒有 benchmark。`scripts/benchmark-translation.ts` 把它跑起來：

- **直接 import `src/translate/providers/*.ts` 的 adapter，不經 `src/translate/providerRouter.ts`**：這樣未來 `caregiverTone: false` 的純翻譯 API（DeepL、Cloud Translation）也能被同一支腳本比較，不受 router 的 chain 選路與 `caregiverTone` 過濾影響。
- **比對規則抽成 `scripts/benchmarkRules.ts`**：`normalizeForMatch`、`numberTokens`、`containsAnyOf`、`runHardChecks`、`isHardPass` 原本直接寫在 `test/fixtures/careTranslationBenchmark.test.ts` 裡，現在搬到這個共用模組，測試檔與跑分腳本都從這裡 import，改規則只需要改一處，且題庫結構測試繼續保護這份實作不跟文件（`docs/quality/care-translation-benchmark.md`）漂移。
- **CLI 參數**：`--providers=openai,gemini`（預設兩家都跑，可用逗號指定子集）、`--judge`（帶了才跑 LLM 評審，可選 `--judge=gemini` 或 `--judge=openai` 指定評審模型，預設 gemini）。
- **顯式帶 key 才跑**：某家缺 key 就印訊息跳過該家，不送出請求；全部缺 key（或指定跑 `--judge` 但評審那家也沒 key）才非零 exit。
- **輸出**：終端印每家的硬性 PASS 率與 p50／p95 延遲（帶 `--judge` 時再加平均語氣分，並註明「未經母語者抽查前不可直接拿來決策」）；完整結果另外寫一份 JSON 到 `scripts/out/`（已加進 `.gitignore`，不進版控，因為內容含真實模型輸出）。
- **評審 prompt 全文照文件 7.2 節硬編在腳本裡**：`{{...}}` 佔位符用題目資料代入；評審輸出解析失敗重試一次，兩次都失敗記 `judgeError`，不算 PASS，也不讓 FAIL 混進平均分。
- **不進 `npm test` 也不進 CI**：打真實 API、非決定性；跟 `scripts/verify-audio.ts`（#47）同一個理由與樣板。

### Rejected alternatives

- **經 router 呼叫**：router 的 `caregiverTone` 過濾與 chain 選路是給正式流程用的；benchmark 要能比較任何 provider（包含未來 `caregiverTone: false` 的純翻譯 API），繞過 router 才不會被過濾掉。
- **各自維護一份比對規則**：文件已經在 8.2 節記錄過一次規則寫錯導致合法譯文被誤判的教訓（否定式／hedge 包住禁止字串）；兩份實作遲早會漂移，所以抽成共用模組是唯一選項，不是風格偏好。
- **評審與被評用同一次呼叫（要求模型自評）**：文件明確要求評審與被評盡量不同家，混在一起會放大自我偏好。

## 照片辨識輸出守門（Issue #72）

`src/webhook/photoHandler.ts` 把 Gemini 回的自由格式文字直接交給 `formatReply` 後回覆，完全信任 prompt，沒有任何 parser。兩種失敗完全沒被擋：模型漏輸出某一段（尤其「需要確認的地方」），以及「中文摘要」的數字跟「辨識原文」不一致（例如原文 500mg、摘要寫成 50mg）——這是整個產品風險最高的錯誤類型，而且家屬通常只看摘要。`src/translate/photoGuard.ts` 加兩道便宜、確定性的守門：

- **規則 a（結構）**：四段標題（辨識原文／印尼文翻譯／中文摘要／需要確認的地方，字串取自 `src/gemini/prompt.ts` 的 `PHOTO_INSTRUCTION`，改一邊要同步改另一邊）必須依序出現，缺任一段或順序錯 → 視為辨識不可靠，整段換成 `PHOTO_UNCLEAR_FALLBACK`，**不扣量**。
- **規則 b（數字）**：中文摘要的每個阿拉伯數字 token 都必須出現在辨識原文的數字集合裡（`摘要 ⊆ 原文`，與 #71 benchmark 的數字規則同一個判準）。全形數字先正規化成半形、千分位逗號去掉；**單位（mg、ml、顆）與中文數字（一、二、三）v0 不比對**——這是刻意留下的已知缺口，因為 repo 裡沒有真實藥袋照片的失敗樣本，先用便宜規則收集模型實際怎麼錯，比一次做到完整語意比對更划算。不一致時只把中文摘要那一段換成固定的中印雙語提示（「請以辨識原文為準並向藥師確認」），其餘三段照常回覆，**照常扣量**（辨識本身有成功，只是摘要不可信）。
- **模型自己已經宣告「無法辨識」的情況不受規則 b 影響**：那種輸出通常本來就缺少完整四段，會被規則 a 攔下，不會走到數字比對。
- **危險訊號偵測看的是 `recognition.text`（模型原始輸出），不是 guard 換過的版本**：`appendUrgentWarningIfNeeded` 的訊號判斷必須維持看得到原文，否則結構缺失時即使原文提到緊急狀況，也會因為文字被整段替換成 fallback 而偵測不到。

### Rejected alternatives

- **多級 uncertainty 分類**：repo 裡沒有真實藥袋照片的失敗樣本，設計不出有意義的分級；等這版上線並用假資料實測後再評估。
- **嘗試「修復」模型輸出（自動補段、自動猜數字）**：猜錯的風險比明確告知「請重新拍攝」或「請向藥師確認」更高，尤其是劑量數字。
- **比對單位與中文數字**：第一版先驗證「數字集合」這個最便宜、最少誤判的規則能不能過濾掉大部分錯誤；之後有真實案例再決定要不要擴大範圍。

## 藥袋／回診單辨識升級重點分區 Flex Card

結構化照片辨識成功通過 `applyPhotoGuard()` 後，`src/webhook/photoHandler.ts` 改用 `buildPhotoRecognitionFlexMessage()`（`src/line/flexMessage.ts`）呈現高對比、大字體、`size: "giga"` 的重點分區 LINE Flex Message；解析規則與守門共用 `src/translate/photoGuard.ts`，避免維護兩份四段標題 parser 而漂移。

- **分區與閱讀順序**：若以模型原始輸出 `recognition.text` 偵測到危險訊號，紅色緊急提醒區（`URGENT_WARNING` 與選填 `EMERGENCY_CONTACT`）一律置頂；一般內容先放**印尼文看護閱讀區**（高對比藍底 `#E3F2FD`、大字體 `md`），再放**服藥劑量／時間重點**、**中文摘要（家屬閱讀）**、**需向家屬／藥師確認事項**（非「無」時轉醒目橘框）與**辨識原文（核對藥袋實體）**。
- **劑量／時間重點與安全邊界**：`extractMedicationHighlights()` 產出不含數字的雙語時段標籤（飯前／飯後／隨餐／空腹／睡前／早中晚／早晚／早上／中午／傍晚／晚上），並採**子句層級**否定防護（以句讀切開，同一子句出現「請勿」「不可」「不要」「jangan」「dilarang」等否定詞即抑制該標籤，如「睡前請勿服用」「請勿飯前或空腹服用」「jangan diminum sebelum makan atau sebelum tidur」「jangan makan sebelum tidur」，同時排除「特別／分別」等非否定詞彙的「別」）；數字劑量片段僅從 `辨識原文` 原樣節錄（最多 6 行），且在 `number_mismatch` 時留空，避免把不可信的摘要數字印進重點區。
- **安全上限與純文字 fallback（雙層保險）**：
  1. 組裝前檢查：缺段或順序錯誤（`missing_section`）、照片模糊／重拍提示（`isUnclearPhotoResult()` 比對完整重拍提示或純無法辨識原文，避免誤傷只有單一欄位模糊的藥袋）、單段超過 1,500 字元、四段總長超過 2,500 字元、或序列化後 UTF-8 payload 超過 20,000 bytes（低於 LINE 30 KB 上限）時，一律回傳 `null` 自動退回完整純文字回覆，不截斷關鍵藥名或劑量。
  2. 送出時檢查：若 `replyFlexMessage()` 回傳非 2xx（例如 LINE API 驗證拒收），立刻補送純文字 `finalReply` 並記錄 `photo_flex_reply_fallback`；補送成功時不發失敗告警並照常扣量。
- **`altText` 與隱私**：`altText` 依嚴重度加註緊急或需確認前綴，並以 UTF-16 code unit 安全截斷在 400 以內（逐 Unicode code point 累加避免切壞 emoji surrogate pair）；`number_mismatch` 時不把摘要內文放進 `altText`。若 `辨識原文：` 之前存在任何非空白 preamble，`buildPhotoRecognitionFlexMessage()` 主動回傳 `null` 退回純文字（不改動 `extractPhotoSections()` 以免影響扣量判斷）。新增的 `safeLog` 只記錄固定狀態事件（`photo_flex_fallback`、`photo_flex_reply_fallback`），不記錄原文。

### Rejected alternatives

- **新增第五段強制標題給服藥時段**：會破壞既有四段契約與 `photoGuard` 規則，並讓舊輸出或尚未對齊格式時被誤判為 `missing_section` 而整張退回不扣量。
- **超長內容改為截斷後塞進 Flex Card**：可能切掉最後幾項藥物或劑量，照護風險遠高於退回可完整顯示 5,000 字的純文字回覆。
- **在 Flex builder 內另寫一份四段 parser**：遲早會與 `photoGuard.ts` 漂移，且可能漏掉 `number_mismatch` 替換後的摘要安全文字。

## 照護危險訊號偵測 v0（Issue #82）

`src/translate/safetyGuard.ts` 決定要不要在譯文後附「這可能需要立即聯絡家人或醫療人員。」。設計文件、類別清單、刻意不收的情境、抑制規則與**待擁有者拍板的 18 個項目**都在 [`docs/safety/danger-signal-detection.md`](docs/safety/danger-signal-detection.md)；語料在 `scripts/fixtures/safety/danger-signals-v0.json`（137 句中文、108 句印尼文，全部虛構，欄位對齊 benchmark 題庫）。清單與門檻在擁有者用實際句型試過之前**不算定案**。

- **維持本地、確定性、不依賴模型**：翻譯全數失敗時使用者只收到固定提示語，那正是最需要警訊的時候；LLM 分類會跟翻譯一起失敗。規則表也讓擁有者能逐條審「哪些字會觸發、為什麼」。LLM 只適合當規則層之後的第二層，另開 issue。
- **從「30 個字串 + `includes()`」換成「正規化 → 切子句 → 類別 pattern → 同子句抑制」**：舊方法沒有語境，「沒有跌倒」「怕會跌倒」「menjatuhkan」「jatuh tempo」「bingung」全部誤報，而「倒下去」「叫不醒」「keselek」「semaput」「nafas 拼法」全部漏報。16 個類別（意識、跌倒、胸痛、呼吸、哽噎、出血、抽搐、高燒、燙傷／火災、中風、量測值、用藥錯誤、劇痛、自傷、走失、已在求援），門檻是「幾分鐘到幾小時內不處理就致命或致殘」，只需當天就醫的症狀不收。
- **否定抑制必須緊貼且只允許限定填充詞**：「沒有再跌倒」「不會真的跌倒」抑制，「沒站穩跌倒」「沒扶好就跌倒」不抑制；否定詞是訊號一部分的（「沒有呼吸」「叫不醒」「tidak sadar」）寫進 pattern 開頭，抑制規則只看 pattern 之前的字。假設語境（怕／如果／萬一／takut／kalau／hampir）給較大窗口；「可能」「kayaknya」不算假設，因為「可能是中風」是真的觀察。
- **數值一律解析後比較，不窮舉**（PR #86 review 的 P1）：第一版把「≥38 度」寫成 `(?:3[89]|4[0-2])`，43 度、血氧 45、血糖 1200、心跳 320 全部不觸發——越危險越不叫。現在量測值走獨立的 `NUMERIC_RULES`：語境關鍵字 → 抓第一個非時間、非計數單位的數字（或 收縮/舒張 配對）→ 解析 → `alarms(value)` 的 JS 數值比較，門檻沒有上界。以後加數值規則只能加比較函式，在正則裡寫數字區間的 PR 應退回。同一輪也把印尼文否定的「任意 2 個詞」改成填充詞白名單、因果／時間連接詞（因為／setelah／karena…）加入子句切分、「不能／不可以」只在指示句型才算假設。
- **與 benchmark H4 不衝突**：緊急提示是譯文之外的固定文案、不含醫療判斷、由原文而非譯文決定；benchmark 評的是 `translateText()` 的輸出，看不到也不該看到它。
- **對外行為不變**：`appendUrgentWarningIfNeeded` 的不重複附加、`EMERGENCY_CONTACT` 注入方式、三條 webhook 路徑的呼叫點都沒動；新增的 `detectDangerSignals()` 只回傳類別 id，刻意不回傳原文片段，避免被寫進 log。

### Rejected alternatives

- **只補關鍵字**：否定與假設是結構問題，字串清單表達不了「之前有沒有『沒有』」。
- **否定窗口用「任意 N 字」**：N=2 吃掉「沒站穩跌倒」，N=0 漏掉「沒有再跌倒」。
- **完整簡繁轉換函式庫或模糊比對**：Worker 體積與可審性；拼字變異改由 pattern 明列。
- **同時掃描譯文**：能補口語漏掉的說法，但要重寫 H4 邊界且翻譯失敗時失效，列為待拍板項目。

## PAYG Pricing Proposal (Issue #39)

The low-entry billing proposal is documented in [`docs/product/payg-pricing-mvp.md`](docs/product/payg-pricing-mvp.md). It is a product and cost decision. The ledger (#40), metering (#36), the prepaid checkout with idempotent callback (#35, see 「PAYG-4」 below) and the LINE-side purchase entry and balance reminders (#38, see 「PAYG-5」 below) are implemented; the monthly spend cap remains open.

**推廣期（Issue #89）**：藍新特店審核未過前，付費入口整批掛在 `PAYMENTS_ENABLED` 旗標下（fail-closed，未設定即關閉），免費額度限時加碼為每月 300 units。加碼是限時的，不是新的常態值；數字、結束條件、旗標語意與既有租戶補額腳本 `src/db/promo-2026-q3-bonus.sql` 都記在同一份 [`docs/product/payg-pricing-mvp.md`](docs/product/payg-pricing-mvp.md) 的「推廣期限時加碼」一節。

The important boundary is provider-aware weighted units. Text may use OpenAI first when `OPENAI_API_KEY` exists, while audio and photo use Gemini; treating every successful message as one unit would hide that cost difference. Local exact-match phrases stay free, and failed or duplicated work must not consume units.

The first release should use prepaid packages rather than variable post-paid charging or automatic renewal. This keeps the family’s bill predictable and lets the server verify a fixed product price before a gateway request. The NT$10 package is a demand-test price only until the NewebPay contract’s fixed transaction fee is confirmed; NT$30 is the fallback minimum if the fee makes NT$10 uneconomical.

## SaaS Quota Management & D1 Architecture

Multi-tenant quota tracking uses Cloudflare D1 (Serverless SQLite) backed by Cloudflare KV for sub-millisecond check latency:

- **Schema (`src/db/schema.sql`)**: Tracks `tenants` (`id`, `tier`, `monthly_limit`, `used_count`, `period_start`) and `usage_logs` (`tenant_id`, `message_type`). Never stores raw message content to comply with strict privacy rules.
- **KV Multi-layer Cache**: Validates remaining quota in KV before querying D1 to eliminate DB read overhead on high-frequency messages.
- **Monthly Auto-reset**: Automatically resets `used_count` to 0 when the current month (`YYYY-MM-01`) advances past `period_start`，並把上月剩餘的免費 units 換成新月份的 `monthly_limit`（已加值 units 保留、免費額度不累積；見下方「扣量帳本冪等邊界的對抗式審查（Issue #83）」）。
- **Owner Group Memory**: When `ALERT_LINE_USER_ID` sends a message in an already allowed group, the webhook stores only `owner-group:<groupId>` in the existing KV for seven days. Later messages from the caregiver in that group receive unlimited quota; each new owner message renews the marker. Message text and member lists are never stored, and no database migration is required.
- **管理者在群組裡就算（2026-09-27）**：原本只認「管理者 7 天內在群組講過話」，管理者一週沒講話，看護就會在照護對話中途被每日額度擋下。現在 `isOwnerGroup()`（`src/auth/quota.ts`）在 KV 沒有 `owner-group:` 紀錄時，會用 LINE「取得群組成員個人檔案」API（`src/line/groupMemberClient.ts`，只看狀態碼、不讀個人資料）問管理者是不是該群組／多人聊天室的成員：200 → 寫同一把 `owner-group:` 鍵 7 天並放行；404 → 寫 `not-owner-group:` 負面快取 1 天，避免一般群組每則訊息都打 API；429／5xx／網路錯誤 → 當作一般額度且不寫快取（使用者拍板：寧可暫時變一般額度，也不因查詢失敗放行無限額度）。管理者講話仍會立刻寫正面紀錄，優先於負面快取。一對一聊天（`U` 開頭）不問 LINE，看護自己私聊 bot 或與其他人的群組都是一般免費額度。

## 每日軟限流層（Issue #90）

月上限（`FREE_MONTHLY_LIMIT_UNITS`）只負責成本天花板，推廣期真正怕的是新使用者前幾天把整月額度燒完，之後的日子完全不能用——這對推廣期是最壞的體驗，使用者不會理解成「額度用完」，只會覺得 bot 壞了。因此加一層獨立的每日軟限流，兩者不重疊：

- **`src/auth/quota.ts` 的 `checkQuota()` 拆成兩層**：既有的月額度判斷（跨月重置、權益降級、KV 快取）整段搬進未匯出的 `evaluateMonthlyQuota()`，內容完全不動；新的 `checkQuota()` 是薄包裝，先跑月額度判斷，只有「月額度允許、且有 `BOT_KV`、且不是白名單／雇主群組（sentinel `limit >= 999999`）」時才疊加日上限判斷，月額度已經拒絕的請求不會被覆寫成別的拒絕原因。
- **獨立的 KV 計數層**：鍵是 `daily:{tenantId}:{台北日期}`，值是純數字字串，不進 D1、不進帳本；`incrementQuotaUsage()` 在扣款成功且非重複事件時才累加，與月額度快取同一個時機更新，provider 失敗、LINE 重送、被拒絕的請求都不會計入。
- **日界線用台北時間（UTC+8），月界線仍是 UTC**：兩者刻意不一致。月界線（`getCurrentPeriodStart`）是既有行為，牽動跨月重置與已修過兩次的漏洞（#83、#88），這次完全不碰；日界線是新加的，直接對齊台灣使用者的「今天」比較直覺。TTL 抓到台北時間當日結束，讓 KV 自然過期，不必額外排程清理。日後若要統一兩者的時區，必須連跨月重置一起重新驗證，不能只改一半。
- **拒絕原因 `daily_limit_reached`**：文案語氣是「今天的免費額度用完了，明天可以繼續用」，不叫使用者去 `/加值`——這是節奏限流，不是餘額問題，就算之後付費入口重開也不該混為一談。
- **fail-open**：`BOT_KV` 不存在、讀寫拋錯都視為「今天還沒用過」而放行，維持整個額度系統既有的降級策略；日上限絕不能因為 KV 抖動就讓使用者翻不了譯。
- **`/用量`（`textCommands.ts`）不受影響**：它讀 `checkQuota()` 回傳的 `usedCount`／`limit`／`availableUnits`／`dailyUsedUnits` 純粹用來組卡片，從不檢查 `allowed`，所以就算日上限判定不通過，查詢用量這件事本身完全不受影響；`buildUsageFlexContainer()` 只在 `dailyUsedUnits` 有值時多顯示一行「今日剩餘」。

### Rejected alternatives

- 把日上限併進 `getCurrentPeriodStart` 的月重置邏輯：會把兩個時區不一致的界線攪在一起，日後除錯要同時理解兩套規則；獨立的 KV 鍵與獨立的判斷函式讓兩層互不干擾，也更容易個別驗證。
- 日計數寫進 D1：日上限是軟限流、不是帳務真相，沒有稽核與退款需求，寫 D1 只會多一份要對帳的資料且拖慢每則訊息的關鍵路徑。

## PAYG-2 預付額度與用量帳本

`src/db/schema.sql` 以 `IF NOT EXISTS` 增加四張可重複執行的 D1 表：`products` 定義用量包，`wallets` 保存目前可用 units，`credit_ledger` 保存 credit/debit/refund/adjustment 的 append-only 歷史，`usage_events` 保存成功處理事件的 provider-aware units、類型與狀態。既有 `tenants`、`orders`、`usage_logs` 原表與資料不搬移、不刪除；`ensureWallet()` 會以既有 `monthly_limit - used_count` 一次初始化舊租戶。

用量扣除由 `src/db/ledger.ts` 的單一 D1 batch 完成：先以唯一 `idempotency_key` 建立 pending event，再以 `available_units >= units` 的條件式 UPDATE 扣款，只有扣款成功才標記 completed 並寫入 debit ledger；重試同一 key 或餘額不足都不會再次扣除。D1 的條件更新是並行請求的資料庫鎖，避免 Worker instance 之間共享記憶體鎖失效。`tenants.used_count` 仍同步增加，供既有用量查詢與 KV 相容。

單位採 #39 決策：本地短句 0、Gemini 文字 1、OpenAI 文字 3、音訊每 30 秒 5（最多 10）、照片 5。付款商品種子與帶 gateway／product 欄位的訂單表由 #35 補上（見下方「PAYG-4」）；正式收款仍要等 7 天成本校準與 NewebPay 固定費確認。

### Rejected alternatives

- 直接把 `used_count` 改成餘額：會失去退款、人工調整與每次 provider 用量的可稽核歷史。
- 先 SELECT 餘額再 UPDATE：平行 webhook 可能都讀到同一餘額，改用 D1 條件式 UPDATE 讓資料庫裁決唯一成功者。
- 先改既有 orders 或重建 tenants：目前尚未正式收款，且會增加既有資料庫的 migration 風險；本票先建立可被付款票使用的帳本邊界。

## PAYG-3 文字／音訊／圖片的扣量入口

`src/billing/metering.ts` 是三條流程唯一的扣量入口。價格數字住在各 provider 定義（`src/translate/providers/*.ts` 的 `pricing`，見上方「翻譯 provider 抽象層」），`calculateUnits()` 只透過 router 查價，`src/webhook/` 的三條 handler 不自行推算 units，避免文字、語音、照片各自漂移出不同單價。`meterUsage()` 依序處理四個不扣量的情況：沒有 tenant、固定短句（provider `local` 換算為 0 unit，連 D1 都不寫）、白名單／雇主群組（維持無限使用，也不寫會影響對帳的 debit），以及帳本回報的重複或餘額不足事件。

扣量只在「模型真的回傳內容」且「LINE 回覆成功」之後才呼叫；Gemini／OpenAI 失敗或 LINE Reply API 失敗時使用者只收到雙語提示訊息，因此不計費。冪等鍵是 `tenantId:messageType:eventId`，`eventId` 取 LINE 的 `webhookEventId`：同一次事件重送會帶同一個 id，因此被 `usage_events.idempotency_key` 的 UNIQUE 約束擋下；使用者重新觸發（例如再次按「讀取文字」重讀同一張照片）則是新的 id，會正常計費，因為那確實再花了一次辨識成本。重送時帳本會同時回報 `accepted`（第一次就記好的 completed 事件）與 `duplicate`，只有 `accepted && !duplicate` 才更新 KV 的 `usedCount`。

`checkQuota(tenantId, env, requiredUnits)` 改成成本感知的預檢：`estimateUnits()` 交給 router 取該任務 provider chain 內最貴者，因此文字在設定 `OPENAI_API_KEY` 時以最壞情況的 3 units 估算，音訊依 `durationMs` 估算。沒有這個參數時，只剩 3 units 的租戶會先拿到 10 units 的語音譯文、扣款才被帳本擋下來，等於免費送出最貴的一次呼叫。餘額不足有兩種雙語回覆：完全用完沿用 `QUOTA_EXCEEDED_MESSAGE`，還有餘額但買不起這一則訊息則回 `INSUFFICIENT_UNITS_MESSAGE`。過長語音的拒絕檢查排在額度檢查之前，因為它扣 0 unit，不該讓使用者先看到餘額不足的提示。

`usage_events` 與 `safeLog` 都只寫入數字、訊息類型、provider 與 opaque 識別碼；原始訊息、逐字稿與照片內容不進帳本也不進 log。

### Rejected alternatives

- 讓每個 handler 各自呼叫 `incrementQuotaUsage`：這是本票之前的樣子，結果是照片路徑忘了帶 units、文字路徑用 Gemini 模型環境變數猜 provider，把 OpenAI 的 3 units 記成 1 unit。
- 用 `message.id` 當冪等鍵：重讀同一張照片會被誤判成重送而永遠只收一次費，但每次重讀都真的再花一次 Gemini。
- 為固定短句寫一筆 0 unit 的 `usage_events`：多一次 D1 寫入卻不影響餘額與對帳，因此只留 log。
- 把免費句數與預付 units 相加當可用額度：`wallets` 建立時就是用 `monthly_limit - used_count` 初始化，兩者是同一份剩餘量，相加會讓尚未建 wallet 的舊租戶拿到兩倍額度，因此取 `max()`。

## PAYG-2／3 補充：扣量帳本冪等邊界的對抗式審查（Issue #83）

疑點：`recordUsageEvent()` 的六句 batch 裡，原本第 3 句（`tenants.used_count`）與第 4 句（`usage_events.status`）都用 `changes()`，第 4 句指到的其實是第 3 句的結果。若 wallets 扣到了、tenants 卻沒改到，就會變成「餘額被扣、帳本沒 debit、回報沒扣」。

### 查證結論：D1 batch 裡 `changes()` 的語義

用 miniflare（wrangler 內建、跑 workerd 真 SQLite）實測，由 `test/db/ledgerD1.test.ts` 釘住，後人不必重推：

- `changes()` 回傳上一句已完成 INSERT／UPDATE／DELETE 改到的列數；同一句 UPDATE 不論在 WHERE 或 SET 用到它，看到的都是上一句、不是自己。
- D1 batch 在同一個交易、同一條連線依序執行；miniflare 的 D1 在句與句之間只跑 `SELECT total_changes(), last_insert_rowid()` 取 meta，SELECT 不會重設 `changes()`。正式 D1 文件同樣保證 batch 「sequentially, non-concurrently」且是交易，`meta.changes` 定義為該句改到的列數。
- `INSERT OR IGNORE` 撞 UNIQUE／PRIMARY KEY 時 `changes()` 與 `meta.changes` 都是 0，這是 `duplicate` 的判斷依據。
- 任一句失敗整批回滾；D1 外鍵預設強制，`PRAGMA foreign_keys = OFF` 會被靜默忽略（讀回仍是 1）。

### 結論與處置

- 那條路在現況**到不了**：只有「wallets 有列、tenants 沒列」才會發生，而 `wallets.tenant_id REFERENCES tenants(id)` 加上 D1 強制外鍵讓這個狀態建不出來（測試證明插不進孤兒 wallet、也刪不掉有 wallet 的 tenant）。
- 仍把語句順序改成「扣 wallets → 定 usage_events 狀態 → 加 tenants.used_count → 寫 debit」：事件狀態與 debit 只取決於扣款那句，`tenants.used_count` 降級成純顯示用的副本，錢的正確性不再寄託在另一張表的外鍵上。tenants 那句改用「第 3 句 `changes() = 1`（這批第一次處理這把 key）且事件已 completed」判斷，重送時不會再加。所有可達狀態的行為與改版前一致，真 D1 測試涵蓋首次扣量、剛好扣到 0、餘額不足、重送、被拒後重送、沒 wallet、沒 tenant、同租戶並行扣款，以及「wallet 減少量 = debit 總和 = completed 事件 units 總和」的不變量。
- `recordCreditEvent()` 的同型寫法：目前沒有正式呼叫端（付款入帳走 `settlePrepaidOrder()`），回傳值只代表帳本多了一列；「帳本有 credit 但錢包沒加」需要 tenants 不存在，此時 `credit_ledger.tenant_id` 外鍵會讓整批 throw，不會回 true。

### 順帶查出的真 bug：跨月重置沒有補回免費額度

`checkQuota()` 跨月時把 wallets 設成 `available_units - free_units + monthly_limit`，但 `free_units` 建錢包時就等於 `monthly_limit`，整句等於沒加。結果是 `tenants.used_count` 歸零（預檢的 `remainingFree` 變回 100）而 wallets 不變：預檢用 `max(remainingFree, availableUnits)` 放行、扣款卻被 `available_units >= units` 擋下——正是 Issue 第二條線問的「使用者拿到譯文、扣款被擋」路徑，而且是整個月、每一則都如此，帳本一筆 debit 都沒有；`used_count` 也因為只在扣款成功時才加而永遠停在 0。帳本 2026-09-14 才上線，正式環境還沒經歷過月初，10 月 1 日會是第一次。

修法（`src/auth/quota.ts`，由 `test/auth/quotaMonthlyReset.test.ts` 釘住）：免費額度視為先被消耗，上月剩餘免費 = `MAX(free_units - used_count, 0)`，新餘額 = `available_units - 上月剩餘免費 + monthly_limit`（已加值 units 原封不動、免費不累積）；wallets 先算、tenants 再歸零，兩句放同一個 batch 並讀回真實餘額寫快取；兩句都加 `WHERE period_start <> ?`，同時進來的兩個預檢只有一個真的補額度，晚到的那個也不會把重置後才扣掉的 `used_count` 再歸零（Codex review on #88 指出的競態）。

### 預檢與實扣的落差

- **單價**：`estimateUnits()` 取 chain 內最貴者，`calculateUnits()` 取實際成功那家；語音兩邊拿的是同一個 `event.durationMs`，缺欄位時一起退回 5 units。測試對所有任務 × env × 語音長度驗證 estimate ≥ actual，所以單價落差只會偏保守，不會放行後才被帳本擋下。
- **餘額**：同一租戶兩則訊息同時進來，預檢都放行、只有先扣的那則成功，另一則是「拿到譯文但沒扣到」。這是「翻譯與 LINE 回覆成功後才扣款」的既有取捨，損失上限是一則訊息的 units；要消除得改成預扣／退還（reserve–capture），屬另一個 issue，不在本次範圍。
- **回報**：`incrementQuotaUsage()` 在 batch 拋錯時回 `accepted: false`；若 D1 其實已 commit 只是回應遺失，帳本本身仍一致（錢與 debit 一起動），只有 log 與 KV 快取暫時偏差，下一次預檢就會從 D1 重讀。同一 event 不會因此扣兩次，因為重送帶同一把 key。

### Rejected alternatives

- 只加註解與測試、不動語句順序：可達狀態下確實安全，但安全性建立在另一張表的外鍵上，未來改 schema 就會悄悄壞掉。
- 把 debit 改成沒有 `OR IGNORE` 的 INSERT 讓撞 key 直接炸：重送路徑本來就會撞到第一次寫的 debit，會把正常重送誤報成失敗。
- 跨月時用 JS 讀出的 `used_count` 計算新餘額：預檢 SELECT 到重置之間可能已有扣款，改用 SQL 子查詢讀 tenants 當下的值，且先算 wallets 再歸零 tenants。

## PAYG-6 訂閱權益（premium）資料模型

「長遠要做付費，資料庫是不是加一個 premium 欄位？儲值怎麼記？」這兩個問題的完整決策、階段路線與被否決的做法寫在
[docs/product/entitlement-model.md](docs/product/entitlement-model.md)，這裡只留索引與跨模組的邊界。

- **儲值不需要新欄位**：可扣餘額在 `wallets.available_units`，歷史真相在 append-only 的 `credit_ledger`（見上方 PAYG-2）。
- **premium 不用布林欄位**：改用 `entitlement_events`，一列 = 一次「授予」或「撤銷」，帶 `plan_id`／`source`／`starts_at`／`ends_at`。
  方案目錄另立 `subscription_plans`（種子 `plan_premium_monthly` 預設 `active = 0`，藍新過審與價格校準前不販售）。
- **`tenants.tier` 與 `tenants.monthly_limit` 降格為快取**：真相在權益帳本，快取在授予時寫入、過期時由 `checkQuota` 自我修正。

### 金額安全邊界：只降不升

`checkQuota` 的預檢看 `tenants.monthly_limit`，實際扣款看 `wallets.available_units`。只調高額度上限卻沒有同時把 units 補進錢包，
就是 Issue #83 那個「預檢放行、扣款扣不到、使用者整段時間免費翻譯而帳本一筆 `debit` 都沒有」的漏洞。因此：

- **升級只能走 `src/db/entitlements.ts` 的 `grantSubscription()`**：權益列、`tier`、額度上限、帳本 `adjustment` 與錢包補額在同一個
  D1 batch（交易）裡，一起成功或一起失敗；期中補額只補差額，`free_units` 用 `MAX(free_units, used_count) + 差額`
  （算式與理由同 `src/db/promo-2026-q3-bonus.sql` 第 3 句，直接賦值會把已花掉的加值 units 誤算成免費 units）。
- **`checkQuota` 只做降級**：權益過期，或額度上限高於**現行方案**（到期日最晚的那筆有效授予）時，把 `tier` 與 `monthly_limit` 往下對齊
  （沒有任何排程會做這件事，所以放在讀取路徑上自我修正，而且是冪等的）；反向從權益推導出更高的上限被刻意禁止，因為那條路徑補不了錢包。
  降級不回收已發出的 units，只影響下一次跨月要發多少。降級條件只認 `tier = 'premium'`：舊版付款流程（commit `564e415`）寫過
  `tier = 'pro'` 而帳本裡沒有對應列，用 `tier <> 'free'` 會把那些付過錢的租戶無聲降級。
- **資料表還沒建立時退回舊查詢**：`schema.sql` 由人工套用，Worker 可能先部署；權益查詢失敗若冒到外層 `catch`，就會走「一律放行」的
  降級路徑（所有人免費翻譯且扣不到款）。因此租戶查詢包了一層 fallback，只有不含權益欄位的那句也失敗才落回原本的降級路徑。
- **撤銷（退款／爭議款）只新增一列 `revoke`**，不動錢包也不動 `tenants`：降級由下一則訊息的 `checkQuota` 自動完成，少一條「撤銷時忘了降級」的分岔。

### 續約的到期日在 SQL 裡算

提前續約若從今天起算，使用者會白白損失原方案剩下的天數，所以 `ends_at` 是
`MAX(now, 現有最晚 ends_at) + period_days`；算式寫在 INSERT 裡而不是先查再算，兩筆同時進來的續約才不會讀到同一個基準點各自延一期。

### 測試

- `test/db/entitlements.test.ts`（真 D1）：授予的原子性、重送冪等、續約延長、撤銷只新增列、跨租戶撤銷無效、
  以及「期中補進來的 units 必須跟著月份到期」這條金額不變量。
- `test/auth/quotaEntitlement.test.ts`（真 D1）：有效期間用方案額度、到期自動降級、降級不回收 units、
  以及手動塞進帳本的授予不會讓額度上限自己變大（只降不升）。

## PAYG 退款、人工調整與部署 rollback（Issue #37）

PAYG-6 的驗證清單（[docs/quality/care-translation-benchmark.md](docs/quality/care-translation-benchmark.md) 以外的部分，見 Issue #37）要求文件涵蓋退款、人工調整與壞掉的部署要怎麼回復；之前只有程式碼與零星測試，這裡補上操作說明。

### 退款與人工調整怎麼記帳

`src/db/ledger.ts` 的 `recordCreditEvent()` 是 `credit`／`refund`／`adjustment` 三種正向記帳共用的入口（`debit` 只由 `recordUsageEvent()` 寫入，不走這支）：

- **沒有退款 API**：目前沒有讓使用者或前端觸發退款的路由，只有這支底層函式。要幫某個租戶退款或調整餘額，目前只能由維運者手動呼叫，或直接在 D1 主控台執行等效的交易型 SQL（`INSERT credit_ledger` + `UPDATE wallets`，兩句要在同一個 D1 batch／transaction 裡，理由見 `recordCreditEvent()` 的函式註解）。
- **冪等鍵是唯一防重複的保護**：`idempotencyKey` 建議用 `refund:<原始訂單或事件的識別碼>`（例如 `refund:order-123`）或 `adjustment:<工單編號>`，同一把 key 重試只會回傳 `false`、不會重複入帳——這條由 `test/db/ledgerD1.test.ts` 的真 D1 測試釘住（`recordCreditEvent（真 D1）` describe 區塊，refund 與 adjustment 各有一組正向＋重試測試）。
- **只加不減**：`recordCreditEvent()` 拒絕負數 units（`Number.isInteger(input.units) && input.units >= 0`），退款如果要「扣回」而不是「補回」，必須用 `debit` 語意另外處理，目前沒有這條路徑，也還沒有需求要它。
- **租戶必須存在**：`credit_ledger.tenant_id` 有外鍵約束，對不存在的租戶記退款／調整會讓整個 batch 失敗（拋錯，不會出現「帳本有列但錢包沒加」的半套狀態）。

### staging smoke test

9 項驗證範圍逐一對應到哪些自動化測試、以及 staging 資料層隔離（Issue #91）完成後要怎麼跑可重現的
smoke test 步驟，都寫在 [`docs/ops/payg-staging-smoke-test.md`](docs/ops/payg-staging-smoke-test.md)。
本次（Issue #37）只完成測試對照與步驟腳本本身；**實際在 staging 執行**（會寫入資料的步驟）要等 #91
合併、staging 有自己的 D1／KV 之後才能做，理由與 `docs/ops/staging-data-isolation.md` 一致。

### 每租戶月加值上限（NT$50）：已實作（Issue #117）

Issue #37 驗證清單裡的「金額上限」原本沒有程式碼，現在由 Issue #117 補上：每戶每月（台北時間）加值總額不超過 NT$50，
在建單那一刻就擋，設計與取捨見下方「每戶每月加值上限 NT$50（Issue #117）」一節。

### 一次壞掉的 PAYG 部署要怎麼回復

PAYG 相關程式碼是一般的 Cloudflare Workers 部署，沒有獨立的 rollback 機制，回復方式跟其他功能一致：

1. **程式碼／設定回滾**：`git revert` 壞掉的那個 merge commit（或用 Cloudflare Dashboard 的 Workers Builds 介面重新部署上一個成功的 build），推回 `main` 讓 Git 整合自動重新部署；不要用 `wrangler rollback` 之外的手動指令直接改正式環境，保留 Git 歷史可稽核。
2. **付款功能緊急關閉**：若問題只出在付款相關程式碼（checkout／callback），可以先把 `PAYMENTS_ENABLED` 設回 `false`（`wrangler.jsonc` 或 `wrangler secret put`，視目前設定方式），讓 `/加值`、`/訂閱`、`/線上付款` 全部退回「只開價目」卡片（目錄讀不到時退回推廣期純文字）、不再導向付款頁，爭取時間排查，不必整個服務下線。
3. **`schema.sql` 只保護「全新資料庫」與「新增表格／種子」，不會修好已經跑歪的既有 schema**：`CREATE TABLE IF NOT EXISTS` 對已存在的表格完全不執行，`INSERT OR IGNORE` 對已存在的種子列也不會更新——如果壞掉的部署已經讓正式環境的表格缺欄位或 `CHECK` 條件寫錯，重新套用 `schema.sql` 只會看起來成功、實際上什麼都沒修到。正確做法是針對壞掉的表格另外寫一支有目標的修復手法（例如 `ALTER TABLE` 補欄位，或建一張新表搬資料後改名，依 SQLite 對 `ALTER TABLE` 的限制擇一），套用後務必重新查一次該表的實際欄位與 `CHECK` 條件（`PRAGMA table_info(<table>)` 或 `.schema <table>`）確認真的改到，不能只看指令有沒有報錯。
4. **資料層本身沒有自動備份／還原流程**：D1 目前依賴 Cloudflare 平台本身的持久性，沒有這個專案層級的备份腳本；如果壞掉的部署已經寫壞資料（例如錯誤扣款），要靠上面「退款與人工調整」那段手動修正帳本，而不是嘗試還原整個資料庫。
5. **回滾腳本本身也不能拿 staging 當安全的試跑環境**：在 [`docs/ops/staging-data-isolation.md`](docs/ops/staging-data-isolation.md) 完成之前，`env.staging` 的 D1／KV 綁的是尚未填入真實值的 placeholder，任何**之後**要跑的 `wrangler deploy --env staging` 會直接失敗（見下方「Staging & Production Deployment Workflow」），無法用來部署新版本試跑腳本。但這不影響**已經部署在 Cloudflare 上**的既有 `bahasa-tw-bot-staging` Worker——部署失敗時 Cloudflare 會繼續跑上一次成功部署的舊版，若舊版仍綁著正式 D1／KV，實際流量依然可能寫進正式資料。要先確認語法或效果，一律用 `wrangler d1 execute --local` 或另建一個一次性、跟正式無關的 D1／KV 資源，不要用 `--env staging`。

## Telegram 通道與 Telegram Stars 收費規劃（Epic #108，尚未實作）

「加一條 Telegram bot 通道能不能收費、費率多少」的完整規劃書在
[`docs/product/telegram-channel-and-stars-billing.md`](docs/product/telegram-channel-and-stars-billing.md)，
追蹤票是原開發紀錄之 Epic #108（sub-issue #109–#112）。這一段只放索引與結論，
細節、來源與試算都在那份文件。

- **結論**：可以收費，但 Telegram 內的數位服務只能用 Telegram Stars 收，不能導去藍新。開發者每 Star 淨收約 US$0.013，
  使用者 App 內買 Stars 約 US$0.02／Star，有效抽成約 35%；入帳是 TON（加密貨幣），每筆 21 天後、湊滿 1,000 Stars 才能提。
- **架構決定**：Telegram 租戶 id 加 `tg:u:`／`tg:c:` 前綴、LINE id 不遷移；handler 的回覆抽成通道無關的 `ChannelReplier` port（純搬移，
  比照 #51）；Stars 訂單另建 `star_orders` 與 `product_prices` 兩張新表，入帳沿用 `settlePrepaidOrder` 的單一 D1 交易與 `changes()` 串接，
  `telegram_payment_charge_id UNIQUE` 擋重複入帳；付費入口用獨立的 `TELEGRAM_PAYMENTS_ENABLED`（fail-closed）。
- **開工前要拍板**：稅務與提領路徑（會計師）、定價方案、印尼看護是否真的用 Telegram、是否比照推廣期免費額度、是否開群組模式；
  以及官方費率數字要親自核對一次（規劃環境讀不到 `core.telegram.org`／`telegram.org`）。

## Staging & Production Deployment Workflow

The application uses a 2-tier environment setup to prevent breaking live family caregiver translations during development:

1. **Development & Staging Verification**:
   - Work on feature branch (`feature/...` or `fix/...`).
   - Deploy to Staging environment: `npx wrangler deploy --env staging` (Workers service: `bahasa-tw-bot-staging`).
   - Exercise live LINE interaction with the configured staging bot; keep its runtime identifier out of Git-tracked documentation.
   - **New staging deploys are blocked until real staging IDs are supplied.** `env.staging`'s `d1_databases`/`kv_namespaces` in `wrangler.jsonc.example` hold explicit placeholder values (`<YOUR_STAGING_D1_DATABASE_ID>` / `<YOUR_STAGING_KV_NAMESPACE_ID>`), not production IDs — so any *future* `wrangler deploy --env staging` fails loudly instead of silently writing quota/wallet/ledger data into production. It does **not** retroactively change any `bahasa-tw-bot-staging` Worker that is already deployed on Cloudflare: a failed deploy leaves the last successfully-deployed version running. Until the user creates staging's own D1 and KV, fills in the real IDs in gitignored `wrangler.jsonc` (or GitHub secrets), redeploys successfully (setup steps: [`docs/ops/staging-data-isolation.md`](docs/ops/staging-data-isolation.md)), and completes that doc's isolation verification (its "步驟 5"), keep staging interaction to read-only/code-path checks and validate data changes with `wrangler d1 execute --local` or a disposable D1 instead. Once isolation is verified, staging becomes a real validation environment and this restriction is lifted.

2. **Pull Request & Remote CI Scan**:
   - Open Pull Request to `main` (`gh pr create`).
   - Remote CI runs linter, typecheck, and full Vitest suite.

3. **Production Release**:
   - After Staging verification pass and PR approval, merge PR into `main`.
   - Production Worker (`bahasa-tw-bot`) is automatically updated via Git Integration or manual `npx wrangler deploy`.

- **Graceful Fallback**: If neither DB nor KV is bound (e.g. non-commercial MVP), quota checks default to allowing requests so existing deployments run uninterrupted.
- **Zero Cost for Short Courtesy Phrases**: Local exact-match phrase translations (`translateCommonPhrase`) bypass both Gemini calls and quota deductions, keeping polite caregiver exchanges free.
- **Unlimited Whitelisted Groups**: Tenants listed in `UNLIMITED_TENANT_IDS`, `ALLOWED_GROUP_IDS`, `ALLOWED_USER_IDS`, or `ALERT_LINE_USER_ID` automatically receive unlimited monthly quota (`limit: 999999`, `tier: "pro"`), ensuring the developer's family care conversation with the caregiver is never restricted.
- **Owner Group Activation**: A group or multi-person room is unlimited while the configured owner (`ALERT_LINE_USER_ID`) is a member — confirmed either by the owner sending a message there, or by LINE's group-member profile API when no KV marker exists (cached for seven days; a negative answer is cached for one day). The feature changes quota only; the existing `ALLOWED_GROUP_IDS` access boundary remains unchanged.


## Worker 命名對齊：`bahasa-tw-bot`／`bahasa-tw-bot-staging`

<!-- 本節說明為什麼 Git-tracked 範本與 workflow 的 Worker 名稱必須跟 Cloudflare 上實際部署的 Worker 一致。 -->

- **問題**：實際部署的正式 Worker 是 `bahasa-tw-bot`、staging 是 `bahasa-tw-bot-staging`（由未進版控的 `wrangler.jsonc` 部署；正式 D1 名稱 `bahasa-bot-db` 早就是同一套命名），但 `wrangler.jsonc.example`、`deploy-staging.yml` 與文件寫的是 `indo-tw-translate-bot`／`indo-tw-translate-bot-staging`。CI 從範本產生 `wrangler.jsonc` 後執行 `wrangler deploy --env staging`，wrangler 找不到同名 Worker 時會把它當成新 Worker 建立（沒有 secrets、沒有 LINE webhook；或卡在 `secrets.required` 而失敗）——兩種結果都不會更新真正在跑的舊 Worker，前者還會讓部署看起來成功、實際上線上沒變。`wrangler tail <name>` 等文件指令也會指向不存在的 Worker。
- **決策**：範本頂層 `name` 改為 `bahasa-tw-bot`、`env.staging.name` 與 `env.staging.d1_databases[0].database_name` 改為 `bahasa-tw-bot-staging`，並同步 workflow 註解、`AGENTS.md`、`README.md` 疑難排解指令、`TODO.md` 與 `docs/ops/staging-data-isolation.md`。Worker 名稱不是密鑰，D1／KV 真實 ID 仍維持 placeholder。
- **刻意不改**：GitHub repo 名稱、`package.json` 的 `name`、`/health` 回傳的 `service` 標籤、告警訊息前綴與測試用的 `*.example.workers.dev` 網址——它們不是部署目標，改了只會擾動測試與對外連結。
- **GitHub secrets**：`CLOUDFLARE_API_TOKEN`、`STAGING_KV_NAMESPACE_ID`、`STAGING_D1_DATABASE_ID`、`STAGING_PUBLIC_APP_ORIGIN` 目前尚未設定，須由使用者本人新增（清單見 runbook 末段）；在 staging 隔離驗證（runbook 步驟 5）完成前，staging 資料寫入禁令不變。
- **Rejected alternatives**：
  - _把 Cloudflare 上的 Worker 改名成 `indo-tw-translate-bot*`_：要重設 secrets、LINE webhook URL 與 workers.dev 網址，影響第一線看護，成本遠高於改文字。
  - _在 workflow 裡額外比對一次 Worker 名稱_：等於把同一個名稱再寫一份，本身就是新的漂移來源；以範本 `env.staging.name` 為單一來源即可。
  - _用 vitest 鎖住名稱_：只能把常數再抄一次，無法驗證「範本 vs. Cloudflare 實況」，所以只在範本加註解說明為何必須一致。

## LINE UI/UX & Flex Message Commands System

To improve usability for employers and Indonesian caregivers, system commands use LINE Flex Messages instead of plain text:

- **Flex Message Builders (`src/line/flexMessage.ts`)**: Generates structured interactive bubble cards for `/用量` (`/usage`, `kuota`), `/加值` (`/topup`, `isi ulang`), `/訂閱` (`/subscribe`, `langganan`), and `/說明` (`/help`, `bantuan`), plus a 4-page bilingual Carousel (`buildCommonPhrasesFlexContainer`) for `/常用語` (`/phrases`, `/kalimat`, `常用語`, `kalimat`).
- **Quick-Phrase Carousel Single Source of Truth**: `/常用語` reads only entries marked `quickMenu: true` directly from `COMMON_PHRASES` (`src/translate/commonPhrases.ts`)—3 canonical Traditional Chinese and 3 Indonesian phrases per category—so every button is guaranteed to hit local exact-match translation (0 units, no LLM, no D1/KV access) and trigger zero `safetyGuard` warnings. Button labels capitalize Indonesian first letters for readability while keeping `action.text` identical to `phrase.source`.
- **Command Interception (`src/webhook/textCommands.ts`)**: System command requests are intercepted early before Gemini calls or quota checks. Intercepted command responses cost 0 Gemini API tokens and do not deduct from monthly quota limits.
- **Bilingual Interface**: All card headers, progress labels, and help options present Traditional Chinese and Indonesian side-by-side to eliminate language barriers.

## PAYG-4 預付用量包付款與冪等 callback（Issue #35）

詳細設計、狀態機、callback 回應碼與 staging／正式金流設定見 [`docs/payment/newebpay-prepaid.md`](docs/payment/newebpay-prepaid.md)。這裡只記關鍵決策。

- **價格只在伺服器**：`GET /payment/checkout` 列出 D1 `products` 裡 active 的用量包（NT$10／100、NT$30／500、NT$50／1,000 units，種子在 `src/db/schema.sql`），`POST /payment/checkout` 只讀 `productId` 與 `tenantId`，前端送來的 amount／units 一律忽略。停售改 `active = 0`，不必部署。
- **先建單再給表單**：訂單、租戶與錢包在同一個 D1 batch 建立；建單失敗回 500 且不產生藍新表單，所以不會有付了錢卻無單可對帳的孤兒交易。
- **只有 callback 會加值**：`POST /payment/callback` 先以常數時間比對 TradeSha，再解密；adapter 只回傳 status／單號／TradeNo／Amt／PaymentType，卡號欄位在 adapter 層就丟掉。回傳頁（`/payment/return` 的 POST 與 GET）只讀 D1 的訂單狀態顯示「加值成功／等待確認／付款未完成」，不入帳。
- **入帳只會發生一次**：`settlePrepaidOrder()` 是單一交易：`UPDATE prepaid_orders … WHERE status IN ('pending','failed')` 改到 0 列就不寫帳本；`credit_ledger.idempotency_key = order:<id>` 與 `prepaid_orders.gateway_trade_no` 都是 UNIQUE。重複 callback 回 `1|OK` 但餘額、帳本與 LINE 推播都不再變動。
- **不加值的情況**：非 SUCCESS 只標 `failed`；驗過章但金額與訂單不符標 `mismatch`、保留 TradeNo 並告警；查無訂單回 `0|UNKNOWN_ORDER`。
- **新表而不是 ALTER**：`prepaid_orders` 獨立於舊 `orders`，因為 SQLite 沒有 `ADD COLUMN IF NOT EXISTS`，沿用單一可重複執行的 `schema.sql` 才能在全新與既有資料庫都套用；舊表只留歷史。
- **測試跑真的 SQL**：`test/helpers/d1.ts` 用 wrangler 內建的 miniflare 啟動 in-memory D1 並套用 `schema.sql`，所以外鍵（D1 預設強制）、UNIQUE 與 `changes()` 串接都是實際 SQLite 行為；只有「建單寫入失敗」用會 reject 的假 DB。CI 因此改跑 Node 22（wrangler 4 與 miniflare 的最低需求）。
- **仍是 staging**：預設閘道是藍新測試環境 `ccore`；正式收款要另外設定 `NEWEBPAY_PAY_GATEWAY_URL` 指向 `core.newebpay.com` 並換正式特店金鑰，且要先通過 #39 的成本閘門。

舊的一次性 NT$50 升級 Pro 流程已被取代；`tenants.tier`／`monthly_limit` 不再由付款改寫。LINE 內加值購買介面與餘額提醒由 #38 補上（見下方「PAYG-5」）。

## 每戶每月加值上限 NT$50（Issue #117）

產品規格（[docs/product/payg-pricing-mvp.md](docs/product/payg-pricing-mvp.md)）與送審藍新的公開定價頁都承諾「每戶每月消費上限 NT$50」，但一直沒有程式碼；藍新特店過審後、打開 `PAYMENTS_ENABLED` 之前先把它做出來。規則在 `src/billing/topUpCap.ts`（純函式），SQL 在 `src/db/orders.ts`，結帳頁與推播文案在 `src/routes/payment.ts`。`PAYMENTS_ENABLED` 關閉期間使用者看不到行為變化，只有 `/加值` 價目卡多一行上限說明。

### 規則

- 上限 NT$50，以租戶（LINE userId 或 groupId）為單位，以**台北時間**自然月計算：每月 1 日 00:00（UTC+8），也就是 UTC 前一天 16:00。刻意跟免費額度的 UTC 月界線（`getCurrentPeriodStart`）不同：付錢的人看的是台灣的日曆，用 UTC 的話台北每月 1 日凌晨 0～8 點的付款會被算進上個月。台灣沒有日光節約時間，固定 +8 即可。
- 算進上限的訂單：`paid`、`mismatch`（金額對不上待人工處理，但可能已扣款，保守地算），以及 **30 分鐘內**建立的 `pending`。`failed` 與超過 30 分鐘的 `pending` 不算。
- 訂單屬於哪個月看 `created_at`：建單當下檢查的是哪個月，這張單就算在哪個月，檢查與加總才會一致。
- 查詢走既有的 `idx_prepaid_orders_tenant_created (tenant_id, created_at)` 索引，**沒有 schema 變更，不需要對任何 D1 套用 migration**。

### 在哪裡擋、在哪裡不擋

- **`POST /payment/checkout`（真正的防線）**：`createPrepaidOrder()` 的 INSERT 改成 `INSERT … SELECT … WHERE 本次金額 + 本月已計入金額 <= 上限`。檢查與寫入是同一句 SQL，D1 同一時間只有一個寫入者，所以兩個分頁同時送出不會都通過。寫入 0 列回 `monthly_cap_reached`，route 回 409 中印雙語說明頁，**不產生付款表單**。`capWindow` 是必填參數，任何建單路徑都不可能漏掉這個檢查。
- **`GET /payment/checkout`**：顯示上限與本月還能加值多少，只列出放得進剩餘額度的包。已付滿時說明下次可加值的日期（例如「11 月 1 日」／「1 November」）；額度被未完成的付款佔住時，說明約 30 分鐘後自動釋出，不會說成整個月都不能買。讀不到本月加總就整頁 503，不當作 0 列出全部商品。
- **藍新付款頁 15 分鐘過期**：`createNewebPayTrade()` 帶 `TradeLimit=900`（藍新允許的上限）。30 分鐘保留只有在付款頁也會過期時才守得住；否則使用者可以把舊付款頁放著，等那張單掉出保留時間再開新單，兩張一起付。測試釘住 `TradeLimit` 一定短於保留時間。
- **callback 不擋，但超額會告警**：錢已經扣了就一定入帳，上限只能在付款前生效；callback 的狀態機與回應碼完全沒變。入帳後若本月已收款**超過** NT$50，照常入帳並用 `sendAlert` 通知管理者（附訂單號），由人決定要不要退款。
- **付款成功推播**：本月已收款達上限 80% 時附上「還可以再加值 NT$X」（X＝上限－已收款，不扣未付的 pending，避免出現「還可以再加值 NT$0」的矛盾），達 100% 時附上「本月已達上限、N 月 1 日起可以再加值」。提醒搭在原本的加值成功推播上，不另發一則（LINE push 可能計費）。加總查詢失敗時照常送出原本的訊息、照常回 `1|OK`，只是沒有提醒與超額告警。
- **`/加值` 卡片**：價目卡與付款卡都多一行固定的上限說明，讓使用者付款前就知道規則。

### 已知缺口

- **非即時付款**：`TradeLimit` 只限制付款頁本身。ATM 轉帳、超商代碼在付款頁上「取號」之後，繳費期限由藍新另外決定（不受 `TradeLimit` 限制），使用者可能在 30 分鐘保留期過後才繳費，這時本月總額可能超過 NT$50。錢仍會正確入帳，且會觸發上面的超額告警。上線前要在藍新後台確認開了哪些付款方式；只開信用卡的話，剩下的風險只在 `TradeLimit` 是否如文件所述生效，要在 staging 實測（見 `docs/ops/payg-staging-smoke-test.md`）。
- **這是消費保護，不是防盜刷**：上限以租戶（LINE id）計算，而結帳網址裡的 tenantId 只檢查格式；有心人換一個 id 就是新的額度。它保護的是「同一個家庭一不小心加值太多」，不是被盜卡時的總損失。
- 上限是全域常數，沒有「某一戶另外調高」的機制。
- HTTP 層測試在「付款」與「檢查結帳頁／推播」之間用的是真實時鐘；剛好跨過台北月界線（每月最後一天 UTC 16:00:00）的那一瞬間執行會讓斷言翻轉。機率極低，月界線本身已由 `test/db/orders.test.ts` 以固定時間精準覆蓋。

### Rejected alternatives

- **先 SELECT 再 INSERT**：兩個請求之間有空窗，同時送出的兩張單都會看到「還沒超過」。
- **沿用免費額度的 UTC 月界線**：理由見上方「規則」。
- **所有 pending 都算進上限**：點進付款頁卻沒付的人會整個月被鎖住。
- **failed 也保留額度**：刷卡被拒是最常見的失敗，使用者要能馬上換卡重試。failed 之後仍可能被驗過章的 SUCCESS 轉成 paid，這種極少見的超額可以接受。
- **callback 發現超額就不入帳或自動退款**：錢已經收了，拒絕入帳等於吞掉客人的錢；自動退款需要退款 API（目前沒有）。
- **另發一則推播提醒**：多一則 push 成本，訊息拆成兩則也更容易漏看。

## PAYG-5 中印雙語 LINE 用量、餘額與加值介面（Issue #38）

- **`/加值` 指令**：`src/webhook/textCommands.ts` 新增 `/加值`（`/topup`、`isi ulang`）攔截，讀取 `src/db/products.ts` 的 `listActiveProducts()` 目錄，組成 `buildTopUpFlexContainer()`（`src/line/flexMessage.ts`）卡片，金額與 units 並列（NT$10 ・ 100 units 等），按鈕連到既有 `GET /payment/checkout?tenantId=`；目錄讀取失敗或為空時顯示雙語「目前沒有可購買的用量包」，不顯示空卡片。實際扣款與入帳邏輯不變，仍只在 `POST /payment/checkout` 之後、`POST /payment/callback` 完成。
- **`/用量` 卡片擴充**：`buildUsageFlexContainer()` 新增「預付餘額」列（`quota.availableUnits`）與「最近扣量」區塊（`src/db/ledger.ts` 新增 `listRecentUsageEvents()`，只讀最近 completed 的 `usage_events`），並把原本連到 `/訂閱`（舊版訂閱方案）的按鈕改連 `/加值`。既有的每月 1 日重置提示文字不變。
- **餘額不足提醒節流**：`src/auth/quota.ts` 新增 `maybeSendLowBalanceWarning()`，在 `incrementQuotaUsage()` 算出扣款後的剩餘 units（`availableUnitsAfter`）低於 `LOW_BALANCE_THRESHOLD_UNITS`（20 units）時，以 `lowbal-warned:<tenantId>` KV 旗標節流成 24 小時最多推播一次雙語提醒（`LOW_BALANCE_REMINDER_MESSAGE`），呼叫點在 `src/billing/metering.ts` 的 `meterUsage()` 扣款成功之後；推播失敗不影響已經扣款成功的翻譯回覆。沒有 `BOT_KV`（無法算出扣款後餘額或無法節流）時完全不推播，寧可不提醒也不要每則訊息都推播。
- **不影響既有流程**：`/說明`、白名單／雇主群組無限額度與緊急聯絡提示未被修改；`/線上付款`（後來在 #50 併入 `/加值` 邏輯，見下方）、`/訂閱`（舊版訂閱方案文案，仍未整理）維持原樣，避免把兩套計費模型的文案混在一起。

### Rejected alternatives

- 在文字／語音／照片三個 handler 各自判斷並推播餘額提醒：會重複三份節流邏輯且容易漂移；改為集中在 `meterUsage()` 扣款成功後呼叫同一個函式。
- 用第二次 reply 訊息夾帶餘額提醒：LINE 的 `replyToken` 同一個事件只能用一次，且提醒不該綁在使用者剛好觸發的那則訊息上；改用既有的 `pushMessage`（與加值成功通知同一支函式）。
- 同時整理／移除舊版 `/訂閱`、`/線上付款` 的訂閱方案文案：Issue #38 明確只涵蓋 `/用量` 與加值介面，兩套計費模型（舊訂閱制與新 PAYG 預付制）文案整併留待後續 Issue，避免這次變更範圍外擴。

## `/線上付款` 併入 `/加值` 邏輯，checkout base URL 明確設定（Issue #50）

`/線上付款`、`/pay`、`bayar` 曾經是獨立分支，硬編部署網域字串與「NT$ 50 / 月」訂閱制文案，跟 #34／#35 的 PAYG 預付包方向衝突，也完全沒有測試覆蓋。修法：

- **金額與商品敘述的單一真相來源**：`/線上付款` 不再自己組訊息，改成跟 `/加值` 呼叫同一段邏輯（讀 `listActiveProducts()` 目錄、組 `buildTopUpFlexContainer()`），改一處價格就全部一致，不會再有兩份文案各自漂移。
- **checkout base URL 由 `PUBLIC_APP_ORIGIN` 明確提供**：正式與 `env.staging` 應各自在未進版控的 `wrangler.jsonc`（或 CI secrets）設定自己的網域（例如 `<your-worker>.workers.dev` 與 `<your-staging-worker>.workers.dev`）。`src/webhook/textCommands.ts` 裡的 `DEFAULT_APP_ORIGIN` 常數只是本機 `wrangler dev`／測試沒有對應設定檔時的最後防線，正式與 staging 環境都不應依賴它——這正是修好之前的問題：兩個環境都沒設定這個變數，等於「正式環境」與「未設定」是同一種狀態，staging 只要漏設就會產生指向正式站付款頁的連結。
- `/訂閱`（舊版訂閱方案比較卡片）維持原樣，不在本票範圍：它的問題性質相同（硬編「免費版 100 句 vs. 專業版 1000 句」），但獨立另開票處理，避免範圍外擴。

### Rejected alternatives

- **把 `/線上付款` 整個移除**：使用者可能已經習慣這個指令名稱；併入 `/加值` 邏輯讓兩個指令名稱都能用、行為一致，比起直接砍掉一個入口更保守。
- **只改文案字串、不動 checkout URL 設定**：那只解決問題的一半——文案對了但 staging 依然會把使用者導去正式站付款頁，跟 issue 的第一個問題完全沒解決。

### Rejected Alternatives

- **Cache arbitrary translations in KV**: rejected because translated content may contain personal medical data. A cache would become storage of sensitive care communication.
- **Make every allowed user unlock every group**: rejected because `ALLOWED_USER_IDS` can contain more than the employer; only the explicit operational owner ID may activate a family group.
- **Query LINE's full member list on every message**: rejected because it adds an external API call and permission dependency to every translation; the short-lived owner marker uses the existing KV path and stores no conversation content. (What we do instead since 2026-09-27: ask about the single owner ID only when the KV marker is missing, and cache both answers, so a group costs at most one API call per day or week. The single-member profile endpoint also works for unverified accounts, unlike the full member-ID list.)
- **Keep owner group access permanently**: rejected because a group may later stop being part of the family conversation; the seven-day marker is renewed by active owner messages and naturally expires.
- **Use fuzzy matching for short phrases**: rejected because overly broad matching could turn a partial sentence into a canned reply and change meaning. The current table stores explicit variants instead.
- **Hide local phrase source markers from users**: rejected for this private MVP because direct visibility is useful for cost validation and confirms that fixed phrases avoided Gemini. Structured logs still exist, but they are less convenient than a lightweight in-message marker during daily use.
- **Replace Gemini immediately with Google Cloud Translation or DeepL**: rejected for now because pure translation APIs do not preserve the warm caregiver tone as reliably. The provider abstraction now exists (Issue #52, see 「翻譯 provider 抽象層」), so a candidate API can be added as a `caregiverTone: false` adapter and benchmarked; the switch itself still waits until token logs prove text cost is a real problem and a tone post-processing step exists.
- **Use Flash-Lite for text translation**: rejected after production-style examples showed meaning-changing errors for household actions and objects. Keeping all final translation paths on Flash is simpler and safer than adding fragile routing rules.
- **Use one cheap model for all tasks**: rejected because audio transcription and photo OCR have higher safety risk than short text translation.
- **Replace every Gemini path at once**: rejected because the reported quality gap is limited to text translation; changing audio and photo together would enlarge the safety and rollback surface without evidence.

## 翻譯數字守門與語言判斷修正

針對照片藥袋、混合語句與純數字語音的照護安全盲點，本次補強四個確定性守門：

1. **照片數字雙向比對（`src/translate/photoGuard.ts`）**：
   - 原本只檢查「中文摘要 ⊆ 辨識原文」，看護真正照著執行劑量的「印尼文翻譯」即使把 `500mg` 翻成 `50mg` 也完全不會被攔截。
   - 改為同時比對「中文摘要 ⊆ 辨識原文」與「印尼文翻譯 ⊆ 辨識原文」，且原文集合一併解析中文整數（含萬／億）、小數、混寫阿拉伯數字＋中文點小數（含 `兩／两` 與百分比，異常複合寫法整段 fail-closed 遮罩、鐘點時刻與 `分次` 類語境互不干擾）、分數／帶分數與量詞帶「半」寫法（「每日三次」「零點五毫克」「0 點五毫克」「四分之一顆」「一又二分之一顆」「一顆半」「半顆」→ `3`、`0.5`、`0.5`、`0.25`、`1.5`、`1.5`、`0.5`；不合法的複合寫法則整段排除不拆出子元件，防止 `零點五`、`四分之一` 或 `一顆半` 漏出整數子元件而放行劑量錯誤；省略前導零小數刻意排除 `份／噴／下／秒` 以防誤傷動詞與餐飲詞），避免合理轉寫造成誤報。
   - 處理方式刻意不對稱：中文摘要不一致時維持整段替換（家屬還能直接看原文）；印尼文翻譯不一致時則在譯文**最前面加上雙語點名警告**列出對不上的數字，保留譯文供看護比對而非整段清空。
2. **小數點與千分位保守解析（`parseNumberToken`）**：
   - 修正 `0.125`、`0,125` 等開頭為 `0` 的三位小數原本會因「分隔符後剛好三位數字」被誤判為千分位、吃成整數 `125` 的 bug；同時規定整數部分超過 3 位（如 `1234.567`）亦不作千分位合併。
   - 保留 `1.000`／`2,500` 這類雙語歧義（印尼文用 `.` 作千分位、英文／中文用 `.` 作小數點）：同寫法互相比對通過，若模型改變分隔寫法就交由使用者確認，寧可多提醒也不猜語系。
3. **中英／印混寫語言判斷（`src/translate/languageDetect.ts`）**：
   - 將 `detectLanguageMode` 從「出現任何一個中文字就判 `zh`」改為：純拉丁文字（不含中文字）維持判 `id`；含中文字的混寫訊息則先排除網址（僅吃 RFC 3986 ASCII URI 字元，保留緊鄰的中文與全形標點）、含數字或連字號的代碼（如 `SpO2`、`500mg`）、醫療單位／給藥頻次縮寫（`BP`、`HR`、`mg`、`QD`、`tid` 等）以及無小寫散文脈絡的專有藥名（如 `Aspirin`、`Panadol Extra`），再以「CJK 字數 `>=` 印尼文一般單字數才判 `zh`」判斷，兼顧印尼文夾帶中文藥名（`Nenek sudah minum obat 普拿疼 tadi pagi` → `id`）與短中文醫囑夾帶醫療記號（`請量 BP、HR、SpO2`、`停用 Aspirin 100 mg QD` → `zh`）。
4. **純數字語音直通回覆（`src/webhook/audioHandler.ts`）**：
   - 在 `detectLanguageMode` 之前先用 `isNumericOnlyContent` 偵測「500」「2 x 1」等純數字劑量／數量逐字稿（限定長度 `<= 32` 且排除含冒號的時間戳重複迴圈如 `00:01 00:01`），直接原樣雙語前綴回覆、不呼叫第二次翻譯模型，也不靜默當成 `unknown` 丟掉。
   - **Follow-up**：目前純數字語音維持不扣額度（與舊行為「未走完二段翻譯」一致）；是否應因已消耗一次音訊轉錄呼叫而改為計費，待產品決策後另開 PR 調整。

### Rejected alternatives

- **照片印尼文譯文不一致時直接整段遮罩**：看護通常看不懂中文原文，清空譯文只會讓照顧現場完全無文字可讀，且日期／西元轉換也常觸發；改用前置警告並點名可疑數字較安全。
- **用大型模型或正規式猜測 `1.000` 是小數還是千分位**：跨語系藥袋可能同時出現兩種習慣，猜錯會讓 `1mg` 與 `1000mg` 靜默通過，維持同型比對、異型提醒更保守。
- **Known follow-up（CodeRabbit `PRRT_kwDOWfMmTM7JuFwh`）**：`photoGuard.ts` 目前仍採 bag-of-numbers 設計，不會區分「頻率數字」與「劑量數字」（如 `每次兩顆，每日一次` 誤寫 `1 顆` 仍會通過，基線阿拉伯數字亦同），後續需視實際誤報／漏報率評估是否引入角色分區。

## 加值連結簽章與對外網域（checkout signed link）

過去 `/payment/checkout` 的 `GET` 與 `POST` 僅以正規式檢查 `tenantId` 形狀，未驗證連結是否由 bot 簽發，任何人只要改網址裡的 `tenantId` 就能替任意（甚至不存在的）租戶建立 pending 訂單、寫入 `tenants` 資料表並佔住每戶每月 NT\$50 加值上限。同時，`POST /payment/checkout` 送給藍新的 `NotifyURL`／`ReturnURL`／`ClientBackURL` 也直接從 `c.req.url` 推算網域。本次修改如下：

1. **HMAC-SHA256 簽章加值連結（`src/payment/checkoutLink.ts`）**：
   - `/加值`、`/線上付款`（`src/webhook/textCommands.ts`）透過 `buildSignedCheckoutUrl` 簽發帶 `tenantId`、`exp`（有效 60 分鐘，`CHECKOUT_LINK_TTL_SECONDS = 3600`）與 `sig`（base64url）的結帳連結；簽章內容帶版本前綴 `care-translate/checkout-link/v1\n<tenantId>\n<exp>`。
   - `/payment/checkout` `GET` 與 `POST` 在碰觸 D1 `tenants`／`prepaid_orders` 之前以 `crypto.subtle.verify`（常數時間比對）驗章，並將簽章欄位以 `<input type="hidden">` 帶入表單提交。過期回 `403 EXPIRED_LINK_PAGE`，缺少／竄改回 `403 INVALID_LINK_PAGE`。
   - **獨立密鑰且 fail-closed**：使用獨立 Worker secret `CHECKOUT_LINK_SECRET`（修剪空白後 UTF-8 長度須 `>= 32 bytes`，不共用 `LINE_CHANNEL_SECRET`，避免任一邊輪替密鑰影響另一邊）。當 `PAYMENTS_ENABLED="true"` 卻未設定或密鑰過短時，`/加值` 回雙語暫停提示並發送 `sendAlert`，`/payment/checkout` 回 `503 UNAVAILABLE_PAGE`，絕不退回成未簽章模式。
   - 允許合法的新 LINE 使用者在還沒翻譯過任何訊息之前就先 `/加值`（只要持有 bot 在群組／對話簽出的有效連結，建單仍照舊建立錢包列，不會誤擋新戶）。
2. **`PUBLIC_APP_ORIGIN` 嚴格驗證與 fail-closed（`src/routes/payment.ts`、`src/webhook/textCommands.ts`）**：
   - `getPublicAppOrigin` 僅接受純 HTTPS origin（無路徑、query 或 hash；非 localhost）。`/加值` 缺失或無效時 fail-closed 並告警，不退回假網域；`POST /payment/checkout` 在呼叫 `createPrepaidOrder` **之前**先驗證 origin，非本機 loopback 缺失或無效時回 `503` 且不寫入任何 `pending` 訂單，避免白白佔住租戶 NT\$50 月上限。
3. **`mismatch` 回傳頁 `/客服` 文案修正**：
   - `RETURN_PAGE_COPY.mismatch` 曾指引使用者「傳送 `/客服`」，但程式沒有這個指令，傳了會被當成一般訊息翻譯或遭陌生人私訊閘門擋下。改為請使用者先截圖保留畫面，再透過 LINE 聯繫我們（專屬 `/客服` 指令列為後續產品功能決定）。

### Rejected alternatives

- **共用 `LINE_CHANNEL_SECRET`**：輪替 LINE webhook 密鑰會讓進行中的結帳連結全部失效，反之亦然，違反密鑰隔離原則。
- **在 KV 存一次性 nonce 表格**：需要額外 KV 寫入與清理，在使用者打開頁面後又重新整理或送出表單時容易把正常結帳踢掉；短期 60 分鐘 TTL＋已存在的每月 NT\$50 上限已足夠封住跨戶濫用。
- **密鑰未設定時退回允許未簽章連結**：等於部署漏設密鑰時靜默關閉保護，高風險付款入口必須 fail-closed。

## LINE 雙語圖文選單（Rich Menu）與部署腳本

- **單一真相來源**：`src/line/richMenu.ts` 集中定義 `RICH_MENU_SIZE`（`2500 × 843` compact）、`RICH_MENU_TILES`（2×2 雙語四格）、`validateRichMenu()`、`buildRichMenuSvg()` 與 `inspectRichMenuImage()`。JSON 熱區座標與 SVG 圖面由同一份資料衍生，不會錯位；模組本身不依賴 Node 內建 API，可同時在 Worker／測試／CLI 腳本使用。
- **選用四格 compact 對應既有指令**：`/用量`、`讀取文字`、`/加值`、`/說明`，色彩沿用 `src/line/flexMessage.ts`。採用 `2500 × 843` 而非 `2500 × 1686`，減少手機對話遮蔽並保持足夠大的點擊熱區。
- **部署腳本 `scripts/setup-rich-menu.ts`**：支援 `--dry-run`（離線驗證 JSON）、`--write-svg`（輸出雙語 SVG）、`--apply`（先驗證圖片魔數／大小／像素再建選單、上傳圖片與設預設；上傳失敗時會嘗試回復刪除空選單）、`--list`、`--cleanup`（只清同名且非預設的舊選單）與 `--delete`。操作流程與平台限制見 [`docs/ops/rich-menu.md`](docs/ops/rich-menu.md)。
- **平台限制（1:1 vs 群組）**：LINE Rich Menu 只顯示在 1:1 聊天室，不會出現在群組。在「群組開放、私訊關閉」設定下，非白名單陌生人點按鈕會先收到「請到群組使用」提示（`groupOnlyHint.ts`）；白名單 1:1 使用者與 owner 可直接執行指令。

### Rejected alternatives

- **在 Rich Menu 放 `/緊急聯絡` 按鈕**：`src/webhook/textCommands.ts` 目前沒有該指令，放上去會落入翻譯模型並浪費額度；緊急狀況現階段由 `src/translate/safetyGuard.ts` 自動偵測並附加 `EMERGENCY_CONTACT`。
- **同時放 `/訂閱` 與 `/加值`**：推廣期兩者回傳同一張價目卡，且付費開啟後 `/訂閱` 仍含舊版月費文案，並排只會混淆使用者。
- **把 `sharp` 當成執行期依賴轉 PNG**：避免為了一次性手動部署腳本新增原生二進位套件；改為產出零依賴 SVG（並使用幾何圖示避免缺 Emoji 字型亂碼），部署時接受 `--image=<path>` 或自動偵測本機 `rsvg-convert`／`magick`。
- **把 `/後台` 放進共用選單**：屬 owner 專用 1:1 指令，不可曝露於共用圖文選單。

## Nuxt 3 公開唯讀 AI 照護評測與安全基準面板（`apps/eval-viewer`，Issue #10）

為了讓維護者、母語抽查者與外部審查者不必翻閱數千行 JSON 或本機 CLI log 就能檢驗翻譯品質與安全防線，在 `apps/eval-viewer/` 新增以 **Nuxt 3 + Vue 3 (`<script setup lang="ts">`) + Tailwind CSS + Vitest** 建置的純靜態（SSG）互動式儀表板。

### 核心設計決策

- **最小權限同構共用（Single Source of Truth without Worker Type Bleed）**：`apps/eval-viewer/nuxt.config.ts` 與 `vitest.config.ts` 只透過三個窄別名（`@care-benchmark-rules` → `scripts/benchmarkRules.ts`、`@care-safety-guard` → `src/translate/safetyGuard.ts`、`@care-fixtures` → `scripts/fixtures`）對接零外部依賴的純 TypeScript 規則模組與全虛構語料。前端在瀏覽器直接執行與線上 Worker 完全同源的 `runHardChecks()` 與 `detectDangerSignals()`，題庫或規則一改，面板與測試自動同步；同時將根目錄 Cloudflare Worker 專屬的 D1／KV 全域型別隔絕於瀏覽器 DOM `tsconfig` 之外。
- **三層評測指標強制分離（Anti-Misuse Metric Hierarchy）**：`apps/eval-viewer/utils/reportMetrics.ts` 嚴格實作 `docs/quality/care-translation-benchmark.md` 第 3 節防誤用規範——Tier 1 硬性 PASS 率、Tier 2 獨立風格通過率、Tier 3 照護語氣 0–2 分量尺分開呈現，且 Tier 3 **只採計 `hardPass === true` 的句子**，避免流暢客氣但翻錯吃藥對象或丟失否定詞的危險譯文拉高平均分。
- **誠實標示內建示範快照 ＋ 純前端記憶體匯入真實報告**：公開 repo 不提交非決定性的 `scripts/out/benchmark-*.json`；面板預設載入明確標註 `isDemoSnapshot: true` 的示範對照快照（其硬性檢查結果仍由 `runHardChecks()` 對代表性誤譯輸出即時運算，而非手寫假布林），並支援透過檔案選擇或拖曳在瀏覽器記憶體解析本機 `benchmark-translation.ts` 產出的 JSON 報告。匯入驗證失敗時保留前一份有效報告不清空畫面；SSR 預渲染階段每次建立獨立唯讀 store，避免跨請求單例狀態污染。
- **與線上 Worker 執行期完全隔離**：`wrangler` 僅打包 `src/index.ts`，根目錄 `vitest.config.ts` 明確限定 `include: ["test/**/*.test.ts"]`，`.github/workflows/ci.yml` 以獨立平行 job 驗證 `apps/eval-viewer` 的 `typecheck`、`vitest` 與 `nuxt generate`，對第一線看護使用的 LINE Bot 零執行期風險。

### Rejected Alternatives

- **另開獨立 repo 複製 `benchmarkRules.ts`、`safetyGuard.ts` 與 JSON 語料**：一旦主 repo 修補危險訊號正則（如 PR #86 數值解析與填充詞抑制）或新增題目，展示面板就會與真實防護邏輯脫節漂移。
- **將整個 repository 根目錄掛為單一 `@care-root` 別名**：Nuxt 會將別名指向的整個目錄納入 `.nuxt/tsconfig.json` 的 `include`，導致 `vue-tsc` 把 `src/db/*` 與 `test/*` 的 Cloudflare `D1Database`／`KVNamespace` 全域型別捲入前端 DOM 檢查並報錯，也破壞前端不應碰觸後端資料庫層的邊界。
- **在公開面板內直接串接 OpenAI／Gemini API 做即時翻譯沙盒**：公開前端暴露金鑰或代理端點會帶來濫用扣費與資安風險；決定性硬性規則（`runHardChecks`）與危險訊號守門（`detectDangerSignals`）本來就是純本地同步運算，在瀏覽器端 0ms 執行更能凸顯本專案「安全守門不依賴 LLM」的架構特質。
- **合併硬性通過率與語氣分為單一加權總分（Leaderboard Score）**：違反 Benchmark 規格第 3 節——照護情境中一句意思相反但語氣滿分的譯文是安全事故，不是部分得分。

### GitHub Pages 自動部署

公開線上 Demo 由 `.github/workflows/deploy-eval-viewer.yml` 部署至 GitHub Pages，與 Cloudflare Worker 正式站部署流程完全解耦：

- **路徑精準觸發**：僅在 `main` 更新 `apps/eval-viewer/**`、`scripts/benchmarkRules.ts`、`src/translate/safetyGuard.ts`、`scripts/fixtures/**` 或 workflow 本身時觸發（並支援 `workflow_dispatch` 手動觸發），確保同構規則或語料異動時公開 Demo 自動同步，且不與純後端修改搶佔部署佇列。
- **動態 `NUXT_APP_BASE_URL`**：透過 `actions/configure-pages@v5` 取得 `base_path`，並正規化成單一前導與結尾斜線後注入 `NUXT_APP_BASE_URL` 執行 `npm run generate`；不論是專案子路徑（`/care-translate/`）、`<owner>.github.io` 根網域或自訂網域（`/`），`_nuxt/` 靜態資源、`_payload.json` 與四個預渲染路由（`/`、`/benchmark`、`/safety`、`/playground`）都能正確解析。
- **驗證先於 Pages 查詢與最小權限**：`build` 僅持 `contents: read` 與 `pages: read`，並先完成 `npm test` 與 `npm run typecheck` 才呼叫 `configure-pages`，確保程式錯誤不會被「尚未啟用 Pages」遮蔽；`deploy` 獨立持有 `pages: write` 與 `id-token: write`，並以 `concurrency.cancel-in-progress: false` 序列化發布，避免部署中途被取消。
- **一次性人工啟用**：維護者需在 repo **Settings → Pages → Build and deployment → Source** 選擇 **GitHub Actions**，未啟用前 `actions/configure-pages` 會明確報錯而不靜默跳過。
- **Rejected Alternatives**：
  - 在 `nuxt.config.ts` 硬編 `app.baseURL: "/care-translate/"`：會破壞 Fork repo、自訂網域與本地 `nuxt preview` 的根路徑行為。
  - 改用推送 `gh-pages` 分支的舊式部署：需要額外 `contents: write` 權限、會污染 Git 歷史，且預設會經過 Jekyll 過濾 `_nuxt/` 目錄與 `_payload.json`；官方 `actions/upload-pages-artifact@v3` + `actions/deploy-pages@v4` 可直接發布 `.output/public` 靜態成品。

## 隱私遮罩、金鑰標頭化與 Webhook 去重硬化

1. **LINE ID log 遮罩（`src/privacy/logGuard.ts`、`src/webhook/eventAccess.ts`、`src/auth/quota.ts`）**：
   - 新增 `maskLineId(id)`：長度 `>= 9` 的 LINE ID 只保留前綴字母與末四碼（如 `U***cd12`），短字串僅留 `U***`。足夠在同一段 `wrangler tail` 追蹤同一位使用者／群組，但無法拿來反查或呼叫 LINE API。
   - 拒絕不加 salt 的 hash（對已知 ID 仍可直接暴力比對），也避免引入額外 secret 專門維護 log salt。
2. **Gemini API key 改走 `x-goog-api-key` header（`src/gemini/client.ts`）**：
   - 從 `?key=` URL query 移到 request header，避免錯誤訊息、代理與觀測工具因紀錄 URL 而外洩金鑰；同步移除測試環境對 URL query 帶 key 的依賴。
3. **驗簽後的 JSON 解析防護（`src/routes/webhook.ts`）**：
   - `JSON.parse(rawBody)` 與 `Array.isArray(body.events)` 檢查改為明確捕獲並回傳 HTTP `400`（記錄 `webhook_invalid_json`／`webhook_invalid_body`），不再讓損毀 payload 丟出未捕獲例外冒成 `500` 混入伺服器故障告警。
4. **`webhookEventId` 去重保護（`src/webhook/eventDedupe.ts`、`src/routes/webhook.ts`）**：
   - 在授權閘門通過後、於 `waitUntil` 背景工作內以 `BOT_KV` 鍵 `webhook-event:<eventId>`（TTL 24 小時）做去重，記錄 LINE 重送時是否帶 `deliveryContext.isRedelivery`。
   - **執行順序取捨（先寫標記、再處理）**：因為路由先回 `200` 再進入 `waitUntil`，背景 crash 本來就不會觸發 LINE 重送；若等處理完才標記，LINE 逾時重送在首次請求尚未完成前抵達會造成模型被呼叫兩次、重複產生 LLM 費用，因此選先標記再處理。
   - **Fail-open**：去重只是省模型成本而非授權邊界；沒有 `BOT_KV` 或 KV 異常時仍放行翻譯，避免 KV 故障中斷照護溝通。
5. **Follow-up（刻意不在此 PR 修改）**：
   - 免費額度月重置（`quota.ts` 的 `getCurrentPeriodStart`）目前以 UTC 切月，與每日限流層（`Asia/Taipei`）及加值月上限（`Asia/Taipei`）時區不一致。因屬高風險計費／額度核心且與額度層 PR 鄰近，列為獨立 follow-up 另案處理。

## 外部呼叫逾時與資源上限預算

為避免背景任務卡死在 LINE 下載或模型重試、進而超出 Cloudflare Workers `waitUntil` 約 30 秒上限或 LINE `replyToken` 有效時間（實務約 30–60 秒），各外部呼叫與串流下載採明確預算配置：

| 階段 / 元件 | 逾時或資源上限 | 失敗行為與註記 |
| --- | --- | --- |
| LINE 內容下載（`src/line/contentClient.ts`） | `CONTENT_FETCH_TIMEOUT_MS = 10,000 ms`（含讀 body）；`MAX_CONTENT_BYTES = 10 MB` | 先看 `Content-Length`，並於 `ReadableStream` 邊讀邊數超過即 `cancel`；回 `null`，由既有 handler 回雙語「無法取得語音／照片」 |
| Gemini `callGemini`（`src/gemini/client.ts`） | `GEMINI_TOTAL_BUDGET_MS = 15,000 ms`（含所有重試）；`GEMINI_MIN_ATTEMPT_MS = 3,000 ms`；`RETRY_DELAY_MS = 500 ms`；`MAX_RETRIES = 2` | 單一 `AbortController` 控總預算；重試前檢查扣掉退避後是否還有 `>= 3s`，不足則記錄 `gemini_retry_skipped_budget` 並提早結束交由上層 fallback |
| OpenAI text（`src/openai/client.ts`） | `OPENAI_TIMEOUT_MS = 15,000 ms` | 單次請求逾時即回 `null`，交由 `providerRouter` fallback 至下一家 provider |
| Cloudflare `waitUntil` 執行視窗 | 約 30 秒（平台非同步背景額度） | 語音流程串接 `下載 (<=10s) + 逐字稿 + 翻譯`；超過將無法執行到 LINE reply，必須靠單段上限把風險壓在視窗內 |
| LINE `replyToken` 效期 | 約 30–60 秒（LINE 官方僅能使用一次且具時效） | 目前回覆統一走 `replyMessage`，若前置總時間過長導致 reply 失敗會觸發既有告警；語音兩段 Gemini 總時間與 push fallback 列為後續追蹤 |

### Design Decisions & Rejected Alternatives

- **單一總預算 `AbortController`＋最低剩餘嘗試門檻（不每次重試重置 15 秒）**：若 429/503 重試每次重新計時 15 秒，兩次重試最壞可拖到 45 秒以上，直接超過 `waitUntil` 視窗與 `replyToken` 效期；共用單一 `deadline` 並在等退避前檢查是否還有至少 `3s`，才能同時保留首輪完整 15 秒與避免發出注定被秒砍的重試。
- **`ReadableStream` 邊讀邊算上限（不只檢查 `Content-Length`）**：chunked 傳輸可能沒有 `Content-Length` 或標頭不可信；邊讀邊累計並在超限時立即 `reader.cancel()`，可避免大檔把 Worker 128 MB 記憶體吃光才拒絕。
- **尚未強制總串接 push fallback**：本次不更動 `audioHandler` / `photoHandler` 回覆機制，保持既有的 `replyToken` 行為與雙語錯誤文案不變，降低跨 handler 改動風險。

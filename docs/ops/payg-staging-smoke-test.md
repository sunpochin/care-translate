<!--
檔案用途：Issue #37 的 PAYG staging smoke test 清單——把 9 項驗證範圍逐一對應到現有自動化測試，並列出「staging 資料層隔離完成後」要跑的可重現步驟。
所在層：docs/ops，操作文件，不是設計文件；設計決策見 TECHNICAL.md 對應章節。
主要關聯：docs/ops/staging-data-isolation.md（#91 前置手冊）、docs/payment/newebpay-prepaid.md、TECHNICAL.md「PAYG 退款、人工調整與部署 rollback（Issue #37）」一節。
-->

# PAYG staging smoke test 清單（Issue #37）

## 現況與依賴（先讀這段）

⚠️ **本文件的「實際在 staging 執行」章節目前不可執行。** Issue #91 尚未合併：`wrangler.jsonc` 的
`env.staging` 與正式環境共用同一個 D1（`database_id` 相同）與同一個 KV namespace（`id` 相同），
只有 Worker 本身與 LINE channel 是獨立的。任何會寫入資料的操作（migration、額度調整 SQL、實際跑一輪
文字／語音／照片翻譯讓 bot 扣量、打開 `PAYMENTS_ENABLED` 走完整付款流程）在目前設定下都是直接寫入
**正式資料庫**，不是「在安全的 staging 試跑」。

因此本次（Issue #37 這一輪）只完成：

1. 下面「驗證範圍 → 自動化測試對照表」：9 項驗證範圍裡，8 項有可重現的自動化測試涵蓋且全數通過；
   第 9 項的「金額上限」子項當時完全沒有程式碼與測試（2026-09-27 已由 Issue #117 補上，見下方對照表第 9 列）。
2. 「staging smoke test 步驟腳本」：寫清楚**之後**（#91 合併、staging 有自己的 D1／KV 之後）該怎麼跑，
   但本次**不執行**任何會寫入 staging 資料的步驟。
3. 明確列出目前唯一無法用自動化測試涵蓋、也不打算現在做的缺口（見文末「尚未處理事項」）。

當 #91 合併、`docs/ops/staging-data-isolation.md` 的隔離驗證完成後，執行者需要做的只有：把下面
「步驟腳本」章節逐步跑過一次，把每一步的實際輸出貼進一份新的驗證紀錄（PR 或 issue comment），
不需要重寫腳本本身。

## 驗證範圍 → 自動化測試對照表

以下 9 項是 Issue #37 的驗證範圍；第 9 項的「金額上限」子項在 2026-09-20 時還沒有程式碼（已於 2026-09-27 由 Issue #117 補上），
其餘 8 項都有自動化測試涵蓋（多數是真 D1／miniflare 或完整 webhook 流程測試，個別項目的覆蓋深度見下表
「涵蓋內容」欄的說明，不是每一列都同等紮實）。全數在本次驗證時以 `npx vitest run` 重跑並確認通過
（813 tests passed，見文末「本次驗證結果」）。

| # | 驗證範圍 | 對應自動化測試 | 涵蓋內容 |
| - | -------- | -------------- | -------- |
| 1 | 新租戶取得免費額度 | `test/auth/quota.test.ts`（`checkQuota` 對全新租戶的初次額度計算）、`test/billing/metering.test.ts`「新租戶第一則訊息扣款後不該誤觸低餘額提醒」 | ⚠️ 這兩份測試都用 mock D1，驗證的是 `checkQuota()`／`ensureWallet()` 對「全新租戶」的邏輯本身；`test/auth/quotaMonthlyReset.test.ts`、`test/auth/quotaEntitlement.test.ts` 雖是真 D1，但情境是「上個月已存在的租戶」跨月重置，不是真正全新 INSERT 的租戶，目前沒有真 D1 測試涵蓋「全新租戶第一次 `checkQuota()` 建立資料列」這條路徑，是已知的覆蓋缺口 |
| 2 | 成功付款後只入帳一次 | `test/routes/payment.test.ts:303`「付款成功只加值一次：重複 callback 回 1\|OK 但餘額、帳本與推播都不再增加」；`test/routes/payment.test.ts:466`「訂單更新成付清但帳本早已有同一筆 credit 時回 1\|OK，不重複加值」 | `settlePrepaidOrder()` 的 `credit_ledger.idempotency_key = order:<id>` UNIQUE 邊界，真 D1 驗證 |
| 3 | 文字／音訊／圖片成功後正確扣量 | `test/webhook/textHandler.test.ts`、`test/webhook/photoHandler.test.ts:309`「bills a successful photo recognition at the photo unit rate for the resolved provider」（文字／照片都在 webhook 整合測試層級驗證扣了多少、扣給誰）；音訊只有 `test/billing/metering.test.ts` 的獨立 `meterUsage()` unit test 驗過金額，`test/webhook/audioHandler.test.ts` 目前只驗證「失敗不扣量」，沒有整合層級的成功扣量金額斷言 | 文字／照片是整合測試層級驗證，音訊的成功扣量驗證目前停在 unit test 層級，是已知的覆蓋落差（回歸風險：audioHandler 若漏呼叫 `meterUsage()` 或傳錯 duration／provider，現有 webhook 測試不會抓到） |
| 4 | provider 失敗不扣量 | `test/webhook/audioHandler.test.ts:434`「does not charge usage when the transcript succeeds but the translation call fails」；`test/webhook/quotaMetering.test.ts:166`「does not charge usage when the LINE reply itself fails」；photo／text 對應測試同樣覆蓋 | 翻譯或 LINE 回覆任一階段失敗都不呼叫 `meterUsage()` |
| 5 | LINE 重送不重複扣量 | `test/webhook/quotaMetering.test.ts:217`「uses the LINE webhookEventId as the metering idempotency key so redeliveries repeat it」；`test/db/ledgerD1.test.ts:244`「LINE 重送同一把 key：不再扣款、不再加 used_count、不再寫 debit，回報 accepted + duplicate」 | 冪等鍵 `tenantId:messageType:eventId`，真 D1 驗證重送不二次扣款 |
| 6 | 退款或人工調整留下完整帳本 | `test/db/ledgerD1.test.ts:368`「加值：帳本多一列 credit」；`:400`「人工調整（adjustment）：帳本多一列 adjustment、wallet 加上 units；同一把 key 重試不再加」 | `recordCreditEvent()` 的 refund／adjustment 正向與冪等重試皆有真 D1 測試；退款目前無 API，只有底層記帳函式（見 TECHNICAL.md 說明） |
| 7 | 餘額歸零與每月免費額度重置 | `test/db/ledgerD1.test.ts:217`「餘額剛好等於 units 也扣得到，扣完是 0 而不是被 >= 擋下」；`test/auth/quotaMonthlyReset.test.ts:64,79,96,112,155,177` 六組跨月重置情境 | 涵蓋餘額歸零時的扣款邊界、跨月重置補回免費額度、並行預檢的冪等性 |
| 8 | 白名單帳戶持續可用 | `test/auth/unlimitedAccess.test.ts` 全部 8 組測試（環境變數白名單、逗號分隔、管理者本人、扣量側短路、KV 讀取異常不影響白名單） | 白名單租戶不查 D1、不寫帳本、不受推廣期加碼影響 |
| 9 | 金額上限與中印雙語畫面 | 雙語畫面：`test/webhook/promoTextCommands.test.ts`、`test/routes/paymentsDisabled.test.ts`、`test/line/flexMessage.test.ts`。金額上限（2026-09-27 由 Issue #117 補上）：`test/db/orders.test.ts`「每月加值上限」區塊（真 D1：台北月界線、pending 保留、failed／mismatch）、`test/routes/payment.test.ts`「每月加值上限（Issue #117）」區塊（結帳頁只列放得下的包、409 不建單、推播 80%／100% 提醒）、`test/billing/topUpCap.test.ts` | 中印雙語文案（含推廣期關閉付費入口的提示）有完整測試；每租戶月加值上限 NT$50 有真 D1 與 HTTP 層測試（本表上方「本次驗證結果」是 2026-09-20 的紀錄，當時上限尚未實作） |

## 本次驗證結果（2026-09-20，非 staging，本機／CI 環境）

```
npm run typecheck    → 通過（tsc --noEmit 兩次都無錯誤）
npm run format:check → 通過（All matched files use Prettier code style!）
npx vitest run       → 50 test files, 813 tests, 全數 passed
```

以上都在本機容器內執行，讀寫的是 vitest 內建的 miniflare in-memory D1／KV，**沒有連線到任何真實的
Cloudflare 資源**，因此不受 #91 的資料隔離風險影響，可以放心在本次直接執行。

## staging smoke test 步驟腳本（#91 合併後才執行）

以下步驟需要 staging 已經有自己的 D1／KV（`docs/ops/staging-data-isolation.md` 完成、驗收條件都打勾），
且執行者已切換到 `docs/payment/newebpay-prepaid.md`「尚未包含」清單以外的正常付款流程。**現在不要跑
第 2～7 步**——第 7 步同樣會實際扣量、寫入 `usage_events` 並改動 `wallets.available_units`，跟第 2～6 步
一樣，在 staging 有自己的 D1／KV 之前都是直接寫入正式資料庫，不是安全的試跑。第 8、9 步依賴前面步驟
留下的狀態，同樣要等隔離完成後才有意義一起跑。

1. **（現在可以做，唯讀）確認 staging Worker 存活**：對 `https://<staging worker>/` 或健康檢查路由發一個
   GET，確認回應正常、且回傳的不是正式站的內容。這一步不寫入任何資料。
2. **新租戶免費額度**：用一個先前沒出現過的假 LINE userId 在 staging bot 傳一句話，`/用量` 應顯示推廣期
   額度（300 units）扣掉這次翻譯的實際單價。**單價依實際成功的 provider 而定，不要假設固定是 1**：
   若 staging 設定了 `OPENAI_API_KEY`，文字任務會先走 OpenAI（3 units），只有 OpenAI 失敗 fallback 到
   Gemini 才是 1 unit（見 `src/translate/providerRouter.ts` 的 `TASK_PROVIDER_ORDER` 與
   `src/translate/providers/*.ts` 的 `pricing`）；先查 `usage_events.provider` 確認實際扣款的是哪一家，
   再對照 `available_units` 是否等於 `300 - 該 provider 的單價`。對照 staging D1：
   `SELECT monthly_limit, available_units FROM tenants JOIN wallets ...`（僅供人工核對，不要依賴這條 SQL
   做斷言，實際欄位以 `src/db/schema.sql` 為準）。
3. **文字／音訊／圖片扣量**：對同一個假租戶依序傳文字、一段 <60 秒語音、一張圖片（觸發「讀取文字」），
   每次翻譯成功後查 `usage_events`，確認 `units`／`message_type`／`provider` 符合
   `src/translate/providers/*.ts` 的 `pricing`（文字 1、音訊每 30 秒 5、照片 5，OpenAI 文字 3）。
4. **provider 失敗不扣量**：暫時把 staging 的 `GEMINI_API_KEY`／`OPENAI_API_KEY` secret 改成無效值
   （測試完務必改回來），傳一句話確認收到雙語道歉訊息、`usage_events` 沒有新增列、`wallets.available_units`
   不變。
5. **LINE 重送不重複扣量**：⚠️ **不要直接重放第一次成功處理過的原始 webhook payload**——`replyToken`
   是一次性的，第一次處理若已經成功呼叫過 LINE Reply API，原封不動重放同一個 payload 只會在
   `replyMessage()` 那一步就被 LINE 拒絕（token 已使用），流程根本到不了 `meterUsage()`，看到「第二次沒有
   扣量」不能證明冪等鍵擋下了重複扣款，只證明了 reply token 失效。這條不變量的核心邏輯已經由
   `test/db/ledgerD1.test.ts:244`（真 D1，直接呼叫 `recordUsageEvent()` 兩次帶同一把 idempotency key，
   不經過 LINE reply）證明過；staging 這一步只做**輔助性**的抽查，方法擇一：
   - 用一個測試訊息，趁 LINE 尚未把第一次 webhook 標記為已送達前製造真正的網路層重送（不容易人工觸發，
     多半只能等真的發生）；或
   - 接受這一步在 staging 上不容易可靠重現，改成人工檢查 log：正常一次翻譯只會看到一組
     `user_message_received` → `line_reply_start` → `webhook_reply_sent`，不應該出現同一個
     `webhookEventId` 觸發兩次 `usage_events` 寫入。
   把這一步定位成「額外的人工抽查」，不是這個不變量的主要驗證證據。
6. **付款流程（PAYMENTS_ENABLED 目前預設關閉）**：因為 #89 之後付費入口整批關閉，要驗證付款流程必須：
   1. 用 `wrangler secret put PAYMENTS_ENABLED --env staging` 暫時設成 `true`（只在 staging，且僅限本次
      驗證時段）。
   2. 依 `docs/payment/newebpay-prepaid.md`「staging gateway 設定」章節走一次藍新測試卡付款，確認
      `/payment/callback` 只入帳一次（重放同一個 callback body 兩次，餘額只增加一次）。
   3. **月加值上限（Issue #117）**：同一個假租戶付完 NT$30 後，重新開啟加值頁應只剩 NT$10 包並顯示「本月還可以加值
      NT$20」；再付 NT$10 後，LINE 推播要附上「本月已加值 NT$40…還可以再加值 NT$10」的提醒。另開一個假租戶付 NT$50，
      加值頁應顯示「本月加值已達上限」，直接 POST 任何包要回 409 且 `prepaid_orders` 沒有多一列。
      **付款頁過期**：開一張單停在藍新付款頁不動，超過 15 分鐘（`TradeLimit=900`）後再嘗試付款，應該無法完成；
      也要記下藍新測試後台實際開了哪些付款方式（信用卡以外的 ATM／超商代碼取號後繳費期限不受這個限制，
      見 TECHNICAL.md「已知缺口」）。
   4. **驗證完成後立刻把 `PAYMENTS_ENABLED` 改回 `false`（或直接移除該 secret）**，恢復推廣期關閉付費
      入口的預設狀態；不要讓 staging 的付款入口長期開著。
7. **餘額歸零與月重置**：用假租戶把預付餘額用到剛好等於下一次翻譯需要的 units，確認那一次扣到 0 後、
   再傳一句話會被 `QUOTA_EXCEEDED_MESSAGE`／`INSUFFICIENT_UNITS_MESSAGE` 擋下（雙語）；月重置本身無法在
   smoke test 當下觸發（要等真的跨月），改以 `test/auth/quotaMonthlyReset.test.ts` 的真 D1 回歸測試為準，
   staging 只需確認「用完會被擋」這半段行為。
8. **白名單帳戶持續可用**：用 `ALLOWED_USER_ID`／`ALERT_LINE_USER_ID` 對應的帳號傳訊息，確認回覆不受
   上面第 7 步的額度耗盡影響（白名單帳號應完全不受限）。
9. **中印雙語畫面**：肉眼檢查上面每一步驟收到的訊息與 Flex 卡片，確認繁體中文與印尼文並列，沒有只出現
   單一語言的文案。

完成後，把每一步的實際輸出（截圖或 log 摘要，**不含真實使用者資料**）整理成一份新的驗證紀錄附在對應
PR 或 issue comment 裡，不需要修改這份腳本本身。

## 尚未處理事項

- ~~**每租戶月消費上限（NT$50）**~~：2026-09-27 已由 Issue #117 實作並補上測試（見上方對照表第 9 列）。
- **自動續扣（訂閱制自動扣款）**：第一版刻意只做預付用量包，不做自動續扣，見
  [`docs/product/payg-pricing-mvp.md`](../product/payg-pricing-mvp.md) 與
  [`docs/payment/newebpay-prepaid.md`](../payment/newebpay-prepaid.md)「尚未包含」一節。
- **正式電子發票**：完全沒有串接（無論隨機碼、手機條碼或會員載具），`prepaid_orders`／`credit_ledger`
  也沒有任何發票相關欄位；正式收款前必須先確認是否需要開立統一發票（依稅籍身分與每月銷售額而定）與需要時的
  串接方式，這與 #39 的成本閘門一樣是另一個前置事項，追蹤於 #118，見 `docs/payment/newebpay-prepaid.md`「尚未包含」一節。
- **staging 資料層隔離（Issue #91）**：本文件的「staging smoke test 步驟腳本」章節在 #91 合併前不可執行，
  見文首「現況與依賴」。

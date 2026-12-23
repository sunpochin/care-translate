<!--
檔案用途：記錄「付費會員（premium）與儲值餘額」的資料模型決策：為什麼不用布林欄位、儲值記在哪裡、權益怎麼到期與撤銷。
所在層：docs/product，與 payg-pricing-mvp.md（價格與 units 假設）互補；本檔只談資料模型與階段路線。
主要關聯：src/db/schema.sql（subscription_plans、entitlement_events）、src/db/entitlements.ts、src/auth/quota.ts、src/db/ledger.ts。
-->

# 付費會員與儲值的資料模型（Entitlement Model）

狀態：Phase 0（資料模型與帳本層）已實作並有真 D1 測試；Phase 1（訂閱訂單與付款流程）尚未開始，付費入口仍由 `PAYMENTS_ENABLED` 關著。

## 一句話回答

- **「儲值多少」不需要新欄位，已經做好了**：可扣餘額在 `wallets.available_units`，歷史真相在 append-only 的 `credit_ledger`。
- **「是不是 premium」不要用布林欄位**：改用「有起訖時間的授予事實」`entitlement_events`；`tenants.tier` 只是它的快取。

## 為什麼不加 `premium` 布林欄位

一個 `premium INTEGER` 欄位在寫下去的當天是夠用的，但它答不出下面五個問題，而這五個問題會在第一次收款、第一次退款或第一次客訴時全部出現：

| 問題 | 布林欄位 | 授予帳本 |
| --- | --- | --- |
| 什麼時候到期？ | 答不出來，需要再加一個欄位 | `ends_at` |
| 是誰給的？付款、贈送、還是客訴補償？ | 答不出來，需要再加一個欄位 | `source` |
| 退款後怎麼收回，而且事後查得到？ | 只能把 1 改成 0，改完就沒有痕跡 | 新增一列 `revoke`，原本那筆留著 |
| 使用者提前續約，剩下的天數怎麼辦？ | 沒有地方可以延長 | 從現有 `ends_at` 往後加 |
| 這個月的帳對不對？ | 無從對帳 | 每一次授予都有 `idempotency_key` |

每補一個欄位就多一個「忘記一起更新」的機會。一列一件事實的帳本則相反：資料表本身就記得完整的事情經過，`credit_ledger` 已經是同一個模式，權益沒有理由自己發明第二套。

## 三層資料，誰是真相、誰是快取

| 層 | 資料表 | 是什麼 | 誰寫 |
| --- | --- | --- | --- |
| 事實（真相） | `credit_ledger`、`entitlement_events` | append-only，永不 UPDATE、永不 DELETE | `src/db/ledger.ts`、`src/db/entitlements.ts` |
| 餘額快照 | `wallets.available_units` / `free_units` | 現在還能扣多少 | 與帳本在同一個 D1 交易裡 |
| 顯示／預檢快取 | `tenants.tier`、`tenants.monthly_limit`、KV `quota:{tenantId}` | 為了不要每則訊息都重算 | 授予時寫入，過期時由 `checkQuota` 自動修正 |

規則很簡單：**錢與權益只能從第一層長出來**，下面兩層壞掉都可以重建，但重建不了的東西不可以只存在第二、三層。

## 儲值：已經完成的部分

這部分不需要改，只需要知道它在哪裡：

- `products`：伺服器端的用量包目錄（NT$10／100 units 等）。前端只能傳商品 id，金額與 units 一律由這張表決定。
- `prepaid_orders`：建單時把金額與 units 從目錄快照下來；付款 callback 只信這裡的數字，不信閘道回傳或前端。
- `credit_ledger`：每一次加值 `credit`、每一次扣量 `debit`、退款 `refund`、人工調整 `adjustment` 各一列，`idempotency_key` UNIQUE。
- `wallets.available_units`：目前可扣餘額，只會跟著帳本同一個交易一起動。

「使用者儲值了多少、現在還剩多少、每一塊錢去了哪裡」這三個問題，靠 `credit_ledger` 就能重算出來；`wallets` 只是為了不用每次都掃帳本。

## 權益：這次新增的部分

### `subscription_plans`（方案目錄）

`id`、`name`、`amount`（NT$）、`period_days`、`monthly_units`、`active`。與 `products` 分開是刻意的：`products` 賣的是一次性 units，方案賣的是一段有效期間，兩者的到期規則、退款語意與續訂行為完全不同。

種子資料是 `plan_premium_monthly`（NT$50／30 天／每月 1,000 units，沿用 `/訂閱` 卡片既有的對外說法），但 `active = 0`：藍新特店審核未過、正式價格也還沒依實際 token 成本校準，結構先就位但不販售。

### `entitlement_events`（授予帳本）

一列 = 一次「授予」或「撤銷」。

- `kind = 'grant'`：`plan_id`、`source`、`starts_at`、`ends_at`。
- `kind = 'revoke'`：`revokes_event_id` 指向要撤掉的那筆 grant。
- CHECK 條件讓「半套的授予」在資料庫層就寫不出來（grant 一定有方案與起訖時間，revoke 一定指向某筆 grant）。

**「現在是不是付費會員」的唯一定義**寫在 `src/db/entitlements.ts` 的 `ACTIVE_GRANT_PREDICATE`：`starts_at <= now < ends_at` 且沒有被任何 revoke 指向。`activeEntitlementColumnsSql()` 用它組出兩個欄位——到期日與**現行方案**的月額度——直接塞進原本那句租戶查詢，不多一次 D1 往返（它在每一則訊息的關鍵路徑上）。只帶到期日是不夠的：換方案之後額度上限得跟著現行方案走，不能停在歷史最高的那個。

### 續約：從到期日延長，不是從今天重算

提前續約如果從今天起算，使用者就會白白損失原方案剩下的天數。到期日是在 SQL 裡用 `MAX(now, 現有最晚 ends_at) + period_days` 算的，不是先查再算：兩筆同時進來的續約才不會讀到同一個基準點各自延一期。

### 撤銷：只寫帳本，不動錢包

退款或爭議款只新增一列 `revoke`。刻意**不**從錢包扣回 units：餘額可能早就花掉了，硬扣會讓錢包變成負數或吃掉使用者自己加值的錢。退款金額與已使用服務的差額屬於人工對帳，帳本留得住紀錄就夠。`tier` 與額度上限則由下一則訊息的 `checkQuota` 自動降級，不需要在撤銷流程裡再記得做一次。

## 權益與額度的接點（這裡最容易寫錯錢）

`checkQuota` 的預檢看 `tenants.monthly_limit`，真正扣款看 `wallets.available_units`。**只調高額度上限卻沒有把 units 補進錢包，就會重演 Issue #83**：預檢放行、扣款扣不到，使用者整段時間免費翻譯而帳本一筆 `debit` 都沒有。

因此接點的規則是：

1. **開通一律走 `grantSubscription()`**，它把「權益列 + tier + 額度上限 + 帳本 adjustment + 錢包補額」放在同一個 D1 batch（交易）裡，一起成功或一起失敗。
2. **`checkQuota` 只會自動降級，永遠不會自動升級**。兩種降級都在讀取路徑上自我修正（沒有任何排程會去做這件事）：
   - 權益過期 → `tier` 與 `monthly_limit` 收回免費版。
   - 權益還有效，但 `monthly_limit` 高於**現行方案**（到期日最晚的那筆有效授予）→ 往下對齊到方案的月額度。少了這一條，換成比較便宜的方案、或撤銷較貴的那筆授予之後，額度上限會永遠停在歷史最高的方案。
   反過來從權益推導出更高的額度上限則是被禁止的，因為那條路徑沒辦法同時補錢包。
   降級條件只認 `tier = 'premium'`（權益帳本自己寫的值）。**舊版付款流程（commit `564e415`）曾經直接寫 `tier = 'pro'` + `monthly_limit = 1000`**，那些租戶在權益帳本裡沒有任何列；條件若寫成 `tier <> 'free'`，他們會在下一則訊息被無聲降成免費版，等於把付過錢的權限收回去。
3. **期中升級只補差額**，`free_units` 用 `MAX(free_units, used_count) + 差額` 而不是直接賦值——算式與理由同 `src/db/promo-2026-q3-bonus.sql` 第 3 句：直接賦值會把「已經花掉的加值 units」重新歸類成免費 units，那段差額會在下個月變成永久餘額。
4. **降級不回收已發出的 units**，只影響下一次跨月重置要發多少。與推廣期結束的降額程序是同一個原則：不收回已經給出去的東西，等月界線自然生效。

### 部署順序：資料表還沒建立時要能照舊運作

`schema.sql` 是人工執行的（部署流程不會自動套用），所以 Worker 有可能在 `entitlement_events` 存在之前就先上線。那時權益查詢會因為 `no such table` 失敗，而 `checkQuota` 的外層 `catch` 是「一律放行」的降級路徑——等於在資料表補上之前所有人都免費翻譯而且扣不到款，與 Issue #83 同一種損失。

因此租戶查詢包了一層：權益版失敗就退回不含權益欄位的原始查詢（行為與這次改版前完全相同，權益一律視為不存在），只有兩句都失敗才會落到原本的降級路徑。`test/auth/quotaEntitlement.test.ts` 用「只套用舊 schema 的 D1」釘住這條路徑。

> ⚠️ 不要直接 `INSERT INTO entitlement_events` 來開通。那樣只會寫下權益列，錢包不會補、`tier` 不會改，使用者看得到「有方案」卻拿不到額度。人工開通（早鳥、內測家庭、客訴補償）請走 `grantSubscription()`，它的 `source` 就是為了這些情境而存在。

## 階段路線

| 階段 | 內容 | 狀態 |
| --- | --- | --- |
| Phase 0 | 方案目錄、授予帳本、`grantSubscription`／`revokeEntitlement`、`checkQuota` 讀取與到期降級、`/用量` 卡片顯示有效期限 | ✅ 本次完成 |
| Phase 1 | 訂閱訂單（`subscription_orders`）與藍新付款流程：結帳頁選方案、callback 驗章後在同一個交易裡結單並授予（`idempotency_key` 用 `entitlement:order:<orderId>`）、`/訂閱` 卡片改成真的可以買 | ⏸ 等藍新特店過審與 `PAYMENTS_ENABLED` 打開 |
| Phase 2 | 到期前推播提醒、自動續訂（藍新定期定額／信用卡約定扣款）、退款與爭議款的 revoke 操作流程、人工開通的 ops 入口 | ⏸ 未開始 |

Phase 1 之前不會有任何自動授予的路徑，這是刻意的：付費入口關著的時候，權益帳本只會被人工開通寫入，風險面最小。

## 不採用的替代方案

- **`tenants.premium` 布林欄位 / `tenants.expires_at` 單一欄位**：見上表。單一欄位不能表達「同一個租戶先後被不同來源授予過」，也沒有對帳能力。
- **把訂閱塞進 `products` 用 `kind` 區分**：每個查詢都要先判斷類型，而兩者的到期與退款語意其實沒有共用的部分。
- **用 `revoked_at` 欄位就地標記撤銷**：帳本一旦可以就地修改，對帳就失去意義，理由同 `credit_ledger` 不做 UPDATE。
- **靠排程掃描所有租戶做到期降級**：Workers cron 對「每個租戶各自的到期時間」是很笨的做法，而且漏跑一次就會有人多用一個月。在讀取路徑上自我修正是冪等的，也不需要維護額外的作業。
- **premium 等於無限額度**：成本是變動的（語音與照片各扣 5–10 units），無限方案會讓單一重度使用者吃掉整個月的預算。方案給的是比較大的月額度，仍然走同一套 units 計量。

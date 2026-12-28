<!--
檔案用途：Issue #91 的操作手冊——建立 staging 專屬的 D1 資料庫與 KV namespace，並說明如何填入未進版控的 wrangler.jsonc 與 GitHub secrets。
所在層：docs/ops，是給人（不是給 agent）照著跑的一次性建置步驟；使用者完成填入與步驟 5 驗證後，再由 agent 更新文件解除禁令。
主要關聯：wrangler.jsonc 的 env.staging、src/db/schema.sql、AGENTS.md 與 docs/payment/newebpay-prepaid.md 裡「staging 不得驗證資料變更」的禁令。
-->

# 讓 staging 有自己的 D1 與 KV（Issue #91）

## 為什麼需要這份手冊

建立 Cloudflare D1 與 KV namespace 需要帳號層級的 Cloudflare 權限，agent 沒有這個權限，也不應該取得（會需要一組能操作帳號資源的 API token）。這份手冊把 Issue #91 Scope 1-2 步要跑的指令寫清楚；因 `wrangler.jsonc` 不進版控，跑完後請使用者自行把兩個真實 ID 填入本機 `wrangler.jsonc` 與 GitHub Secrets（不要貼給 agent、Issue 或 PR），待完成步驟 5 驗證後，再由 agent 更新 `AGENTS.md`／`TECHNICAL.md`／付款 runbook 解除禁令。

`wrangler.jsonc.example` 的 `env.staging` 使用明顯打不通的 placeholder（`<YOUR_STAGING_D1_DATABASE_ID>`／`<YOUR_STAGING_KV_NAMESPACE_ID>`），不再是「跟正式環境共用同一個 ID」——這讓**之後任何一次** `wrangler deploy --env staging` 在你完成下面步驟並填入未進版控的 `wrangler.jsonc`（或 GitHub Secrets）之前直接失敗，不會有新的部署把資料悄悄寫進正式庫。

## ⚠️ 立即行動：這份改動不會回頭處理「已經在跑」的既有 staging Worker

把設定檔換成 placeholder，**不會**讓 Cloudflare 上已經部署好的 `bahasa-tw-bot-staging` Worker 自動改用新設定或停止運作。Cloudflare 部署失敗時會繼續跑「上一次成功部署」的版本——如果舊版還綁著正式 D1／KV，在重新部署之前：

- **現有的 staging bot（LINE 上那個測試帳號）目前打字、傳語音、傳照片，實際上可能仍在寫正式資料庫**。
- 這段期間請避免主動在 staging bot 上操作（尤其是任何會扣量、加值或動帳本的動作）；如果不打算馬上跑完下面的步驟，建議先到 Cloudflare Dashboard 暫停該 staging Worker，或者把 staging LINE 官方帳號的 webhook 網址暫時關閉／改指到別處，直到你準備好完成下面步驟並重新部署。
- 完成步驟 1-4、成功執行過一次 `wrangler deploy --env staging` 之後，這個殘留風險才會真正解除（因為那時候 Cloudflare 上跑的才是真正指向 staging 專屬 D1／KV 的版本）。

跑這份手冊前，先確認 `wrangler whoami` 顯示的帳號有權限建立資源：

```bash
npx wrangler whoami
```

## 步驟 1：建立 staging 專屬的 D1 資料庫

```bash
npx wrangler d1 create bahasa-tw-bot-staging --env staging
```

名稱要跟 `wrangler.jsonc.example`／本機 `wrangler.jsonc` 的 `env.staging.d1_databases[0].database_name`（`bahasa-tw-bot-staging`）一致；正式 D1 是頂層的 `bahasa-bot-db`，兩者不能混用。

指令會印出一段 `[[d1_databases]]`，裡面的 `database_id` 就是新的 staging D1 id——**跟 `wrangler.jsonc` 頂層（非 `env.staging`）的 `d1_databases[0].database_id` 不同**，也跟 `env.staging` 的 placeholder `<YOUR_STAGING_D1_DATABASE_ID>` 不同，先複製下來。

## 步驟 2：初始化 schema

`src/db/schema.sql` 可重複執行，直接對新的 staging D1 套用。以下指令都要帶 `--env staging`：wrangler 是用「目前選到的環境」的 `d1_databases` 去找資料庫名稱，不加的話會去頂層（正式環境）設定裡找，找不到 `bahasa-tw-bot-staging` 就會失敗，更糟的是打錯名稱時可能誤打到正式庫。

```bash
npx wrangler d1 execute bahasa-tw-bot-staging --env staging --remote --file=./src/db/schema.sql
```

跑完後確認四張核心表都存在，且 `products` 的三個用量包種子資料齊全：

```bash
npx wrangler d1 execute bahasa-tw-bot-staging --env staging --remote \
  --command="SELECT name FROM sqlite_master WHERE type='table';"
npx wrangler d1 execute bahasa-tw-bot-staging --env staging --remote \
  --command="SELECT id, amount, units FROM products;"
```

## 步驟 3：建立 staging 專屬的 KV namespace

```bash
npx wrangler kv namespace create BOT_KV --env staging
```

指令會印出 `id`——**跟 `wrangler.jsonc` 頂層（非 `env.staging`）的 `kv_namespaces[0].id` 不同**，也跟 `env.staging` 的 placeholder `<YOUR_STAGING_KV_NAMESPACE_ID>` 不同，一樣複製下來。

## 步驟 4：填入兩個 ID，並請 agent 完成後續

兩個 ID 只放在**不進版控**的地方，`wrangler.jsonc.example` 維持 placeholder 不變：

1. 本機部署：把未進版控的本機 `wrangler.jsonc` 中 `env.staging.d1_databases[0].database_id`（範本 placeholder `<YOUR_STAGING_D1_DATABASE_ID>`）與 `env.staging.kv_namespaces[0].id`（範本 placeholder `<YOUR_STAGING_KV_NAMESPACE_ID>`）換成步驟 1 的 `database_id` 與步驟 3 的 KV `id`。這一步由你自己做，不要把 ID 貼進 Issue、PR 或任何 Git-tracked 檔案。
   CI 部署：把同樣兩個值設成 GitHub secrets `STAGING_D1_DATABASE_ID`／`STAGING_KV_NAMESPACE_ID`（見文末「GitHub Actions 自動部署的前置條件」），`deploy-staging.yml` 會在 CI 裡把範本 placeholder 換掉。
2. 請 agent 解除 `AGENTS.md`、`TECHNICAL.md`、`docs/payment/newebpay-prepaid.md` 裡「staging 不得驗證資料變更」的禁令文字，改寫成「staging 現在有自己的 D1／KV，可以驗證資料變更」——但要等下面「步驟 5」的隔離驗證通過才能真的改寫，光是換掉 ID 還不算數。
3. 部署 staging（`wrangler deploy --env staging`，或讓 Cloudflare Workers Builds 的 Git 整合在下一次 push 時自動建置）。

`wrangler.jsonc` 已列入 `.gitignore`，公開 repo 只追蹤含 placeholder 的 `wrangler.jsonc.example`，所以真實 ID 只存在本機 `wrangler.jsonc` 與 GitHub secrets；`NEWEBPAY_*`、`GEMINI_API_KEY` 等 secrets 仍然只能用 `wrangler secret put --env staging` 設定，不寫進任何檔案。

## 步驟 5：驗證資料層真的隔離了（D1 與 KV 都要驗）

部署完成後，實際在 staging bot 上跑一輪文字／語音／照片翻譯，然後對照正式 D1 的計數沒有變動：

```bash
# 隔離前先抓一次正式 D1 的快照
npx wrangler d1 execute bahasa-bot-db --remote \
  --command="SELECT (SELECT COUNT(*) FROM tenants) AS tenants, (SELECT COUNT(*) FROM wallets) AS wallets, (SELECT COUNT(*) FROM credit_ledger) AS credit_ledger, (SELECT COUNT(*) FROM usage_events) AS usage_events;"

# 對 staging bot 傳幾則訊息之後，再跑一次同一句查詢，數字應該完全沒變
```

用假 tenant id 在 staging D1 上跑一次 migration 或額度調整 SQL，確認影響範圍只在 staging（不會出現在正式庫的同一句查詢裡）。

**D1 沒問題不代表 KV 也隔離了**——如果 `wrangler.jsonc` 的 `env.staging.kv_namespaces[0].id` 沒換成功、還指到正式 KV，上面的 D1 檢查全部會通過，但 staging 寫入的額度快取／每日用量計數其實一直在覆蓋正式環境的 KV。所以必須額外驗證 KV：

```bash
# 對 staging bot 傳一則訊息之後，用一個好認的 key 樣式去查 staging KV
npx wrangler kv key list --binding BOT_KV --env staging | grep "<tenant 或 date 的關鍵字>"

# 同一個 key 樣式，改查正式環境（不加 --env）——不應該出現剛剛在 staging 寫入的那筆
npx wrangler kv key list --binding BOT_KV | grep "<tenant 或 date 的關鍵字>"
```

只有當 D1 與 KV 兩層都各自查得到 staging 寫入、且都沒有互相污染，才算真正隔離；任何一層還沒驗證過，就不能宣稱 staging 可以拿來驗證資料變更。

## 目前狀態

`wrangler.jsonc.example` 的 `env.staging` 已經把 D1／KV 換成明顯打不通的 placeholder（不再與正式環境共用同一組 ID），但這只解決「**之後新的部署**悄悄誤寫正式資料」的風險，**不等於 staging 已經隔離完成、也不等於現在跑的 staging bot 就安全**——見上面「立即行動」，Cloudflare 上已經部署的那個 Worker 仍然綁著正式 D1／KV，直到你完成上面步驟 1-4、把兩個真實 ID 換上去並成功重新部署為止。

在完成上面的步驟、把真實 ID 填進本機 `wrangler.jsonc`（與 GitHub secrets），並且完成「步驟 5：驗證資料層真的隔離了」之前，`AGENTS.md`、`TECHNICAL.md` 與 `docs/payment/newebpay-prepaid.md` 裡「staging 不得驗證資料變更」的禁令**繼續有效**——光是把 ID 換成真實值，還不能證明兩層資源真的各自獨立、沒有互相污染，必須實際跑過步驟 5 的 D1／KV 雙重驗證後，才能把那些禁令改寫成「staging 現在可以驗證資料變更」。

## GitHub Actions 自動部署的前置條件（目前尚未設定）

`.github/workflows/deploy-staging.yml` 會在 `staging` 分支 CI 通過後，用 `wrangler deploy --env staging` 部署到 **`bahasa-tw-bot-staging`**（名稱取自 `wrangler.jsonc.example` 的 `env.staging.name`，必須跟 Cloudflare 上實際的 staging Worker 同名；名稱不一致時 wrangler 會把它當成新 Worker 建立（沒有 secrets、沒有 LINE webhook，或卡在必填 secrets 而失敗），真正在跑的 staging Worker 都不會更新）。

這個 workflow 需要以下 GitHub secrets（repository secrets，或 `staging` environment secrets 皆可），**目前四個都還沒有設定**，必須由使用者本人到 GitHub repo 的 Settings → Secrets and variables → Actions 新增；agent 不代填，也不把任何值寫進檔案或 PR：

| Secret 名稱                 | 用途                                                         |
| --------------------------- | ------------------------------------------------------------ |
| `CLOUDFLARE_API_TOKEN`      | 讓 CI 有權限部署 Worker（建議只給 Workers Scripts 編輯權限） |
| `STAGING_KV_NAMESPACE_ID`   | 步驟 3 建立的 staging 專屬 KV namespace id                   |
| `STAGING_D1_DATABASE_ID`    | 步驟 1 建立的 staging 專屬 D1 database id                    |
| `STAGING_PUBLIC_APP_ORIGIN` | staging Worker 的對外網址（付款連結用，不能填正式站網址）    |

缺任何一個時 workflow 會直接失敗（fail-loud），不會悄悄跳過。另外遠端目前沒有 `staging` 分支，所以這個 workflow 現在不會被觸發；就算之後補齊 secrets，上面「目前狀態」段落的資料寫入禁令仍然要等步驟 5 驗證通過才能解除。

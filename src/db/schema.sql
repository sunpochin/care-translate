-- 檔案用途：D1 資料表定義與可重複執行的種子資料（租戶額度、用量帳本、預付用量包與訂單、訂閱權益帳本）。
-- 所在層：src/db，以 wrangler d1 execute --file 套用；全部使用 IF NOT EXISTS / INSERT OR IGNORE，可在全新與既有資料庫重跑。
-- 主要關聯：src/db/ledger.ts、src/db/orders.ts、src/db/products.ts、src/db/entitlements.ts 與 src/auth/quota.ts 直接讀寫這些表；不存任何對話明文或卡號。

-- 租戶 (群組或個人帳號) 方案與額度表
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'free',
  -- 推廣期限時加碼（Issue #89）：這個 DEFAULT 只影響新建的租戶列，既有租戶要另外跑 promo-2026-q3-bonus.sql 補額。
  -- 推廣結束調回 100 時，要連 src/auth/quota.ts 的 FREE_MONTHLY_LIMIT_UNITS 一起改。
  monthly_limit INTEGER NOT NULL DEFAULT 300,
  used_count INTEGER NOT NULL DEFAULT 0,
  period_start TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 翻譯使用統計紀錄表 (不存任何對話明文，嚴格守護使用者隱私)
CREATE TABLE IF NOT EXISTS usage_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  message_type TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 訂閱金流訂單紀錄表 (紀錄藍新金流交易單號與開通狀態)
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 預付用量包定義；units 是成本加權單位，不綁定任何對話內容。
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  amount INTEGER NOT NULL,
  units INTEGER NOT NULL CHECK (units >= 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- wallet 是目前可扣餘額的快照；歷史真相仍以 credit_ledger 為準。
CREATE TABLE IF NOT EXISTS wallets (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
  available_units INTEGER NOT NULL DEFAULT 0 CHECK (available_units >= 0),
  free_units INTEGER NOT NULL DEFAULT 0 CHECK (free_units >= 0),
  period_start TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- append-only 額度異動帳本；退款與人工調整只新增反向事件，不修改舊紀錄。
CREATE TABLE IF NOT EXISTS credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL CHECK (kind IN ('credit', 'debit', 'refund', 'adjustment')),
  units INTEGER NOT NULL CHECK (units >= 0),
  product_id TEXT REFERENCES products(id),
  usage_event_id INTEGER,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 只存 provider/type/status 與單位數，不存訊息、健康內容、token 或金鑰。
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  units INTEGER NOT NULL CHECK (units >= 0),
  message_type TEXT NOT NULL CHECK (message_type IN ('text', 'audio', 'photo')),
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'rejected')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_tenant_created
  ON credit_ledger (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_tenant_created
  ON usage_events (tenant_id, created_at);

-- 預付用量包目錄種子（Issue #35）。金額與 units 只在伺服器端查這張表，前端只能傳 id。
-- 用 INSERT OR IGNORE 讓 schema 可重複執行；要調價或停售（例如 NT$10 手續費不划算）改 UPDATE，
-- 不要 DELETE：credit_ledger.product_id 與 prepaid_orders.product_id 都以外鍵指向這裡，D1 預設會強制檢查外鍵。
INSERT OR IGNORE INTO products (id, name, amount, units) VALUES
  ('pack_100', '小包 Paket Kecil', 10, 100),
  ('pack_500', '標準包 Paket Standar', 30, 500),
  ('pack_1000', '大包 Paket Besar', 50, 1000);

-- 預付用量包訂單。金額與 units 在建單時從 products 快照，付款 callback 只信這裡的數字，不信閘道回傳或前端。
-- 另建新表而不是 ALTER 舊 orders：SQLite 沒有 ADD COLUMN IF NOT EXISTS，沿用單一可重複執行的 schema.sql
-- 才能在全新與既有資料庫都套用；舊 orders 只保留歷史，不再寫入。
CREATE TABLE IF NOT EXISTS prepaid_orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  units INTEGER NOT NULL CHECK (units > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'failed', 'mismatch')),
  -- 藍新 TradeNo。UNIQUE 讓同一筆閘道交易不可能掛在兩張訂單上入帳兩次。
  gateway_trade_no TEXT UNIQUE,
  gateway_payment_type TEXT,
  gateway_status TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_prepaid_orders_tenant_created
  ON prepaid_orders (tenant_id, created_at);

-- 訂閱方案目錄（權益模型，見 docs/product/entitlement-model.md）。
-- 與 products 分開是刻意的：products 賣的是「一次性 units」，這裡賣的是「一段有效期間」，
-- 兩者的到期規則、退款語意與續訂行為完全不同，硬塞進同一張表會讓每個查詢都要先判斷 kind。
-- active 預設 0：藍新特店審核未過、正式價格也還沒拍板，結構先就位但不販售，避免結帳頁列出賣不出去的方案。
CREATE TABLE IF NOT EXISTS subscription_plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  period_days INTEGER NOT NULL CHECK (period_days > 0),
  monthly_units INTEGER NOT NULL CHECK (monthly_units > 0),
  active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- append-only 權益帳本：一列 = 一次「授予」或「撤銷」的事實，永不 UPDATE、永不 DELETE。
-- 這是「這個租戶是不是付費會員」的唯一真相；tenants.tier 與 tenants.monthly_limit 只是它的快取。
-- 刻意不用布林欄位 premium：布林值答不出「什麼時候到期」「誰給的」「退款後怎麼撤」「上次續約在何時」，
-- 而這四個問題在第一次退款或客訴時一定會被問到。
--
-- 撤銷用新增一列 kind='revoke' 指向原本那筆 grant，而不是改舊列，理由同 credit_ledger：
-- 帳本一旦可以就地修改，對帳就失去意義。
-- CHECK 讓「半套的授予」在資料庫層就寫不出來：grant 一定有方案與起訖時間，revoke 一定指向某筆 grant。
CREATE TABLE IF NOT EXISTS entitlement_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'revoke')),
  plan_id TEXT REFERENCES subscription_plans(id),
  source TEXT NOT NULL
    CHECK (source IN ('purchase', 'manual', 'promo', 'compensation', 'refund', 'chargeback')),
  starts_at TEXT,
  ends_at TEXT,
  revokes_event_id INTEGER REFERENCES entitlement_events(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (
    (kind = 'grant'
       AND plan_id IS NOT NULL AND starts_at IS NOT NULL AND ends_at IS NOT NULL
       AND ends_at > starts_at AND revokes_event_id IS NULL)
    OR
    (kind = 'revoke' AND revokes_event_id IS NOT NULL)
  )
);

-- 查「現在還有效的授予」是每次額度預檢都會走的路徑，索引吃 tenant_id + ends_at。
CREATE INDEX IF NOT EXISTS idx_entitlement_events_tenant_ends
  ON entitlement_events (tenant_id, ends_at);

-- 方案目錄種子。monthly_units 1000 沿用 /訂閱 卡片既有的對外說法，amount 50 同理；
-- 兩個數字都要在藍新過審、實際 token 成本校準後才算定案，改價用 UPDATE 不要 DELETE：
-- entitlement_events.plan_id 以外鍵指向這裡，刪掉方案等於讓歷史授予紀錄失效。
INSERT OR IGNORE INTO subscription_plans (id, name, amount, period_days, monthly_units, active)
VALUES ('plan_premium_monthly', '專業版 Paket Pro', 50, 30, 1000, 0);

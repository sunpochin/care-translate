-- 檔案用途：推廣期免費額度加碼（每月 100 → 300 units，Issue #89）的一次性補額腳本，可重複執行。
-- 所在層：src/db，與 schema.sql 並列但性質不同：schema.sql 是每次部署都可套用的結構定義，
--         本檔是只在「調整推廣期額度」那一次由使用者手動執行的資料變更，不屬於自動部署流程。
-- 主要關聯：對應 src/auth/quota.ts 的 FREE_MONTHLY_LIMIT_UNITS 與 schema.sql 的 tenants.monthly_limit DEFAULT；
--         寫入 wallets 與 credit_ledger，不碰 usage_events，也不修改任何既有帳本紀錄。
--
-- 為什麼需要這一段：改 monthly_limit 對既有租戶不會當月生效。實際扣款走 wallets.available_units，
-- 而 wallets 只在跨月重置（src/auth/quota.ts 的 checkQuota）時才依 monthly_limit 補額。
-- 不跑這段的話，既有租戶要等到下個月一號才拿得到推廣期額度。
--
-- 執行方式（由使用者執行，Agent 不得對正式 D1 套用）：
--   本機／staging：wrangler d1 execute <DB_NAME> --local  --file=src/db/promo-2026-q3-bonus.sql
--   正式環境：     wrangler d1 execute <DB_NAME> --remote --file=src/db/promo-2026-q3-bonus.sql
-- 執行前請先備份（wrangler d1 export），這是不可逆的資料變更。
--
-- 執行後的收尾（會影響使用者體感，不要略過）：
--   checkQuota 的 KV 快取鍵 quota:{tenantId} TTL 最長 24 小時，且快取會提早擋下「免費額度用完又沒有餘額」的請求。
--   額度已經用完的租戶——也就是這次補額最想救的那群人——可能在補額後仍被舊快取擋住，最長 24 小時。
--   想立刻生效就清掉那些鍵：wrangler kv key list --binding=BOT_KV --prefix="quota:" 之後逐一 wrangler kv key delete。
--   不清也會在 TTL 到期後自行恢復，不會有帳務誤差；差別只在使用者要等多久。

-- 1) 既有免費租戶的月額度調到推廣期數字。
--    只動 tier='free'：專業版的 1000 不該被這句拉低或拉高。
--    monthly_limit < 300 讓這句可重複執行，也讓已經手動調高的租戶不被改小。
UPDATE tenants
SET monthly_limit = 300,
    updated_at = CURRENT_TIMESTAMP
WHERE tier = 'free'
  AND monthly_limit < 300;

-- 2) 先寫帳本再補額，順序是刻意的。
--    idempotency_key 用固定字串，credit_ledger 的 UNIQUE 約束本身就是防重複加額的第一道保險，
--    同時讓這筆加碼在對帳時看得到來源（kind='adjustment'，append-only，不 UPDATE 任何舊紀錄）。
--    萬一這句成功、下面那句失敗，重跑時本句會被 INSERT OR IGNORE 吃掉、下面那句仍會補上，不會漏也不會重複。
--
--    條件與第 3 句完全一致，兩邊必須一起改：
--    - free_units < 300：free_units 是「這個週期免費額度的消耗基準線」，補完一定 >= 300（算式見第 3 句），
--      所以它本身就是冪等標記——跑第二次時這裡一列都不會 match。
--    - period_start = 當月：只補當月已經重置過的錢包。period_start 還停在上個月的錢包不補，
--      否則加上去的 200 會在跨月重置時變成「上月剩餘免費額度」被帶進新月份，違反免費額度不累積的規則；
--      那些租戶下次跨月時本來就會依新的 monthly_limit 拿到 300。
--    - strftime 的 'now' 是 UTC，與 src/auth/quota.ts 的 getCurrentPeriodStart（同樣用 UTC）一致。
INSERT OR IGNORE INTO credit_ledger (tenant_id, kind, units, idempotency_key)
SELECT w.tenant_id,
       'adjustment',
       300 - w.free_units,
       'promo-2026-q3-bonus:' || w.tenant_id
FROM wallets w
JOIN tenants t ON t.id = w.tenant_id
WHERE t.tier = 'free'
  AND w.free_units < 300
  AND w.period_start = strftime('%Y-%m-01', 'now');

-- 3) 只加差額，不重算餘額。
--    available_units = available_units + (300 - free_units) 是加法而不是賦值，
--    已加值的 units 與已經用掉的部分都原封不動。
--
--    free_units 的算式是這段 SQL 最容易寫錯的地方，寫成 `free_units = 300` 會算錯錢：
--    加碼發生在「期中」，此時 used_count 是對著舊的 100 免費額度累積出來的。跨月重置那段用
--    「上月剩餘免費 = MAX(free_units - used_count, 0)」把免費的部分扣掉、其餘視為已加值保留，
--    所以把 free_units 直接設成 300，等於把「已經花掉的加值 units」回頭重新歸類成「免費 units」，
--    那一段差額會在下個月變成永久的已加值餘額。
--    例：used_count=150、free_units=100、錢包 450（免費 100 用完再花掉 50 個加值）。
--        設成 300 → 重置後 MAX(650 - MAX(300-150,0), 0) + 300 = 800，比正確的 450 + 300 = 750 多 50。
--
--    正確作法是讓「重置時算出來的剩餘免費」等於「原本剩的免費 + 這次加碼」：
--      新 free_units = MAX(舊 free_units, used_count) + 加碼
--    used_count <= 舊額度時它就等於 300（與直覺一致）；used_count 已超過舊額度時會大於 300，
--    那個超出的部分正是「已經用掉、不該被重新算成免費」的量。結果一定 >= 300，
--    所以第 2、3 句共用的 free_units < 300 冪等標記仍然成立。
UPDATE wallets
SET available_units = available_units + (300 - free_units),
    free_units =
      MAX(
        free_units,
        (SELECT used_count FROM tenants WHERE id = wallets.tenant_id)
      ) + (300 - free_units),
    updated_at = CURRENT_TIMESTAMP
WHERE free_units < 300
  AND period_start = strftime('%Y-%m-01', 'now')
  AND tenant_id IN (SELECT id FROM tenants WHERE tier = 'free');

-- 還沒有 wallets 列的舊租戶不在這裡處理：src/db/ledger.ts 的 ensureWallet 會在他們下一次扣量時
-- 用 MAX(monthly_limit - used_count, 0) 初始化，而第 1 句已經把 monthly_limit 改成 300 了。

-- 驗證用查詢（不會改資料，可在執行前後各跑一次比對）：
--   SELECT COUNT(*) AS bumped FROM credit_ledger WHERE idempotency_key LIKE 'promo-2026-q3-bonus:%';
--   SELECT COUNT(*) AS pending FROM wallets w JOIN tenants t ON t.id = w.tenant_id
--     WHERE t.tier = 'free' AND w.free_units < 300 AND w.period_start = strftime('%Y-%m-01', 'now');
--   第二個查詢在補額完成後應為 0；連跑兩次腳本，第一個查詢的數字不會再增加。

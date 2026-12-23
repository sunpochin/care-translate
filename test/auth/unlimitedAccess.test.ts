// 檔案用途：釘住「白名單租戶永遠不受額度限制」這個保證——包含推廣期把免費額度改成 300 之後仍然成立。
// 所在層：test/auth，專門保護 src/auth/quota.ts 的 hasUnlimitedAccess 在 checkQuota 與 meterUsage 兩側的短路順序。
// 主要關聯：src/auth/quota.ts 的 isUnlimitedTenant／isOwnerGroup、src/billing/metering.ts 的 meterUsage。
//
// 為什麼要有這一檔：無限額度**不存在資料庫裡**。tenants.tier 只是顯示用的字串，
// checkQuota 在碰 D1 之前就已經用環境變數判斷完畢。所以「某某人一定要無上限」這件事
// 完全取決於 Worker secret 有沒有設對，程式這一側能做的就是保證：只要設了，任何額度邏輯
// （月上限、推廣期加碼、之後的日上限）都不准擋下他們。

import { describe, expect, it, vi } from "vitest"
import { checkQuota, getCurrentPeriodStart, hasUnlimitedAccess } from "../../src/auth/quota"
import { meterUsage } from "../../src/billing/metering"
import type { Env } from "../../src/config/env"

// 一律使用假 identifier（AGENTS.md 資料治理要求）：格式模仿 LINE 的 U/C + 32 碼 hex，但不是任何真實帳號。
const FAKE_OWNER_USER = "U00000000000000000000000000000001"
const FAKE_CAREGIVER_USER = "U00000000000000000000000000000002"
const FAKE_FAMILY_GROUP = "C00000000000000000000000000000001"
const FAKE_STRANGER = "U00000000000000000000000000000009"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "key"
}

// 一個「照理說應該把人擋下來」的 D1：額度用完、錢包歸零。
// 白名單租戶連碰都不該碰到它，所以 prepare 被呼叫本身就是失敗。
const exhaustedDb = () => {
  const prepare = vi.fn(() => ({
    bind: vi.fn(() => ({
      first: vi.fn().mockResolvedValue({
        tier: "free",
        monthly_limit: 300,
        used_count: 300,
        // 必須用當月起始日，不能寫死過去的月份；否則跨月後 checkQuota 會觸發免費額度重置，讓對照組測試誤判為放行。
        period_start: getCurrentPeriodStart(),
        available_units: 0,
        free_units: 300
      }),
      run: vi.fn().mockResolvedValue({ success: true })
    }))
  }))
  return { db: { prepare } as unknown as D1Database, prepare }
}

describe("白名單租戶不受任何額度限制（推廣期加碼後仍成立）", () => {
  // UNLIMITED_TENANT_IDS 是「只給無限額度、不限制誰能用 bot」的那一個。
  // ALLOWED_USER_IDS／ALLOWED_GROUP_IDS 在 src/webhook/eventAccess.ts 同時是「准入白名單」，
  // 推廣期設了它們會把其他所有新使用者擋在門外，正好與推廣目的相反。
  it("UNLIMITED_TENANT_IDS 裡的一對一使用者：即使 D1 說額度用完也照樣放行，且完全不查 D1", async () => {
    const { db, prepare } = exhaustedDb()
    const env: Env = { ...BASE_ENV, DB: db, UNLIMITED_TENANT_IDS: FAKE_CAREGIVER_USER }

    // 一對一聊天的 tenantId 就是使用者自己的 userId（src/webhook/*Handler.ts 的 groupId ?? userId）。
    const result = await checkQuota(FAKE_CAREGIVER_USER, env, 10)

    expect(result.allowed).toBe(true)
    expect(result.limit).toBe(999999)
    expect(result.reason).toBeUndefined()
    // 短路必須發生在存取 D1 之前，否則 D1 故障時白名單也會跟著出事。
    expect(prepare).not.toHaveBeenCalled()
  })

  it("UNLIMITED_TENANT_IDS 裡的群組：群組對話同樣無上限", async () => {
    const { db, prepare } = exhaustedDb()
    const env: Env = { ...BASE_ENV, DB: db, UNLIMITED_TENANT_IDS: FAKE_FAMILY_GROUP }

    const result = await checkQuota(FAKE_FAMILY_GROUP, env, 10)

    expect(result.allowed).toBe(true)
    expect(prepare).not.toHaveBeenCalled()
  })

  it("多個 id 以逗號分隔，前後空白不影響比對", async () => {
    const env: Env = {
      ...BASE_ENV,
      UNLIMITED_TENANT_IDS: ` ${FAKE_OWNER_USER} , ${FAKE_CAREGIVER_USER} , ${FAKE_FAMILY_GROUP} `
    }

    for (const tenantId of [FAKE_OWNER_USER, FAKE_CAREGIVER_USER, FAKE_FAMILY_GROUP]) {
      expect(await hasUnlimitedAccess(tenantId, env)).toBe(true)
    }
    expect(await hasUnlimitedAccess(FAKE_STRANGER, env)).toBe(false)
  })

  it("ALERT_LINE_USER_ID（管理者本人）本身就享有無限額度，不必另外列進名單", async () => {
    const env: Env = { ...BASE_ENV, ALERT_LINE_USER_ID: FAKE_OWNER_USER }

    expect(await hasUnlimitedAccess(FAKE_OWNER_USER, env)).toBe(true)
  })

  // meterUsage 是真的扣錢那一側；checkQuota 放行但這裡照扣的話，額度還是會被吃掉。
  // 兩側必須用同一個 hasUnlimitedAccess 判斷，這一則就是在釘兩邊不會走歪。
  it("扣量側同樣短路：白名單租戶不寫帳本、不扣餘額", async () => {
    const { db, prepare } = exhaustedDb()
    const env: Env = { ...BASE_ENV, DB: db, UNLIMITED_TENANT_IDS: FAKE_CAREGIVER_USER }

    const result = await meterUsage(
      {
        tenantId: FAKE_CAREGIVER_USER,
        messageType: "audio",
        provider: "gemini",
        eventId: "evt-unlimited-1",
        durationMs: 60_000
      },
      env
    )

    expect(result.outcome).toBe("unlimited")
    expect(result.charged).toBe(false)
    expect(prepare).not.toHaveBeenCalled()
  })

  // 這一則刻意釘住「陷阱」而不是「保證」：記住的雇主群組住在 KV，有 7 天 TTL。
  // 設了 ALERT_LINE_USER_ID 時，KV 沒紀錄會再問 LINE 管理者在不在群組（見 test/auth/ownerGroupMembership.test.ts）；
  // 這裡沒設管理者 ID，所以 KV 沒有那筆記錄時群組就會掉回一般額度。真的要永久無上限，必須寫進環境變數。
  it("只靠 KV 記住的雇主群組並不可靠：KV 沒有紀錄時就不是無限額度", async () => {
    const emptyKv = {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined)
    } as unknown as KVNamespace

    // 沒有列進任何環境變數，只依賴 KV 記憶。
    const env: Env = { ...BASE_ENV, BOT_KV: emptyKv }

    expect(await hasUnlimitedAccess(FAKE_FAMILY_GROUP, env)).toBe(false)

    // 同一個群組只要列進 UNLIMITED_TENANT_IDS 就不再受 KV 生死影響。
    expect(
      await hasUnlimitedAccess(FAKE_FAMILY_GROUP, {
        ...env,
        UNLIMITED_TENANT_IDS: FAKE_FAMILY_GROUP
      })
    ).toBe(true)
  })

  it("KV 讀取拋錯時不影響環境變數白名單（無限額度不依賴 KV 可用性）", async () => {
    const brokenKv = {
      get: vi.fn().mockRejectedValue(new Error("kv down")),
      put: vi.fn().mockRejectedValue(new Error("kv down"))
    } as unknown as KVNamespace

    const env: Env = { ...BASE_ENV, BOT_KV: brokenKv, UNLIMITED_TENANT_IDS: FAKE_CAREGIVER_USER }

    expect(await hasUnlimitedAccess(FAKE_CAREGIVER_USER, env)).toBe(true)
    const result = await checkQuota(FAKE_CAREGIVER_USER, env, 10)
    expect(result.allowed).toBe(true)
  })

  it("沒有設定任何白名單時，一般租戶就是一般額度（確認這些測試不是恆真）", async () => {
    expect(await hasUnlimitedAccess(FAKE_CAREGIVER_USER, BASE_ENV)).toBe(false)

    const { db, prepare } = exhaustedDb()
    const result = await checkQuota(FAKE_CAREGIVER_USER, { ...BASE_ENV, DB: db }, 10)

    expect(result.allowed).toBe(false)
    expect(result.reason).toBe("quota_exhausted")
    expect(prepare).toHaveBeenCalled()
  })
})

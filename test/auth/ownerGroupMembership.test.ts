// 檔案用途：釘住「管理者本人在的群組就是無限額度」這條規則：不必講話，只要 LINE 說管理者是成員即可；
// 同時驗證正面／負面快取、LINE 查詢失敗時保守當作一般額度，以及一對一與未設定管理者時完全不打 API。
// 所在層：test/auth，保護 src/auth/quota.ts 的 isOwnerGroup 與 hasUnlimitedAccess；LINE 轉接層本身見 test/line/groupMemberClient.test.ts。
// 主要關聯：src/auth/quota.ts、src/line/groupMemberClient.ts；KV 用記憶體 Map 模擬，fetch 一律 mock。

import { afterEach, describe, expect, it, vi } from "vitest"
import { checkQuota, hasUnlimitedAccess, isOwnerGroup } from "../../src/auth/quota"
import type { Env } from "../../src/config/env"

// 假 identifier（AGENTS.md 資料治理要求）。
const OWNER = "U00000000000000000000000000000001"
const CAREGIVER = "U00000000000000000000000000000002"
const FAMILY_GROUP = "C00000000000000000000000000000001"
const OTHER_GROUP = "C00000000000000000000000000000002"
const ROOM = "R00000000000000000000000000000001"

afterEach(() => {
  vi.unstubAllGlobals()
})

const memoryKv = () => {
  const store = new Map<string, string>()
  const put = vi.fn(async (key: string, value: string) => {
    store.set(key, value)
  })
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put
  } as unknown as KVNamespace
  return { kv, store, put }
}

const envWith = (kv: KVNamespace, overrides: Partial<Env> = {}): Env => ({
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "key",
  ALERT_LINE_USER_ID: OWNER,
  BOT_KV: kv,
  ...overrides
})

const stubLineStatus = (status: number) => {
  const fetchSpy = vi.fn().mockResolvedValue({ status, ok: status === 200 })
  vi.stubGlobal("fetch", fetchSpy)
  return fetchSpy
}

describe("管理者本人在的群組 = 無限額度", () => {
  it("管理者在群組裡、但從沒講過話：LINE 說是成員就無限額度，並記住 7 天", async () => {
    const { kv, store, put } = memoryKv()
    const fetchSpy = stubLineStatus(200)

    expect(await hasUnlimitedAccess(FAMILY_GROUP, envWith(kv))).toBe(true)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]![0]).toContain(`/group/${FAMILY_GROUP}/member/${OWNER}`)
    expect(store.get(`owner-group:${FAMILY_GROUP}`)).toBe("1")
    expect(put).toHaveBeenCalledWith(`owner-group:${FAMILY_GROUP}`, "1", {
      expirationTtl: 7 * 24 * 60 * 60
    })
  })

  it("記住之後的訊息不再打 LINE API", async () => {
    const { kv } = memoryKv()
    const fetchSpy = stubLineStatus(200)
    const env = envWith(kv)

    await hasUnlimitedAccess(FAMILY_GROUP, env)
    await hasUnlimitedAccess(FAMILY_GROUP, env)
    await hasUnlimitedAccess(FAMILY_GROUP, env)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("多人聊天室（R 開頭）同樣適用，走 room 端點", async () => {
    const { kv } = memoryKv()
    const fetchSpy = stubLineStatus(200)

    expect(await isOwnerGroup(ROOM, envWith(kv))).toBe(true)
    expect(fetchSpy.mock.calls[0]![0]).toContain(`/room/${ROOM}/member/${OWNER}`)
  })

  it("管理者不在的群組（例如看護和其他台灣人的群組）：一般額度，並負面快取 1 天", async () => {
    const { kv, store, put } = memoryKv()
    const fetchSpy = stubLineStatus(404)
    const env = envWith(kv)

    expect(await hasUnlimitedAccess(OTHER_GROUP, env)).toBe(false)
    expect(put).toHaveBeenCalledWith(`not-owner-group:${OTHER_GROUP}`, "1", {
      expirationTtl: 24 * 60 * 60
    })
    expect(store.has(`owner-group:${OTHER_GROUP}`)).toBe(false)

    // 同一天內的後續訊息不再打 API。
    expect(await hasUnlimitedAccess(OTHER_GROUP, env)).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("負面快取期間管理者在群組講話：正面紀錄立刻生效，不必等負面快取過期", async () => {
    const { kv, store } = memoryKv()
    store.set(`not-owner-group:${OTHER_GROUP}`, "1")
    store.set(`owner-group:${OTHER_GROUP}`, "1")
    const fetchSpy = stubLineStatus(404)

    expect(await hasUnlimitedAccess(OTHER_GROUP, envWith(kv))).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  // 使用者拍板的保守方向：查不到就當一般額度，不因 LINE 故障放行無限額度；也不寫任何快取，下一則再問。
  for (const status of [429, 500, 503]) {
    it(`LINE 回 ${status} 時當作一般額度，而且不寫任何快取`, async () => {
      const { kv, put } = memoryKv()
      const fetchSpy = stubLineStatus(status)
      const env = envWith(kv)

      expect(await hasUnlimitedAccess(FAMILY_GROUP, env)).toBe(false)
      expect(put).not.toHaveBeenCalled()

      // 下一則訊息會再問一次，LINE 恢復後就能拿回無限額度。
      stubLineStatus(200)
      expect(await hasUnlimitedAccess(FAMILY_GROUP, env)).toBe(true)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })
  }

  it("看護自己跟 bot 的一對一聊天：不問 LINE，就是一般額度", async () => {
    const { kv } = memoryKv()
    const fetchSpy = stubLineStatus(200)

    expect(await hasUnlimitedAccess(CAREGIVER, envWith(kv))).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("管理者自己的一對一聊天仍是無限額度（靠 ALERT_LINE_USER_ID，不問 LINE）", async () => {
    const { kv } = memoryKv()
    const fetchSpy = stubLineStatus(404)

    expect(await hasUnlimitedAccess(OWNER, envWith(kv))).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("沒設定管理者 ID 或沒有 KV 時完全不打 API", async () => {
    const { kv } = memoryKv()
    const fetchSpy = stubLineStatus(200)

    expect(await isOwnerGroup(FAMILY_GROUP, envWith(kv, { ALERT_LINE_USER_ID: undefined }))).toBe(
      false
    )
    expect(await isOwnerGroup(FAMILY_GROUP, envWith(kv, { BOT_KV: undefined }))).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("checkQuota 對管理者在的群組直接放行，不碰 D1", async () => {
    const { kv } = memoryKv()
    stubLineStatus(200)
    const prepare = vi.fn()

    const result = await checkQuota(
      FAMILY_GROUP,
      envWith(kv, { DB: { prepare } as unknown as D1Database }),
      10
    )

    expect(result.allowed).toBe(true)
    expect(result.limit).toBeGreaterThanOrEqual(999999)
    expect(prepare).not.toHaveBeenCalled()
  })
})

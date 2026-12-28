// 檔案用途：驗證極短窗對話上下文開關、KV 讀寫、TTL／則數／字數邊界、損毀資料過濾與隱私降級行為。
// 所在層：test/translate，對應 src/translate/shortContext.ts 與 src/config/env.ts 的 isShortContextEnabled。
// 主要關聯：保護 src/webhook/textHandler.ts 所依賴的「預設關閉不碰 KV、失敗靜默降級、log 不洩漏原文」保證。

import { afterEach, describe, expect, it, vi } from "vitest"
import { isShortContextEnabled, type Env } from "../../src/config/env"
import {
  SHORT_CONTEXT_KEY_PREFIX,
  SHORT_CONTEXT_MAX_ENTRIES,
  SHORT_CONTEXT_MAX_ITEM_CHARS,
  SHORT_CONTEXT_TTL_SECONDS,
  appendShortContext,
  readShortContext,
  type ShortContextEntry
} from "../../src/translate/shortContext"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key"
}

const createMockKv = (
  initialEntries: Record<string, string> = {},
  overrides: {
    getImpl?: (key: string) => Promise<string | null>
    putImpl?: (key: string, value: string, options?: KVNamespacePutOptions) => Promise<void>
  } = {}
) => {
  const store = new Map<string, string>(Object.entries(initialEntries))
  const get = vi.fn(overrides.getImpl ?? (async (key: string) => store.get(key) ?? null))
  const put = vi.fn(
    overrides.putImpl ??
      (async (key: string, value: string, _options?: KVNamespacePutOptions) => {
        store.set(key, value)
      })
  )
  // KVNamespace 具備多重多載的 get/list/getWithMetadata 簽章，測試替身僅實作本模組實際使用的 get/put。
  const binding = { get, put } as unknown as KVNamespace
  return { store, get, put, binding }
}

describe("isShortContextEnabled", () => {
  it("採 fail-closed：未設定、空白、false、0 或拼錯皆視為關閉", () => {
    expect(isShortContextEnabled(BASE_ENV)).toBe(false)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "" })).toBe(false)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "false" })).toBe(false)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "0" })).toBe(false)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "yes" })).toBe(false)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "truu" })).toBe(false)
  })

  it("只有明確設為 true 或 1（忽略大小寫與前後空白）才開啟", () => {
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "true" })).toBe(true)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: " TRUE " })).toBe(true)
    expect(isShortContextEnabled({ ...BASE_ENV, SHORT_CONTEXT_ENABLED: "1" })).toBe(true)
  })
})

describe("shortContext KV helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("預設關閉時完全不讀寫 KV", async () => {
    const kv = createMockKv()
    const env: Env = { ...BASE_ENV, BOT_KV: kv.binding }

    await expect(readShortContext("G-1", env)).resolves.toEqual([])
    await appendShortContext(
      "G-1",
      [],
      { source: "桌上有兩罐藥", translation: "Di atas meja ada dua botol obat." },
      env
    )

    expect(kv.get).not.toHaveBeenCalled()
    expect(kv.put).not.toHaveBeenCalled()
  })

  it("開啟但缺少 BOT_KV 或 chatKey 時靜默降級且不拋錯", async () => {
    const kv = createMockKv()
    const enabledNoKv: Env = { ...BASE_ENV, SHORT_CONTEXT_ENABLED: "true" }
    const enabledWithKv: Env = {
      ...BASE_ENV,
      SHORT_CONTEXT_ENABLED: "true",
      BOT_KV: kv.binding
    }

    await expect(readShortContext("G-1", enabledNoKv)).resolves.toEqual([])
    await expect(
      appendShortContext("G-1", [], { source: "a", translation: "b" }, enabledNoKv)
    ).resolves.toBeUndefined()
    await expect(readShortContext(undefined, enabledWithKv)).resolves.toEqual([])
    await expect(
      appendShortContext("", [], { source: "a", translation: "b" }, enabledWithKv)
    ).resolves.toBeUndefined()

    expect(kv.get).not.toHaveBeenCalled()
    expect(kv.put).not.toHaveBeenCalled()
  })

  it("寫入時使用 180 秒 TTL 並僅保留最近 3 則短句配對", async () => {
    const kv = createMockKv()
    const env: Env = { ...BASE_ENV, SHORT_CONTEXT_ENABLED: "true", BOT_KV: kv.binding }
    const previous: ShortContextEntry[] = [
      { source: "第 1 句", translation: "Kalimat 1" },
      { source: "第 2 句", translation: "Kalimat 2" },
      { source: "第 3 句", translation: "Kalimat 3" }
    ]

    await appendShortContext(
      "G-care",
      previous,
      { source: "  第 4 句  ", translation: "  Kalimat 4  " },
      env
    )

    expect(kv.put).toHaveBeenCalledTimes(1)
    expect(kv.put).toHaveBeenCalledWith(
      `${SHORT_CONTEXT_KEY_PREFIX}G-care`,
      JSON.stringify([
        { source: "第 2 句", translation: "Kalimat 2" },
        { source: "第 3 句", translation: "Kalimat 3" },
        { source: "第 4 句", translation: "Kalimat 4" }
      ]),
      { expirationTtl: SHORT_CONTEXT_TTL_SECONDS }
    )
    expect(SHORT_CONTEXT_TTL_SECONDS).toBe(180)
    expect(SHORT_CONTEXT_MAX_ENTRIES).toBe(3)

    const loaded = await readShortContext("G-care", env)
    expect(loaded).toEqual([
      { source: "第 2 句", translation: "Kalimat 2" },
      { source: "第 3 句", translation: "Kalimat 3" },
      { source: "第 4 句", translation: "Kalimat 4" }
    ])
  })

  it("讀取時過濾不合法元素並裁切超過上限的舊資料，損毀 JSON 回傳空陣列", async () => {
    const kv = createMockKv({
      [`${SHORT_CONTEXT_KEY_PREFIX}G-mixed`]: JSON.stringify([
        null,
        { source: "缺譯文" },
        { source: "   ", translation: "空原文" },
        { source: "s1", translation: "t1" },
        { source: "s2", translation: "t2" },
        { source: "s3", translation: "t3" },
        { source: "s4", translation: "t4" }
      ]),
      [`${SHORT_CONTEXT_KEY_PREFIX}G-bad-json`]: "{broken",
      [`${SHORT_CONTEXT_KEY_PREFIX}G-not-array`]: JSON.stringify({ source: "a", translation: "b" })
    })
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const env: Env = { ...BASE_ENV, SHORT_CONTEXT_ENABLED: "true", BOT_KV: kv.binding }

    await expect(readShortContext("G-mixed", env)).resolves.toEqual([
      { source: "s2", translation: "t2" },
      { source: "s3", translation: "t3" },
      { source: "s4", translation: "t4" }
    ])
    await expect(readShortContext("G-bad-json", env)).resolves.toEqual([])
    await expect(readShortContext("G-not-array", env)).resolves.toEqual([])

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain('"type":"short_context_read_failed"')
    expect(logged).not.toContain("broken")
    expect(logged).not.toContain("G-bad-json")
  })

  it("空白或超過字數上限的訊息不寫入 KV，避免截斷劑量或刷新舊 TTL", async () => {
    const kv = createMockKv()
    const env: Env = { ...BASE_ENV, SHORT_CONTEXT_ENABLED: "true", BOT_KV: kv.binding }
    const oversized = "藥".repeat(SHORT_CONTEXT_MAX_ITEM_CHARS + 1)

    await appendShortContext("G-1", [], { source: "   ", translation: "ok" }, env)
    await appendShortContext("G-1", [], { source: "ok", translation: "   " }, env)
    await appendShortContext("G-1", [], { source: oversized, translation: "ok" }, env)
    await appendShortContext("G-1", [], { source: "ok", translation: oversized }, env)

    expect(kv.put).not.toHaveBeenCalled()
  })

  it("KV 讀寫拋錯時靜默降級且 log 不外洩 chatKey、原文、譯文或錯誤訊息", async () => {
    const secretSource = "秘密血壓數值 180/110"
    const secretTranslation = "Tekanan darah rahasia 180/110"
    const kv = createMockKv(
      {},
      {
        getImpl: async () => {
          throw new Error(`KV read failed: ${secretSource}`)
        },
        putImpl: async () => {
          throw new Error(`KV write failed: ${secretTranslation}`)
        }
      }
    )
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const env: Env = { ...BASE_ENV, SHORT_CONTEXT_ENABLED: "true", BOT_KV: kv.binding }

    await expect(readShortContext("G-secret-room", env)).resolves.toEqual([])
    await expect(
      appendShortContext(
        "G-secret-room",
        [{ source: "先前原文", translation: "Terjemahan lama" }],
        { source: secretSource, translation: secretTranslation },
        env
      )
    ).resolves.toBeUndefined()

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain('"type":"short_context_read_failed"')
    expect(logged).toContain('"type":"short_context_write_failed"')
    expect(logged).not.toContain("G-secret-room")
    expect(logged).not.toContain(secretSource)
    expect(logged).not.toContain(secretTranslation)
    expect(logged).not.toContain("先前原文")
    expect(logged).not.toContain("Terjemahan lama")
    expect(logged).not.toContain("KV read failed")
    expect(logged).not.toContain("KV write failed")
  })
})

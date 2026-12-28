// 檔案用途：驗證中印雙語 LINE Rich Menu 規格符合 API 限制、點擊區域覆蓋無重疊，且每個按鈕指令都能被 textCommands.ts 攔截。
// 所在層：test/line，保護 src/line/richMenu.ts 與 src/webhook/textCommands.ts 之間的指令契約不漂移。
// 主要關聯：直接呼叫 src/webhook/textCommands.ts 的 handleTextCommand 驗證指令攔截行為（不呼叫真實 LINE/AI API）。

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildDefaultRichMenu,
  buildRichMenuSvg,
  LINE_RICH_MENU_LIMITS,
  RICH_MENU_SIZE,
  RICH_MENU_TILES,
  validateRichMenu
} from "../../src/line/richMenu"
import { handleTextCommand } from "../../src/webhook/textCommands"
import { TEST_ENV } from "../helpers/webhook"

describe("LINE Bilingual Rich Menu spec", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("預設規格應通過所有 LINE Messaging API 驗證規則", () => {
    const menu = buildDefaultRichMenu()
    expect(validateRichMenu(menu)).toEqual([])
    expect(menu.size).toEqual({ width: 2500, height: 843 })
    expect(menu.size.width / menu.size.height).toBeGreaterThanOrEqual(
      LINE_RICH_MENU_LIMITS.minAspectRatio
    )
    expect(menu.chatBarText.length).toBeLessThanOrEqual(LINE_RICH_MENU_LIMITS.maxChatBarTextLength)
    expect(menu.name.length).toBeLessThanOrEqual(LINE_RICH_MENU_LIMITS.maxNameLength)
    expect(menu.selected).toBe(true)
    expect(menu.areas).toHaveLength(4)
  })

  it("四個點擊區域應剛好填滿整張畫布且兩兩不重疊", () => {
    const menu = buildDefaultRichMenu()
    const totalArea = menu.areas.reduce(
      (sum, area) => sum + area.bounds.width * area.bounds.height,
      0
    )
    expect(totalArea).toBe(menu.size.width * menu.size.height)

    // 確保每個熱區都在畫布範圍內
    for (const area of menu.areas) {
      expect(area.bounds.x).toBeGreaterThanOrEqual(0)
      expect(area.bounds.y).toBeGreaterThanOrEqual(0)
      expect(area.bounds.x + area.bounds.width).toBeLessThanOrEqual(menu.size.width)
      expect(area.bounds.y + area.bounds.height).toBeLessThanOrEqual(menu.size.height)
    }
  })

  it("不應在共用選單曝露管理者專用指令", () => {
    const commands = buildDefaultRichMenu().areas.map((area) => area.action.text.toLowerCase())
    expect(commands).not.toContain("/後台")
    expect(commands).not.toContain("/admin")
  })

  it("所有按鈕送出的指令都必須被 handleTextCommand 攔截，不得落入翻譯模型（推廣期與付費開啟皆然）", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }))
    vi.stubGlobal("fetch", fetchSpy)

    const menu = buildDefaultRichMenu()
    for (const env of [TEST_ENV, { ...TEST_ENV, PAYMENTS_ENABLED: "true" }]) {
      for (const area of menu.areas) {
        fetchSpy.mockClear()
        const handled = await handleTextCommand(
          {
            replyToken: "reply-token-test",
            messageId: "msg-1",
            userId: "U-caregiver",
            text: area.action.text
          },
          "U-caregiver",
          env
        )
        expect(handled).toBe(true)
        // 每個按鈕都必須只呼叫 LINE Reply API，絕不可打到 Gemini/OpenAI。
        expect(fetchSpy).toHaveBeenCalledTimes(1)
        expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("https://api.line.me/v2/bot/message/reply")
      }
    }
  })

  it("validateRichMenu 應攔截重疊、越界、字數超限、寬高比不符與空選單", () => {
    const base = buildDefaultRichMenu()

    expect(
      validateRichMenu({
        ...base,
        size: { width: 1000, height: 1000 }
      }).some((err) => err.includes("寬高比"))
    ).toBe(true)

    expect(
      validateRichMenu({
        ...base,
        chatBarText: "這是一段超過十四個字元的選單標題文字"
      }).some((err) => err.includes("chatBarText"))
    ).toBe(true)

    expect(
      validateRichMenu({
        ...base,
        areas: []
      }).some((err) => err.includes("areas 數量"))
    ).toBe(true)

    expect(
      validateRichMenu({
        ...base,
        areas: [
          {
            bounds: { x: 0, y: 0, width: 1000, height: 500 },
            action: { type: "message", label: "A", text: "/用量" }
          },
          {
            bounds: { x: 999, y: 0, width: 1000, height: 500 },
            action: { type: "message", label: "B", text: "/說明" }
          }
        ]
      }).some((err) => err.includes("重疊"))
    ).toBe(true)

    expect(
      validateRichMenu({
        ...base,
        areas: [
          {
            bounds: { x: 2000, y: 0, width: 600, height: 400 },
            action: { type: "message", label: "123456789012345678901", text: "/說明" }
          }
        ]
      }).join("\n")
    ).toContain("超出選單尺寸")

    const lengthErrors = validateRichMenu({
      ...base,
      areas: [
        {
          bounds: { x: 0, y: 0, width: 1000, height: 400 },
          action: { type: "message", label: "123456789012345678901", text: "a".repeat(301) }
        }
      ]
    })
    expect(lengthErrors.some((err) => err.includes("label 長度"))).toBe(true)
    expect(lengthErrors.some((err) => err.includes("text 長度"))).toBe(true)
  })

  it("buildRichMenuSvg 應產出尺寸相符、含所有雙語標題與觸發指令的 SVG", () => {
    const svg = buildRichMenuSvg()
    expect(svg).toContain(`width="${RICH_MENU_SIZE.width}"`)
    expect(svg).toContain(`height="${RICH_MENU_SIZE.height}"`)
    for (const tile of RICH_MENU_TILES) {
      expect(svg).toContain(tile.titleZh)
      expect(svg).toContain(tile.titleId)
      expect(svg).toContain(tile.action.text)
    }
  })

  it("buildRichMenuSvg 應正確跳脫 XML 特殊字元", () => {
    const firstTile = RICH_MENU_TILES[0]
    if (!firstTile) throw new Error("RICH_MENU_TILES 不可為空")

    const svg = buildRichMenuSvg([
      {
        ...firstTile,
        titleZh: "測試 <A & B>",
        subtitleId: 'Quote "test"'
      }
    ])
    expect(svg).toContain("測試 &lt;A &amp; B&gt;")
    expect(svg).toContain("Quote &quot;test&quot;")
  })
})

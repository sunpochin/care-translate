// 檔案用途：驗證 scripts/setup-rich-menu.ts 的參數解析、圖片檔頭檢查與 LINE Rich Menu API 呼叫／回復／清理流程。
// 所在層：test/scripts，保護部署腳本的核心邏輯；全數以假 fetch 與記憶體位元組測試，不呼叫真實 LINE API。
// 主要關聯：測試 scripts/setup-rich-menu.ts 與 src/line/richMenu.ts 的 inspectRichMenuImage。

import { describe, expect, it, vi } from "vitest"
import { buildDefaultRichMenu, inspectRichMenuImage, RICH_MENU_SIZE } from "../../src/line/richMenu"
import {
  cleanupOldRichMenus,
  deployRichMenu,
  listRichMenus,
  parseCliArgs
} from "../../scripts/setup-rich-menu"

const makePngHeader = (width: number, height: number, totalBytes = 64): Uint8Array => {
  const bytes = new Uint8Array(Math.max(24, totalBytes))
  // PNG magic + IHDR chunk header
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return bytes
}

const makeJpegHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00, // APP0 segment (length 4)
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08, // SOF0 segment (length 11, precision 8)
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9 // EOI
  ])
  return bytes
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  })

describe("parseCliArgs", () => {
  it("未傳參數時預設進入 help 模式", () => {
    expect(parseCliArgs([])).toMatchObject({ mode: "help", dryRun: false, setDefault: true })
  })

  it("支援 --dry-run、--write-svg 與 --apply 參數組合", () => {
    expect(parseCliArgs(["--dry-run"])).toMatchObject({ mode: "dry-run", dryRun: true })
    expect(parseCliArgs(["--write-svg=/tmp/menu.svg"])).toMatchObject({
      mode: "write-svg",
      svgOutputPath: "/tmp/menu.svg"
    })
    expect(
      parseCliArgs(["--apply", "--image", "./menu.png", "--no-default", "--cleanup-old"])
    ).toMatchObject({
      mode: "apply",
      imagePath: "./menu.png",
      setDefault: false,
      cleanupOld: true
    })
    expect(parseCliArgs(["--cleanup", "--dry-run"])).toMatchObject({
      mode: "cleanup",
      dryRun: true
    })
    expect(parseCliArgs(["--delete=rm-1,rm-2"])).toMatchObject({
      mode: "delete",
      deleteIds: ["rm-1", "rm-2"]
    })
  })

  it("拒絕互相衝突的模式或未知參數", () => {
    expect(() => parseCliArgs(["--list", "--apply"])).toThrow("模式參數衝突")
    expect(() => parseCliArgs(["--unknown"])).toThrow("未知參數")
    expect(() => parseCliArgs(["--image"])).toThrow("必須提供圖片路徑")
  })
})

describe("inspectRichMenuImage", () => {
  it("接受尺寸相符且小於 1 MB 的 PNG 與 JPEG", () => {
    const pngResult = inspectRichMenuImage(makePngHeader(2500, 843), RICH_MENU_SIZE)
    expect(pngResult.ok).toBe(true)
    if (pngResult.ok) {
      expect(pngResult.image.contentType).toBe("image/png")
      expect(pngResult.image.width).toBe(2500)
      expect(pngResult.image.height).toBe(843)
    }

    const jpegResult = inspectRichMenuImage(makeJpegHeader(2500, 843), RICH_MENU_SIZE)
    expect(jpegResult.ok).toBe(true)
    if (jpegResult.ok) {
      expect(jpegResult.image.contentType).toBe("image/jpeg")
    }
  })

  it("拒絕空檔案、SVG、尺寸不符與超過 1 MB 的圖片", () => {
    expect(inspectRichMenuImage(new Uint8Array(), RICH_MENU_SIZE)).toMatchObject({ ok: false })
    expect(
      inspectRichMenuImage(new TextEncoder().encode("<svg></svg>"), RICH_MENU_SIZE)
    ).toMatchObject({ ok: false })
    expect(inspectRichMenuImage(makePngHeader(2500, 1686), RICH_MENU_SIZE)).toMatchObject({
      ok: false
    })
    expect(inspectRichMenuImage(makePngHeader(2500, 843, 1_048_577), RICH_MENU_SIZE)).toMatchObject(
      {
        ok: false
      }
    )
  })
})

describe("LINE Rich Menu API helpers", () => {
  it("listRichMenus 在尚未設定預設選單 (404) 時回傳 null", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.endsWith("/richmenu/list")) {
        return jsonResponse({
          richmenus: [
            {
              richMenuId: "richmenu-old",
              name: "care-translate-bilingual-v1",
              chatBarText: "選單 / Menu",
              selected: true
            }
          ]
        })
      }
      if (url.endsWith("/user/all/richmenu")) {
        return new Response("not found", { status: 404 })
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const listed = await listRichMenus("token-123", fetchMock)
    expect(listed.defaultRichMenuId).toBeNull()
    expect(listed.menus).toHaveLength(1)
    expect(listed.menus[0]?.richMenuId).toBe("richmenu-old")
  })

  it("deployRichMenu 依序建立、上傳圖片、設為預設，並可清理舊的同名選單", async () => {
    const calls: Array<{ url: string; method: string; contentType: string | null }> = []
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const headers = new Headers(init?.headers)
      calls.push({ url, method, contentType: headers.get("Content-Type") })

      if (method === "POST" && url === "https://api.line.me/v2/bot/richmenu") {
        return jsonResponse({ richMenuId: "richmenu-new" })
      }
      if (
        method === "POST" &&
        url === "https://api-data.line.me/v2/bot/richmenu/richmenu-new/content"
      ) {
        return jsonResponse({})
      }
      if (
        method === "POST" &&
        url === "https://api.line.me/v2/bot/user/all/richmenu/richmenu-new"
      ) {
        return jsonResponse({})
      }
      if (method === "GET" && url === "https://api.line.me/v2/bot/richmenu/list") {
        return jsonResponse({
          richmenus: [
            {
              richMenuId: "richmenu-new",
              name: "care-translate-bilingual-v1",
              chatBarText: "選單 / Menu"
            },
            {
              richMenuId: "richmenu-old",
              name: "care-translate-bilingual-v1",
              chatBarText: "選單 / Menu"
            },
            { richMenuId: "richmenu-manual", name: "manual-custom-menu", chatBarText: "Other" }
          ]
        })
      }
      if (method === "GET" && url === "https://api.line.me/v2/bot/user/all/richmenu") {
        return jsonResponse({ richMenuId: "richmenu-new" })
      }
      if (method === "DELETE" && url === "https://api.line.me/v2/bot/richmenu/richmenu-old") {
        return jsonResponse({})
      }
      throw new Error(`unexpected request: ${method} ${url}`)
    })

    const imageBytes = makePngHeader(2500, 843)
    const inspection = inspectRichMenuImage(imageBytes, RICH_MENU_SIZE)
    if (!inspection.ok) throw new Error(inspection.error)

    const result = await deployRichMenu({
      menu: buildDefaultRichMenu(),
      imageBytes,
      inspectedImage: inspection.image,
      token: "token-123",
      setDefault: true,
      cleanupOld: true,
      fetchFn: fetchMock
    })

    expect(result).toEqual({
      richMenuId: "richmenu-new",
      setAsDefault: true,
      cleanedUpIds: ["richmenu-old"]
    })
    expect(calls[0]).toEqual({
      url: "https://api.line.me/v2/bot/richmenu",
      method: "POST",
      contentType: "application/json"
    })
    expect(calls[1]).toEqual({
      url: "https://api-data.line.me/v2/bot/richmenu/richmenu-new/content",
      method: "POST",
      contentType: "image/png"
    })
    expect(calls[2]).toEqual({
      url: "https://api.line.me/v2/bot/user/all/richmenu/richmenu-new",
      method: "POST",
      contentType: null
    })
  })

  it("deployRichMenu 在圖片上傳失敗時會嘗試回復刪除新建的空選單", async () => {
    const deleteSpy = vi.fn<typeof fetch>()
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (method === "POST" && url.endsWith("/richmenu")) {
        return jsonResponse({ richMenuId: "richmenu-orphan" })
      }
      if (method === "POST" && url.endsWith("/richmenu/richmenu-orphan/content")) {
        return new Response("bad image", { status: 400 })
      }
      if (method === "DELETE" && url.endsWith("/richmenu/richmenu-orphan")) {
        deleteSpy(input, init)
        return jsonResponse({})
      }
      throw new Error(`unexpected request: ${method} ${url}`)
    })

    const imageBytes = makePngHeader(2500, 843)
    const inspection = inspectRichMenuImage(imageBytes, RICH_MENU_SIZE)
    if (!inspection.ok) throw new Error(inspection.error)

    await expect(
      deployRichMenu({
        menu: buildDefaultRichMenu(),
        imageBytes,
        inspectedImage: inspection.image,
        token: "token-123",
        setDefault: true,
        cleanupOld: false,
        fetchFn: fetchMock
      })
    ).rejects.toThrow("已嘗試回復刪除 richmenu-orphan")

    expect(deleteSpy).toHaveBeenCalledTimes(1)
  })

  it("cleanupOldRichMenus 在 dryRun 模式不會發出 DELETE，也不碰預設或其他名稱的選單", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if ((init?.method ?? "GET") === "DELETE") {
        throw new Error("dryRun 不該呼叫 DELETE")
      }
      if (url.endsWith("/richmenu/list")) {
        return jsonResponse({
          richmenus: [
            {
              richMenuId: "rm-default",
              name: "care-translate-bilingual-v1",
              chatBarText: "選單 / Menu"
            },
            {
              richMenuId: "rm-stale",
              name: "care-translate-bilingual-v1",
              chatBarText: "選單 / Menu"
            },
            { richMenuId: "rm-other", name: "other-menu", chatBarText: "Other" }
          ]
        })
      }
      if (url.endsWith("/user/all/richmenu")) {
        return jsonResponse({ richMenuId: "rm-default" })
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const result = await cleanupOldRichMenus("care-translate-bilingual-v1", "token-123", {
      dryRun: true,
      fetchFn: fetchMock
    })
    expect(result).toEqual({
      candidateIds: ["rm-stale"],
      deletedIds: []
    })
  })

  it("--delete 搭配 --dry-run 時不發出刪除請求，僅列出預計刪除的 ID", async () => {
    const { execFileSync } = await import("node:child_process")
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/setup-rich-menu.ts", "--delete=rm-target-1", "--dry-run"],
      {
        cwd: process.cwd(),
        env: { ...process.env, LINE_CHANNEL_ACCESS_TOKEN: "dummy-token-for-dry-run" },
        encoding: "utf8"
      }
    )
    expect(output).toContain("dry-run 未實際刪除")
    expect(output).toContain("rm-target-1")
  })
})

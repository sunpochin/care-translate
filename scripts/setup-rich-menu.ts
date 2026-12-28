// 檔案用途：LINE 雙語圖文選單（Rich Menu）的 CLI 驗證、SVG 匯出與 Messaging API 部署／清理腳本。
// 所在層：scripts，獨立手動執行腳本；不屬於 src/ 執行期程式碼，也不進 CI。
// 主要關聯：讀取 src/line/richMenu.ts 的規格、驗證器、SVG 產生器與圖片檢查工具；
//          操作手冊見 docs/ops/rich-menu.md，單元測試在 test/scripts/setupRichMenu.test.ts。

import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildDefaultRichMenu,
  buildRichMenuSvg,
  inspectRichMenuImage,
  validateRichMenu,
  type InspectedRichMenuImage,
  type RichMenuObject
} from "../src/line/richMenu"

const LINE_API_BASE = "https://api.line.me/v2/bot"
const LINE_DATA_API_BASE = "https://api-data.line.me/v2/bot"
const DEFAULT_SVG_OUTPUT_PATH = "scripts/out/rich-menu.svg"

export type CliMode = "dry-run" | "write-svg" | "list" | "apply" | "cleanup" | "delete" | "help"

export interface ParsedCliArgs {
  mode: CliMode
  dryRun: boolean
  imagePath?: string
  svgOutputPath: string
  setDefault: boolean
  cleanupOld: boolean
  deleteIds: string[]
}

export interface LineRichMenuSummary {
  richMenuId: string
  name: string
  chatBarText: string
  selected: boolean
}

export interface ListedRichMenus {
  menus: LineRichMenuSummary[]
  defaultRichMenuId: string | null
}

const USAGE_TEXT = `用法：npm run rich-menu:setup -- [選項]

模式（單選；未指定時預設顯示說明並離開）：
  --dry-run                驗證並輸出 Rich Menu JSON payload（離線，不需 token）
  --write-svg[=<path>]     產出 2500×843 雙語 SVG（預設 ${DEFAULT_SVG_OUTPUT_PATH}）
  --list                   列出 LINE 帳號現有 Rich Menu 與預設項目
  --apply                  建立 Rich Menu、上傳圖片並預設設為全體預設選單
  --cleanup                清理與預設名稱相同、且非目前預設選單的舊 Rich Menu
  --delete=<id[,id...]>    刪除指定的 Rich Menu ID
  --help                   顯示此說明

附加選項：
  --image=<path>           搭配 --apply 指定 PNG/JPEG 圖片（未指定時嘗試用 rsvg-convert / magick 轉檔）
  --no-default             搭配 --apply 建立並上傳圖片，但不設為全體預設選單
  --cleanup-old            搭配 --apply 在新選單設好後，清理同名的舊 Rich Menu
  --dry-run                搭配 --cleanup 時只列出預計刪除的 ID，不實際刪除`

export const parseCliArgs = (argv: readonly string[]): ParsedCliArgs => {
  const result: ParsedCliArgs = {
    mode: "help",
    dryRun: false,
    svgOutputPath: DEFAULT_SVG_OUTPUT_PATH,
    setDefault: true,
    cleanupOld: false,
    deleteIds: []
  }

  let explicitMode: CliMode | undefined
  const setMode = (next: CliMode): void => {
    if (explicitMode && explicitMode !== next) {
      throw new Error(`模式參數衝突：不可同時指定 --${explicitMode} 與 --${next}`)
    }
    explicitMode = next
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue

    if (arg === "--help" || arg === "-h") {
      setMode("help")
    } else if (arg === "--dry-run") {
      result.dryRun = true
    } else if (arg === "--list") {
      setMode("list")
    } else if (arg === "--apply") {
      setMode("apply")
    } else if (arg === "--cleanup") {
      setMode("cleanup")
    } else if (arg === "--no-default") {
      result.setDefault = false
    } else if (arg === "--cleanup-old") {
      result.cleanupOld = true
    } else if (arg === "--write-svg") {
      setMode("write-svg")
    } else if (arg.startsWith("--write-svg=")) {
      const value = arg.slice("--write-svg=".length).trim()
      if (!value) throw new Error("--write-svg 的路徑不可為空")
      result.svgOutputPath = value
      setMode("write-svg")
    } else if (arg === "--image") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) throw new Error("--image 後方必須提供圖片路徑")
      result.imagePath = next
      i += 1
    } else if (arg.startsWith("--image=")) {
      const value = arg.slice("--image=".length).trim()
      if (!value) throw new Error("--image 的路徑不可為空")
      result.imagePath = value
    } else if (arg.startsWith("--delete=")) {
      const raw = arg.slice("--delete=".length).trim()
      const ids = raw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      if (ids.length === 0) throw new Error("--delete 至少需要一個 Rich Menu ID")
      result.deleteIds.push(...ids)
      setMode("delete")
    } else if (arg === "--delete") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) throw new Error("--delete 後方必須提供 Rich Menu ID")
      const ids = next
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      if (ids.length === 0) throw new Error("--delete 至少需要一個 Rich Menu ID")
      result.deleteIds.push(...ids)
      i += 1
      setMode("delete")
    } else {
      throw new Error(`未知參數：${arg}`)
    }
  }

  // 只給 --dry-run 時視為離線驗證並輸出 JSON payload；與 --cleanup 並用時則只預覽要刪除的項目。
  result.mode = explicitMode ?? (result.dryRun ? "dry-run" : "help")
  return result
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readErrorDetail = async (response: Response): Promise<string> => {
  const text = await response.text().catch(() => "")
  return text ? `HTTP ${response.status}: ${text}` : `HTTP ${response.status}`
}

const authHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`
})

export const listRichMenus = async (
  token: string,
  fetchFn: typeof fetch = fetch
): Promise<ListedRichMenus> => {
  const listResponse = await fetchFn(`${LINE_API_BASE}/richmenu/list`, {
    method: "GET",
    headers: authHeaders(token)
  })
  if (!listResponse.ok) {
    throw new Error(`列出 Rich Menu 失敗：${await readErrorDetail(listResponse)}`)
  }

  const listJson: unknown = await listResponse.json()
  const rawList = isRecord(listJson) && Array.isArray(listJson.richmenus) ? listJson.richmenus : []
  const menus: LineRichMenuSummary[] = []
  for (const item of rawList) {
    if (!isRecord(item)) continue
    if (typeof item.richMenuId !== "string" || typeof item.name !== "string") continue
    menus.push({
      richMenuId: item.richMenuId,
      name: item.name,
      chatBarText: typeof item.chatBarText === "string" ? item.chatBarText : "",
      selected: item.selected === true
    })
  }

  const defaultResponse = await fetchFn(`${LINE_API_BASE}/user/all/richmenu`, {
    method: "GET",
    headers: authHeaders(token)
  })
  // LINE 在尚未設定預設選單時會回傳 404，這是正常狀態而非錯誤。
  if (defaultResponse.status === 404) {
    return { menus, defaultRichMenuId: null }
  }
  if (!defaultResponse.ok) {
    throw new Error(`查詢預設 Rich Menu 失敗：${await readErrorDetail(defaultResponse)}`)
  }

  const defaultJson: unknown = await defaultResponse.json()
  const defaultRichMenuId =
    isRecord(defaultJson) && typeof defaultJson.richMenuId === "string"
      ? defaultJson.richMenuId
      : null
  return { menus, defaultRichMenuId }
}

export const deleteRichMenu = async (
  richMenuId: string,
  token: string,
  fetchFn: typeof fetch = fetch
): Promise<void> => {
  const response = await fetchFn(`${LINE_API_BASE}/richmenu/${encodeURIComponent(richMenuId)}`, {
    method: "DELETE",
    headers: authHeaders(token)
  })
  if (!response.ok) {
    throw new Error(`刪除 Rich Menu (${richMenuId}) 失敗：${await readErrorDetail(response)}`)
  }
}

export interface CleanupResult {
  candidateIds: string[]
  deletedIds: string[]
}

// 刻意只清理「同名且非目前預設」的選單：避免誤刪管理者手動在 LINE OA Manager 建立的其他選單。
export const cleanupOldRichMenus = async (
  targetName: string,
  token: string,
  options: { dryRun?: boolean; excludeId?: string; fetchFn?: typeof fetch } = {}
): Promise<CleanupResult> => {
  const fetchFn = options.fetchFn ?? fetch
  const listed = await listRichMenus(token, fetchFn)
  const candidateIds = listed.menus
    .filter(
      (menu) =>
        menu.name === targetName &&
        menu.richMenuId !== listed.defaultRichMenuId &&
        menu.richMenuId !== options.excludeId
    )
    .map((menu) => menu.richMenuId)

  if (options.dryRun) {
    return { candidateIds, deletedIds: [] }
  }

  const deletedIds: string[] = []
  for (const id of candidateIds) {
    await deleteRichMenu(id, token, fetchFn)
    deletedIds.push(id)
  }
  return { candidateIds, deletedIds }
}

export interface DeployRichMenuOptions {
  menu: RichMenuObject
  imageBytes: Uint8Array
  inspectedImage: InspectedRichMenuImage
  token: string
  setDefault: boolean
  cleanupOld: boolean
  fetchFn?: typeof fetch
}

export interface DeployRichMenuResult {
  richMenuId: string
  setAsDefault: boolean
  cleanedUpIds: string[]
}

export const deployRichMenu = async (
  options: DeployRichMenuOptions
): Promise<DeployRichMenuResult> => {
  const validationErrors = validateRichMenu(options.menu)
  if (validationErrors.length > 0) {
    throw new Error(`Rich Menu 規格驗證失敗：\n- ${validationErrors.join("\n- ")}`)
  }

  const fetchFn = options.fetchFn ?? fetch
  const createResponse = await fetchFn(`${LINE_API_BASE}/richmenu`, {
    method: "POST",
    headers: {
      ...authHeaders(options.token),
      "Content-Type": "application/json"
    },
    body: JSON.stringify(options.menu)
  })
  if (!createResponse.ok) {
    throw new Error(`建立 Rich Menu 失敗：${await readErrorDetail(createResponse)}`)
  }

  const createJson: unknown = await createResponse.json()
  if (!isRecord(createJson) || typeof createJson.richMenuId !== "string") {
    throw new Error("LINE API 建立 Rich Menu 後未回傳有效的 richMenuId")
  }
  const { richMenuId } = createJson

  // 上傳圖片或設為預設時，若上傳圖片失敗立即刪除剛建好的空選單，避免在帳號裡留下半殘資源。
  const uploadResponse = await fetchFn(
    `${LINE_DATA_API_BASE}/richmenu/${encodeURIComponent(richMenuId)}/content`,
    {
      method: "POST",
      headers: {
        ...authHeaders(options.token),
        "Content-Type": options.inspectedImage.contentType
      },
      body: options.imageBytes
    }
  )
  if (!uploadResponse.ok) {
    const detail = await readErrorDetail(uploadResponse)
    await deleteRichMenu(richMenuId, options.token, fetchFn).catch(() => undefined)
    throw new Error(`上傳 Rich Menu 圖片失敗（已嘗試回復刪除 ${richMenuId}）：${detail}`)
  }

  if (options.setDefault) {
    const defaultResponse = await fetchFn(
      `${LINE_API_BASE}/user/all/richmenu/${encodeURIComponent(richMenuId)}`,
      {
        method: "POST",
        headers: authHeaders(options.token)
      }
    )
    if (!defaultResponse.ok) {
      throw new Error(
        `設定預設 Rich Menu (${richMenuId}) 失敗（圖片已上傳完成，可手動重設預設）：${await readErrorDetail(defaultResponse)}`
      )
    }
  }

  let cleanedUpIds: string[] = []
  if (options.cleanupOld) {
    const cleanup = await cleanupOldRichMenus(options.menu.name, options.token, {
      excludeId: richMenuId,
      fetchFn
    })
    cleanedUpIds = cleanup.deletedIds
  }

  return {
    richMenuId,
    setAsDefault: options.setDefault,
    cleanedUpIds
  }
}

// 未指定 --image 時，嘗試透過常見本機向量轉點陣工具將 SVG 轉成 PNG；不強依賴未宣告於 package.json 的套件。
const renderSvgToPngBuffer = async (menu: RichMenuObject): Promise<Uint8Array> => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "care-translate-rich-menu-"))
  const svgPath = path.join(tempDir, "rich-menu.svg")
  const pngPath = path.join(tempDir, "rich-menu.png")

  try {
    await writeFile(svgPath, buildRichMenuSvg(undefined, menu.size), "utf8")
    const candidates: Array<{ command: string; args: string[] }> = [
      {
        command: "rsvg-convert",
        args: [
          "-w",
          String(menu.size.width),
          "-h",
          String(menu.size.height),
          "-o",
          pngPath,
          svgPath
        ]
      },
      {
        command: "magick",
        args: [
          "-background",
          "white",
          svgPath,
          "-resize",
          `${menu.size.width}x${menu.size.height}!`,
          pngPath
        ]
      }
    ]

    for (const candidate of candidates) {
      try {
        // 使用陣列參數呼叫 execFileSync，完全避免 shell 字串拼接風險。
        execFileSync(candidate.command, candidate.args, { stdio: "pipe" })
        const fileBuffer = await readFile(pngPath)
        return new Uint8Array(fileBuffer)
      } catch {
        continue
      }
    }

    throw new Error(
      "找不到 SVG 轉 PNG 工具（rsvg-convert 或 magick）。請先執行：\n" +
        `  npm run rich-menu:setup -- --write-svg=${DEFAULT_SVG_OUTPUT_PATH}\n` +
        "將 SVG 轉成 2500×843 PNG/JPEG（<= 1 MB）後，再使用 --apply --image=<path> 上傳。"
    )
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

const requireToken = (): string => {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim()
  if (!token) {
    throw new Error("缺少 LINE_CHANNEL_ACCESS_TOKEN 環境變數，請先設定後再執行遠端 LINE API 操作。")
  }
  return token
}

const main = async (): Promise<void> => {
  const parsed = parseCliArgs(process.argv.slice(2))
  const menu = buildDefaultRichMenu()

  if (parsed.mode === "help") {
    console.log(USAGE_TEXT)
    return
  }

  if (parsed.mode === "write-svg") {
    const errors = validateRichMenu(menu)
    if (errors.length > 0) {
      throw new Error(`Rich Menu 規格驗證失敗：\n- ${errors.join("\n- ")}`)
    }
    const outputPath = path.resolve(parsed.svgOutputPath)
    await mkdir(path.dirname(outputPath), { recursive: true })
    await writeFile(outputPath, buildRichMenuSvg(undefined, menu.size), "utf8")
    console.log(`已輸出雙語 Rich Menu SVG：${outputPath}`)
    return
  }

  if (parsed.mode === "dry-run") {
    const errors = validateRichMenu(menu)
    if (errors.length > 0) {
      console.error(`❌ Rich Menu 規格驗證失敗：\n- ${errors.join("\n- ")}`)
      process.exitCode = 1
      return
    }
    console.log(JSON.stringify(menu, null, 2))
    console.error("✅ Rich Menu 規格驗證通過（dry-run 模式，未呼叫任何外部 API）")
    return
  }

  const token = requireToken()

  if (parsed.mode === "list") {
    const listed = await listRichMenus(token)
    console.log(`預設 Rich Menu ID：${listed.defaultRichMenuId ?? "（尚未設定）"}`)
    if (listed.menus.length === 0) {
      console.log("目前帳號沒有任何 Rich Menu。")
      return
    }
    for (const item of listed.menus) {
      const marker = item.richMenuId === listed.defaultRichMenuId ? " [DEFAULT]" : ""
      console.log(
        `- ${item.richMenuId}${marker} | name=${item.name} | chatBarText=${item.chatBarText}`
      )
    }
    return
  }

  if (parsed.mode === "delete") {
    // 尊重 --dry-run，避免維運者測試刪除指令時誤刪線上預設 Rich Menu。
    if (parsed.dryRun) {
      console.log("以下 Rich Menu 符合刪除條件（dry-run 未實際刪除）：")
      for (const id of parsed.deleteIds) {
        console.log(`- ${id}`)
      }
      return
    }
    for (const id of parsed.deleteIds) {
      await deleteRichMenu(id, token)
      console.log(`已刪除 Rich Menu：${id}`)
    }
    return
  }

  if (parsed.mode === "cleanup") {
    const result = await cleanupOldRichMenus(menu.name, token, { dryRun: parsed.dryRun })
    if (result.candidateIds.length === 0) {
      console.log(`沒有符合清理條件的舊 Rich Menu（目標名稱：${menu.name}）。`)
      return
    }
    if (parsed.dryRun) {
      console.log("以下舊 Rich Menu 符合清理條件（dry-run 未實際刪除）：")
      for (const id of result.candidateIds) {
        console.log(`- ${id}`)
      }
      return
    }
    console.log(`已清理 ${result.deletedIds.length} 個舊 Rich Menu：`)
    for (const id of result.deletedIds) {
      console.log(`- ${id}`)
    }
    return
  }

  // --apply：若同時給了 --dry-run，提前擋下避免誤送遠端請求。
  if (parsed.dryRun) {
    const errors = validateRichMenu(menu)
    if (errors.length > 0) {
      console.error(`❌ Rich Menu 規格驗證失敗：\n- ${errors.join("\n- ")}`)
      process.exitCode = 1
      return
    }
    console.log(JSON.stringify(menu, null, 2))
    console.error("✅ dry-run 模式：未建立或上傳任何 Rich Menu。")
    return
  }

  const imageBytes = parsed.imagePath
    ? new Uint8Array(await readFile(path.resolve(parsed.imagePath)))
    : await renderSvgToPngBuffer(menu)

  const inspection = inspectRichMenuImage(imageBytes, menu.size)
  if (!inspection.ok) {
    throw new Error(`圖片驗證失敗：${inspection.error}`)
  }

  const deployed = await deployRichMenu({
    menu,
    imageBytes,
    inspectedImage: inspection.image,
    token,
    setDefault: parsed.setDefault,
    cleanupOld: parsed.cleanupOld
  })

  console.log(`✅ 已建立 Rich Menu：${deployed.richMenuId}`)
  console.log(
    `   圖片：${inspection.image.contentType} ${inspection.image.width}×${inspection.image.height} (${(inspection.image.byteLength / 1024).toFixed(1)} KB)`
  )
  console.log(`   已設為全體預設：${deployed.setAsDefault ? "是" : "否"}`)
  if (deployed.cleanedUpIds.length > 0) {
    console.log(`   已清理舊選單：${deployed.cleanedUpIds.join(", ")}`)
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}

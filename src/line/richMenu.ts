// 檔案用途：定義中印雙語 LINE 圖文選單（Rich Menu）的純資料規格、驗證器、SVG 產生器與圖片位元組檢查工具。
// 所在層：src/line，純邏輯層（不依賴 Node 內建模組、不呼叫外部 API），可供執行期、CLI 部署腳本與單元測試共用。
// 主要關聯：按鈕指令對齊 src/webhook/textCommands.ts，色彩語彙對齊 src/line/flexMessage.ts；
//          主要被 scripts/setup-rich-menu.ts、test/line/richMenu.test.ts 與 test/scripts/setupRichMenu.test.ts 使用。

// LINE Messaging API 官方 Rich Menu 規格上限：集中成常數，避免規格、驗證器與測試各自寫一份而漂移。
export const LINE_RICH_MENU_LIMITS = {
  minWidth: 800,
  maxWidth: 2500,
  minHeight: 250,
  minAspectRatio: 1.45,
  maxAreas: 20,
  maxNameLength: 300,
  maxChatBarTextLength: 14,
  maxActionLabelLength: 20,
  maxMessageTextLength: 300,
  maxImageBytes: 1_048_576
} as const

export interface RichMenuSize {
  width: number
  height: number
}

export interface RichMenuBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface RichMenuMessageAction {
  type: "message"
  // LINE 會將 label 供螢幕閱讀器或無障礙情境使用，維持短標籤並控制在 20 字元內。
  label: string
  text: string
}

export interface RichMenuArea {
  bounds: RichMenuBounds
  action: RichMenuMessageAction
}

export interface RichMenuObject {
  size: RichMenuSize
  selected: boolean
  name: string
  chatBarText: string
  areas: RichMenuArea[]
}

export type RichMenuIconKind = "usage" | "topup" | "photo" | "help"

export interface RichMenuTileSpec {
  id: string
  titleZh: string
  titleId: string
  subtitleZh: string
  subtitleId: string
  bgColor: string
  accentColor: string
  icon: RichMenuIconKind
  bounds: RichMenuBounds
  action: RichMenuMessageAction
}

// 選用 compact 尺寸（2500×843）而非 full（2500×1686）：照顧手機聊天室可視空間，不遮蔽譯文訊息，
// 搭配 2×2 大格線讓長輩雇主與忙碌的看護都能一眼看懂、不容易誤觸。
export const RICH_MENU_SIZE: RichMenuSize = {
  width: 2500,
  height: 843
}

export const DEFAULT_RICH_MENU_NAME = "care-translate-bilingual-v1"
// LINE 限制 chatBarText 最長 14 字元；雙語並列讓印雇雙方都能一眼辨識底部選單開關。
export const DEFAULT_RICH_MENU_CHAT_BAR_TEXT = "選單 / Menu"

// 這裡是選單 JSON 熱區與 SVG 圖面的唯一真相來源，避免文字與點擊座標各自維護而錯位。
// 刻意不放以下項目：
// 1. /訂閱：推廣期與 /加值 回傳同一張價目卡，且付費開啟後 /訂閱 仍含舊版月費文案，並排只會混淆使用者。
// 2. /緊急聯絡：目前 textCommands.ts 尚未支援該指令，放上去只會落入翻譯模型浪費額度；危急訊息由 safetyGuard.ts 自動附提示。
// 3. /後台、/admin：屬 owner 專用 1:1 指令，不可曝露於共用圖文選單。
export const RICH_MENU_TILES: readonly RichMenuTileSpec[] = [
  {
    id: "usage",
    titleZh: "查詢用量",
    titleId: "Cek Kuota",
    subtitleZh: "剩餘句數與額度",
    subtitleId: "Sisa kuota terjemahan",
    bgColor: "#E3F2FD",
    accentColor: "#1E88E5",
    icon: "usage",
    bounds: { x: 0, y: 0, width: 1250, height: 421 },
    action: {
      type: "message",
      label: "用量 / Kuota",
      text: "/用量"
    }
  },
  {
    id: "topup",
    titleZh: "加值用量",
    titleId: "Isi Ulang",
    subtitleZh: "用量包與方案價目",
    subtitleId: "Paket & harga kuota",
    bgColor: "#E8F5E9",
    accentColor: "#43A047",
    icon: "topup",
    bounds: { x: 1250, y: 0, width: 1250, height: 421 },
    action: {
      type: "message",
      label: "加值 / Isi ulang",
      text: "/加值"
    }
  },
  {
    id: "read_photo",
    titleZh: "讀取照片",
    titleId: "Baca Teks",
    subtitleZh: "重讀最新藥單圖片",
    subtitleId: "Baca foto terbaru",
    bgColor: "#FFF3E0",
    accentColor: "#FB8C00",
    icon: "photo",
    bounds: { x: 0, y: 421, width: 1250, height: 422 },
    action: {
      type: "message",
      label: "讀圖 / Baca Teks",
      text: "讀取文字"
    }
  },
  {
    id: "help",
    titleZh: "使用說明",
    titleId: "Bantuan",
    subtitleZh: "指令教學與常見問題",
    subtitleId: "Panduan perintah",
    bgColor: "#E8EAF6",
    accentColor: "#5C6BC0",
    icon: "help",
    bounds: { x: 1250, y: 421, width: 1250, height: 422 },
    action: {
      type: "message",
      label: "說明 / Bantuan",
      text: "/說明"
    }
  }
]

// 預設 selected=true 讓使用者初次開啟 1:1 對話時直接看到選單，降低探索成本。
export const buildDefaultRichMenu = (): RichMenuObject => ({
  size: { ...RICH_MENU_SIZE },
  selected: true,
  name: DEFAULT_RICH_MENU_NAME,
  chatBarText: DEFAULT_RICH_MENU_CHAT_BAR_TEXT,
  areas: RICH_MENU_TILES.map((tile) => ({
    bounds: { ...tile.bounds },
    action: { ...tile.action }
  }))
})

const isPositiveInteger = (value: number): boolean => Number.isInteger(value) && value > 0
const isNonNegativeInteger = (value: number): boolean => Number.isInteger(value) && value >= 0

const boundsOverlap = (a: RichMenuBounds, b: RichMenuBounds): boolean =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

// 驗證 Rich Menu payload 是否符合 LINE Messaging API 限制與幾何邊界，回傳錯誤訊息陣列（空陣列代表合法）。
export const validateRichMenu = (menu: RichMenuObject): string[] => {
  const errors: string[] = []
  const { size, name, chatBarText, areas } = menu

  if (
    !Number.isInteger(size.width) ||
    size.width < LINE_RICH_MENU_LIMITS.minWidth ||
    size.width > LINE_RICH_MENU_LIMITS.maxWidth
  ) {
    errors.push(
      `size.width 必須為 ${LINE_RICH_MENU_LIMITS.minWidth}..${LINE_RICH_MENU_LIMITS.maxWidth} 的整數，目前為 ${size.width}`
    )
  }

  if (!Number.isInteger(size.height) || size.height < LINE_RICH_MENU_LIMITS.minHeight) {
    errors.push(
      `size.height 必須為 >= ${LINE_RICH_MENU_LIMITS.minHeight} 的整數，目前為 ${size.height}`
    )
  }

  if (size.height > 0 && size.width / size.height < LINE_RICH_MENU_LIMITS.minAspectRatio) {
    errors.push(
      `寬高比 (width / height) 必須 >= ${LINE_RICH_MENU_LIMITS.minAspectRatio}，目前為 ${(size.width / size.height).toFixed(2)}`
    )
  }

  if (name.trim().length === 0) {
    errors.push("name 不可為空")
  } else if (name.length > LINE_RICH_MENU_LIMITS.maxNameLength) {
    errors.push(
      `name 長度不可超過 ${LINE_RICH_MENU_LIMITS.maxNameLength} 字元，目前為 ${name.length}`
    )
  }

  if (chatBarText.trim().length === 0) {
    errors.push("chatBarText 不可為空")
  } else if (chatBarText.length > LINE_RICH_MENU_LIMITS.maxChatBarTextLength) {
    errors.push(
      `chatBarText 長度不可超過 ${LINE_RICH_MENU_LIMITS.maxChatBarTextLength} 字元，目前為 ${chatBarText.length}`
    )
  }

  if (areas.length === 0 || areas.length > LINE_RICH_MENU_LIMITS.maxAreas) {
    errors.push(`areas 數量必須介於 1..${LINE_RICH_MENU_LIMITS.maxAreas}，目前為 ${areas.length}`)
  }

  for (let i = 0; i < areas.length; i++) {
    const area = areas[i]
    if (!area) continue
    const { bounds, action } = area
    const prefix = `areas[${i}]`

    if (!isNonNegativeInteger(bounds.x) || !isNonNegativeInteger(bounds.y)) {
      errors.push(`${prefix}.bounds 的 x 與 y 必須為非負整數`)
    }
    if (!isPositiveInteger(bounds.width) || !isPositiveInteger(bounds.height)) {
      errors.push(`${prefix}.bounds 的 width 與 height 必須為正整數`)
    }
    if (bounds.x + bounds.width > size.width || bounds.y + bounds.height > size.height) {
      errors.push(`${prefix}.bounds 超出選單尺寸 (${size.width}×${size.height})`)
    }

    if (action.text.trim().length === 0) {
      errors.push(`${prefix}.action.text 不可為空`)
    } else if (action.text.length > LINE_RICH_MENU_LIMITS.maxMessageTextLength) {
      errors.push(
        `${prefix}.action.text 長度不可超過 ${LINE_RICH_MENU_LIMITS.maxMessageTextLength} 字元，目前為 ${action.text.length}`
      )
    }

    if (action.label.trim().length === 0) {
      errors.push(`${prefix}.action.label 不可為空`)
    } else if (action.label.length > LINE_RICH_MENU_LIMITS.maxActionLabelLength) {
      errors.push(
        `${prefix}.action.label 長度不可超過 ${LINE_RICH_MENU_LIMITS.maxActionLabelLength} 字元，目前為 ${action.label.length}`
      )
    }

    for (let j = i + 1; j < areas.length; j++) {
      const other = areas[j]
      if (!other) continue
      if (boundsOverlap(bounds, other.bounds)) {
        errors.push(`areas[${i}] 與 areas[${j}] 的點擊區域重疊`)
      }
    }
  }

  return errors
}

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")

// 使用純幾何向量圖示而非 Emoji：避免在 headless Linux／CI 轉檔環境因缺彩色字型而顯示成方塊亂碼。
const renderIconSvg = (icon: RichMenuIconKind, cx: number, cy: number, color: string): string => {
  switch (icon) {
    case "usage":
      return [
        `<circle cx="${cx}" cy="${cy}" r="88" fill="#FFFFFF" fill-opacity="0.92" />`,
        `<rect x="${cx - 42}" y="${cy + 6}" width="20" height="36" rx="4" fill="${color}" />`,
        `<rect x="${cx - 10}" y="${cy - 18}" width="20" height="60" rx="4" fill="${color}" />`,
        `<rect x="${cx + 22}" y="${cy - 42}" width="20" height="84" rx="4" fill="${color}" />`
      ].join("\n")
    case "topup":
      return [
        `<circle cx="${cx}" cy="${cy}" r="88" fill="#FFFFFF" fill-opacity="0.92" />`,
        `<circle cx="${cx}" cy="${cy}" r="50" fill="none" stroke="${color}" stroke-width="12" />`,
        `<rect x="${cx - 26}" y="${cy - 7}" width="52" height="14" rx="7" fill="${color}" />`,
        `<rect x="${cx - 7}" y="${cy - 26}" width="14" height="52" rx="7" fill="${color}" />`
      ].join("\n")
    case "photo":
      return [
        `<circle cx="${cx}" cy="${cy}" r="88" fill="#FFFFFF" fill-opacity="0.92" />`,
        `<rect x="${cx - 48}" y="${cy - 32}" width="96" height="72" rx="12" fill="none" stroke="${color}" stroke-width="11" />`,
        `<path d="M${cx - 22} ${cy - 32} L${cx - 12} ${cy - 48} L${cx + 12} ${cy - 48} L${cx + 22} ${cy - 32}" fill="none" stroke="${color}" stroke-width="11" stroke-linejoin="round" />`,
        `<circle cx="${cx}" cy="${cy + 4}" r="20" fill="none" stroke="${color}" stroke-width="10" />`
      ].join("\n")
    case "help":
      return [
        `<circle cx="${cx}" cy="${cy}" r="88" fill="#FFFFFF" fill-opacity="0.92" />`,
        `<circle cx="${cx}" cy="${cy}" r="50" fill="none" stroke="${color}" stroke-width="11" />`,
        `<circle cx="${cx}" cy="${cy - 22}" r="8" fill="${color}" />`,
        `<rect x="${cx - 7}" y="${cy - 6}" width="14" height="36" rx="7" fill="${color}" />`
      ].join("\n")
  }
}

// 產出與 RICH_MENU_TILES 座標完全同步的雙語 SVG，可直接轉成 2500×843 PNG 上傳至 LINE。
export const buildRichMenuSvg = (
  tiles: readonly RichMenuTileSpec[] = RICH_MENU_TILES,
  size: RichMenuSize = RICH_MENU_SIZE
): string => {
  const fontFamily = "Noto Sans CJK TC, PingFang TC, Microsoft JhengHei, sans-serif"
  const tileMarkup = tiles
    .map((tile) => {
      const { x, y, width, height } = tile.bounds
      const pad = 20
      const cardX = x + pad
      const cardY = y + pad
      const cardW = width - pad * 2
      const cardH = height - pad * 2
      const iconCx = cardX + 160
      const iconCy = cardY + cardH / 2
      const textX = cardX + 290
      const pillWidth = Math.max(180, tile.action.text.length * 36 + 76)
      const pillX = cardX + cardW - pillWidth - 52
      const pillY = cardY + 46

      const clipId = `tile-clip-${escapeXml(tile.id)}`

      return [
        `<g data-tile-id="${escapeXml(tile.id)}">`,
        `  <defs><clipPath id="${clipId}"><rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="32" /></clipPath></defs>`,
        `  <rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="32" fill="${tile.bgColor}" />`,
        // 以 clipPath 裁切左側色條，讓它貼合圓角外框而不是突出直角。
        `  <rect x="${cardX}" y="${cardY}" width="24" height="${cardH}" fill="${tile.accentColor}" clip-path="url(#${clipId})" />`,
        `  <rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="32" fill="none" stroke="${tile.accentColor}" stroke-width="6" />`,
        renderIconSvg(tile.icon, iconCx, iconCy, tile.accentColor),
        `  <text x="${textX}" y="${cardY + 148}" font-family="${fontFamily}" font-size="82" font-weight="700" fill="#1F2937">${escapeXml(tile.titleZh)}</text>`,
        `  <text x="${textX}" y="${cardY + 236}" font-family="${fontFamily}" font-size="60" font-weight="600" fill="${tile.accentColor}">${escapeXml(tile.titleId)}</text>`,
        `  <text x="${textX}" y="${cardY + 308}" font-family="${fontFamily}" font-size="36" font-weight="400" fill="#4B5563">${escapeXml(tile.subtitleZh)}  /  ${escapeXml(tile.subtitleId)}</text>`,
        `  <rect x="${pillX}" y="${pillY}" width="${pillWidth}" height="64" rx="32" fill="#FFFFFF" stroke="${tile.accentColor}" stroke-width="3" />`,
        `  <text x="${pillX + pillWidth / 2}" y="${pillY + 44}" text-anchor="middle" font-family="${fontFamily}" font-size="32" font-weight="600" fill="${tile.accentColor}">${escapeXml(tile.action.text)}</text>`,
        `</g>`
      ].join("\n")
    })
    .join("\n")

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}" role="img" aria-label="Indo-TW Care Translate Rich Menu">`,
    `  <rect x="0" y="0" width="${size.width}" height="${size.height}" fill="#FFFFFF" />`,
    tileMarkup,
    `</svg>`
  ].join("\n")
}

export interface InspectedRichMenuImage {
  contentType: "image/png" | "image/jpeg"
  width: number
  height: number
  byteLength: number
}

export type ImageInspectionResult =
  { ok: true; image: InspectedRichMenuImage } | { ok: false; error: string }

const isPngHeader = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 24 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47 &&
  bytes[4] === 0x0d &&
  bytes[5] === 0x0a &&
  bytes[6] === 0x1a &&
  bytes[7] === 0x0a &&
  bytes[12] === 0x49 &&
  bytes[13] === 0x48 &&
  bytes[14] === 0x44 &&
  bytes[15] === 0x52

const isJpegHeader = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff

const isJpegSofMarker = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xc3) ||
  (marker >= 0xc5 && marker <= 0xc7) ||
  (marker >= 0xc9 && marker <= 0xcb) ||
  (marker >= 0xcd && marker <= 0xcf)

const parseJpegDimensions = (bytes: Uint8Array): RichMenuSize | null => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 2

  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1
    }
    if (offset >= bytes.byteLength) return null

    const marker = bytes[offset]
    offset += 1
    if (marker === undefined || marker === 0xd9 || marker === 0xda) return null
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue

    if (offset + 2 > bytes.byteLength) return null
    const segmentLength = view.getUint16(offset, false)
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return null

    if (isJpegSofMarker(marker)) {
      if (segmentLength < 7) return null
      const height = view.getUint16(offset + 3, false)
      const width = view.getUint16(offset + 5, false)
      if (width === 0 || height === 0) return null
      return { width, height }
    }

    offset += segmentLength
  }

  return null
}

// 用標準 Uint8Array 與 DataView 檢查檔頭魔數、檔案大小與像素尺寸，避免只靠副檔名就上傳到 LINE API。
// 上傳前擋下錯誤圖片可避免在 LINE 建立半殘的無圖選單，也讓本函式能在 Workers/測試環境直接執行。
export const inspectRichMenuImage = (
  bytes: Uint8Array,
  expectedSize: RichMenuSize = RICH_MENU_SIZE
): ImageInspectionResult => {
  if (bytes.byteLength === 0) {
    return { ok: false, error: "圖片檔案是空的" }
  }

  if (bytes.byteLength > LINE_RICH_MENU_LIMITS.maxImageBytes) {
    return {
      ok: false,
      error: `圖片檔案超過 LINE 上限 1 MB（目前 ${(bytes.byteLength / 1024).toFixed(1)} KB）`
    }
  }

  if (isPngHeader(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = view.getUint32(16, false)
    const height = view.getUint32(20, false)
    if (width !== expectedSize.width || height !== expectedSize.height) {
      return {
        ok: false,
        error: `PNG 尺寸不符：需要 ${expectedSize.width}×${expectedSize.height}，實際為 ${width}×${height}`
      }
    }
    return {
      ok: true,
      image: { contentType: "image/png", width, height, byteLength: bytes.byteLength }
    }
  }

  if (isJpegHeader(bytes)) {
    const dims = parseJpegDimensions(bytes)
    if (!dims) {
      return { ok: false, error: "無法從 JPEG 檔頭解析寬高資訊" }
    }
    if (dims.width !== expectedSize.width || dims.height !== expectedSize.height) {
      return {
        ok: false,
        error: `JPEG 尺寸不符：需要 ${expectedSize.width}×${expectedSize.height}，實際為 ${dims.width}×${dims.height}`
      }
    }
    return {
      ok: true,
      image: {
        contentType: "image/jpeg",
        width: dims.width,
        height: dims.height,
        byteLength: bytes.byteLength
      }
    }
  }

  return { ok: false, error: "僅支援 PNG 或 JPEG 格式（LINE Rich Menu 不接受 SVG）" }
}

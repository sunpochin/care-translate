// 檔案用途：從 LINE Messaging API 下載使用者傳來的語音／照片原始內容，轉成 base64 給模型辨識。
// 所在層：src/line，是 LINE 平台的薄轉接層；只負責「安全地把檔案拿回來」，不做任何照護判斷。
// 主要關聯：由 src/webhook/audioHandler.ts 與 src/webhook/photoHandler.ts 呼叫；
//           回傳 null 時 handler 會回覆既有的「無法取得語音／照片」提示，時間預算見 TECHNICAL.md「外部呼叫逾時與資源上限預算」。

import { safeLog } from "../privacy/logGuard"

const LINE_CONTENT_ENDPOINT = "https://api-data.line.me/v2/bot/message"
const CHUNK_SIZE = 8192

// 下載逾時：背景處理整條流程只有 Cloudflare waitUntil 約 30 秒可用，
// 取檔卡住會把後面模型呼叫與 LINE 回覆的時間全部吃掉，所以寧可早點放棄、回覆「無法取得」。
export const CONTENT_FETCH_TIMEOUT_MS = 10_000
// 大小上限：Gemini inline_data 整個請求上限約 20 MB，base64 會膨脹約 4/3，
// 10 MB 原檔 ≈ 13.4 MB base64，仍留有 prompt 空間；同時避免把 Worker 128 MB 記憶體吃光。
// 60 秒語音（見 MAX_AUDIO_DURATION_MS）與一般手機照片都遠低於此值，正常使用不會被擋。
export const MAX_CONTENT_BYTES = 10 * 1024 * 1024

export interface AudioContent {
  base64Data: string
  mimeType: string
}

export interface PhotoContent {
  base64Data: string
  mimeType: string
}

// 用自訂錯誤區分「太大」與一般失敗，讓 log 能分辨原因；對使用者仍統一回 null，
// 因為 handler 已經有對應的友善提示，不需要為此新增一條使用者訊息路徑。
class ContentTooLargeError extends Error {
  constructor() {
    super("LINE content exceeds size limit")
    this.name = "ContentTooLargeError"
  }
}

const arrayBufferToBase64 = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binary)
}

const normalizeAudioMimeType = (contentType: string | null): string => {
  if (!contentType) return "audio/aac"
  if (contentType.includes("m4a")) return "audio/aac"
  return contentType.split(";")[0]!.trim()
}

const normalizePhotoMimeType = (contentType: string | null): string =>
  contentType?.split(";")[0]?.trim() || "image/jpeg"

// 邊讀邊數位元組：Content-Length 可能缺席（chunked）或不可信，只看標頭擋不住超大檔；
// 一旦超過上限就立刻 cancel，避免先把整個檔案讀進記憶體才發現太大。
const readBodyWithLimit = async (response: Response, maxBytes: number): Promise<ArrayBuffer> => {
  const body = response.body
  if (!body) {
    // 沒有串流可讀時（例如測試替身或特殊 runtime）退回一次讀完，但仍要檢查大小再交給模型。
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) throw new ContentTooLargeError()
    return buffer
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      // cancel 失敗不影響結果（本來就要放棄這個檔案），吞掉避免蓋掉真正的錯誤原因。
      await reader.cancel().catch(() => undefined)
      throw new ContentTooLargeError()
    }
    chunks.push(value)
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged.buffer
}

const fetchLineContent = async (
  messageId: string,
  channelAccessToken: string,
  logPrefix: "audio" | "photo",
  normalizeMimeType: (contentType: string | null) => string
): Promise<{ base64Data: string; mimeType: string } | null> => {
  const controller = new AbortController()
  // 計時器要涵蓋「讀 body」階段，不能只包 fetch()：LINE 可能很快回標頭卻慢慢吐內容。
  const timeout = setTimeout(() => controller.abort(), CONTENT_FETCH_TIMEOUT_MS)

  try {
    const response = await fetch(`${LINE_CONTENT_ENDPOINT}/${messageId}/content`, {
      headers: { Authorization: `Bearer ${channelAccessToken}` },
      signal: controller.signal
    })

    if (!response.ok) {
      safeLog({ type: `${logPrefix}_content_fetch_error`, status: response.status })
      return null
    }

    // 標頭已宣告超過上限就不必開始下載，省下頻寬與等待時間。
    const declaredLength = Number(response.headers.get("content-length"))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_CONTENT_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new ContentTooLargeError()
    }

    const arrayBuffer = await readBodyWithLimit(response, MAX_CONTENT_BYTES)
    return {
      base64Data: arrayBufferToBase64(arrayBuffer),
      mimeType: normalizeMimeType(response.headers.get("content-type"))
    }
  } catch (error) {
    // 只記錯誤類別，不記 messageId 或內容，維持 logGuard 的隱私邊界。
    if (error instanceof ContentTooLargeError) {
      safeLog({ type: `${logPrefix}_content_too_large` })
    } else if (controller.signal.aborted) {
      safeLog({ type: `${logPrefix}_content_fetch_timeout` })
    } else {
      safeLog({ type: `${logPrefix}_content_fetch_failed` })
    }
    return null
  } finally {
    clearTimeout(timeout)
  }
}

export const fetchAudioContent = (
  messageId: string,
  channelAccessToken: string
): Promise<AudioContent | null> =>
  fetchLineContent(messageId, channelAccessToken, "audio", normalizeAudioMimeType)

export const fetchPhotoContent = (
  messageId: string,
  channelAccessToken: string
): Promise<PhotoContent | null> =>
  fetchLineContent(messageId, channelAccessToken, "photo", normalizePhotoMimeType)

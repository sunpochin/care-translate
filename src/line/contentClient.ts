import { safeLog } from "../privacy/logGuard"

const LINE_CONTENT_ENDPOINT = "https://api-data.line.me/v2/bot/message"
const CHUNK_SIZE = 8192

export interface AudioContent {
  base64Data: string
  mimeType: string
}

const arrayBufferToBase64 = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binary)
}

const normalizeMimeType = (contentType: string | null): string => {
  if (!contentType) return "audio/aac"
  if (contentType.includes("m4a")) return "audio/aac"
  return contentType.split(";")[0]!.trim()
}

export const fetchAudioContent = async (
  messageId: string,
  channelAccessToken: string
): Promise<AudioContent | null> => {
  try {
    const response = await fetch(`${LINE_CONTENT_ENDPOINT}/${messageId}/content`, {
      headers: { Authorization: `Bearer ${channelAccessToken}` }
    })

    if (!response.ok) {
      safeLog({ type: "audio_content_fetch_error", status: response.status })
      return null
    }

    const arrayBuffer = await response.arrayBuffer()
    return {
      base64Data: arrayBufferToBase64(arrayBuffer),
      mimeType: normalizeMimeType(response.headers.get("content-type"))
    }
  } catch {
    safeLog({ type: "audio_content_fetch_failed" })
    return null
  }
}

export interface PhotoContent {
  base64Data: string
  mimeType: string
}

export const fetchPhotoContent = async (
  messageId: string,
  channelAccessToken: string
): Promise<PhotoContent | null> => {
  try {
    const response = await fetch(`${LINE_CONTENT_ENDPOINT}/${messageId}/content`, {
      headers: { Authorization: `Bearer ${channelAccessToken}` }
    })

    if (!response.ok) {
      safeLog({ type: "photo_content_fetch_error", status: response.status })
      return null
    }

    const arrayBuffer = await response.arrayBuffer()
    return {
      base64Data: arrayBufferToBase64(arrayBuffer),
      mimeType: response.headers.get("content-type")?.split(";")[0]?.trim() ?? "image/jpeg"
    }
  } catch {
    safeLog({ type: "photo_content_fetch_failed" })
    return null
  }
}

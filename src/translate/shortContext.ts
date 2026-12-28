// 檔案用途：管理極短窗對話上下文（僅存 Cloudflare KV、3 分鐘 TTL），幫助解析碎片化訊息的指涉。
// 所在層：src/translate，供文字翻譯流程讀寫近期短句配對，並提供型別給 prompt 與 provider 契約共用。
// 主要關聯：開關由 src/config/env.ts 的 isShortContextEnabled 控制；由 src/webhook/textHandler.ts 呼叫，
// 絕不碰 D1、絕不將原文或上下文寫入 log（符合 src/privacy/logGuard.ts）。

import { isShortContextEnabled, type Env } from "../config/env"
import { safeLog } from "../privacy/logGuard"

export interface ShortContextEntry {
  source: string
  translation: string
}

// 與 recent_image:<chatKey> 沿用相同的鍵名慣例，避免不同功能的 KV 鍵碰撞。
export const SHORT_CONTEXT_KEY_PREFIX = "short_context:"
// Cloudflare KV 最小 TTL 為 60 秒；3 分鐘足以銜接連續補充訊息，同時避免舊話題殘留干擾新對話。
export const SHORT_CONTEXT_TTL_SECONDS = 180
// 只保留最近 3 則短句配對，控制 prompt token 成本並避免歷史內容過長干擾最新句子。
export const SHORT_CONTEXT_MAX_ENTRIES = 3
// prompt 要求醫院／科別／路名中印並列，譯文可能膨脹 3～5 倍；500 字上限可避免誤丟正常短句，同時擋掉大段文件貼文。
export const SHORT_CONTEXT_MAX_ITEM_CHARS = 500

const buildContextKey = (chatKey: string): string => `${SHORT_CONTEXT_KEY_PREFIX}${chatKey}`

const normalizeEntry = (entry: ShortContextEntry): ShortContextEntry | null => {
  const source = entry.source.trim()
  const translation = entry.translation.trim()
  if (!source || !translation) return null
  if (
    source.length > SHORT_CONTEXT_MAX_ITEM_CHARS ||
    translation.length > SHORT_CONTEXT_MAX_ITEM_CHARS
  ) {
    // 超長訊息不截斷（避免把劑量或時間切半造成錯誤指涉），改為直接不收入短窗上下文。
    return null
  }
  return { source, translation }
}

const parseStoredEntry = (value: unknown): ShortContextEntry | null => {
  if (typeof value !== "object" || value === null) return null
  if (!("source" in value) || !("translation" in value)) return null
  if (typeof value.source !== "string" || typeof value.translation !== "string") return null
  return normalizeEntry({ source: value.source, translation: value.translation })
}

const parseStoredEntries = (raw: string): ShortContextEntry[] => {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) return []

  const entries: ShortContextEntry[] = []
  for (const item of parsed) {
    const entry = parseStoredEntry(item)
    if (entry) entries.push(entry)
  }
  return entries.slice(-SHORT_CONTEXT_MAX_ENTRIES)
}

export const readShortContext = async (
  chatKey: string | undefined,
  env: Env
): Promise<ShortContextEntry[]> => {
  // 防禦性再檢查一次開關與 binding：任何呼叫端漏擋時都不應誤碰 KV 或丟出例外。
  if (!isShortContextEnabled(env) || !chatKey || !env.BOT_KV) return []

  try {
    const raw = await env.BOT_KV.get(buildContextKey(chatKey))
    if (!raw) return []
    return parseStoredEntries(raw)
  } catch {
    // 只記事件代碼，不記錄 chatKey、原文、KV 內容或錯誤訊息，確保符合 logGuard 隱私邊界。
    safeLog({ type: "short_context_read_failed" })
    return []
  }
}

export const appendShortContext = async (
  chatKey: string | undefined,
  previous: readonly ShortContextEntry[],
  entry: ShortContextEntry,
  env: Env
): Promise<void> => {
  if (!isShortContextEnabled(env) || !chatKey || !env.BOT_KV) return

  const normalized = normalizeEntry(entry)
  if (!normalized) return

  // 沿用本次翻譯前已讀出的 previous，省下一次 KV read；KV 本身非強一致，重讀也無法消除並發覆蓋。
  const next = [...previous, normalized].slice(-SHORT_CONTEXT_MAX_ENTRIES)

  try {
    await env.BOT_KV.put(buildContextKey(chatKey), JSON.stringify(next), {
      expirationTtl: SHORT_CONTEXT_TTL_SECONDS
    })
  } catch {
    // KV 寫入失敗不得影響已送出的回覆或已完成的扣量，也不觸發告警。
    safeLog({ type: "short_context_write_failed" })
  }
}

// 檔案用途：組裝用量、訂閱、說明、常用短句快捷選單、群組新手引導、加值、管理者後台統計與藥袋／回診單照片辨識的 LINE Flex Message 卡片，所有使用者可見文字皆中印雙語並列。
// 所在層：src/line，純資料組裝（Record<string, unknown> 泡泡結構），不呼叫任何外部 API。
// 主要關聯：被 src/webhook/textCommands.ts、src/webhook/groupJoinHandler.ts 與 src/webhook/photoHandler.ts 呼叫，資料分別來自 src/auth/quota.ts、src/db/ledger.ts、src/db/products.ts、src/db/adminStats.ts、src/billing/topUpCap.ts、src/translate/commonPhrases.ts、src/translate/photoGuard.ts 與 src/translate/safetyGuard.ts。

import { DAILY_LIMIT_UNITS, FREE_MONTHLY_LIMIT_UNITS, type QuotaCheckResult } from "../auth/quota"
import type { RecentUsageEvent } from "../db/ledger"
import type { PrepaidProduct } from "../db/products"
import { type AdminStats, maskTenantId, tenantKindLabel } from "../db/adminStats"
import { MONTHLY_TOP_UP_CAP_TWD } from "../billing/topUpCap"
import {
  PHOTO_RAW_HEADER,
  type PhotoNumberMismatchSection,
  extractMedicationHighlights,
  extractPhotoSections,
  isUnclearPhotoResult
} from "../translate/photoGuard"
import { URGENT_WARNING } from "../translate/safetyGuard"
import { getCommonPhraseMenuGroups, type CommonPhrase } from "../translate/commonPhrases"

// LINE Flex button action.label 官方上限為 40 字元；carousel 官方上限 50 KB，保守壓在 30,000 UTF-8 bytes 留足餘裕。
export const COMMON_PHRASES_FLEX_MAX_LABEL_LENGTH = 40
export const COMMON_PHRASES_FLEX_MAX_PAYLOAD_BYTES = 30_000

// LINE Flex 欄位安全上限：寧可提早退回純文字保留完整藥袋內容，也不要截斷關鍵劑量或觸發 API 400。
export const PHOTO_FLEX_MAX_ALT_TEXT_LENGTH = 400
export const PHOTO_FLEX_MAX_SECTION_LENGTH = 1500
export const PHOTO_FLEX_MAX_TOTAL_TEXT_LENGTH = 2500
// LINE 單則 Flex bubble 官方上限為 30 KB，保守壓在 20,000 UTF-8 bytes 留足外層 JSON 餘裕。
export const PHOTO_FLEX_MAX_PAYLOAD_BYTES = 20_000

export interface PhotoFlexMessage {
  altText: string
  contents: Record<string, unknown>
}

export interface BuildPhotoFlexOptions {
  // Gemini 原始輸出，用來判斷模糊重拍提示，避免把「無法辨識」包成正式卡片。
  rawText: string
  // 經 applyPhotoGuard 處理後的文字，確保摘要數字不一致時不會把舊數字印在卡片上。
  guardedText: string
  numberMismatch?: boolean
  mismatchedSections?: PhotoNumberMismatchSection[]
  // 危險訊號必須依模型原始辨識文字判斷後再傳入。
  hasDangerSignal?: boolean
  emergencyContact?: string
}

const MESSAGE_TYPE_LABEL: Record<RecentUsageEvent["messageType"], string> = {
  text: "文字 / Teks",
  audio: "語音 / Suara",
  photo: "照片 / Foto"
}

// 只取到日期，不含時分，避免手機小螢幕上一行放不下卡片寬度。
const formatUsageDate = (createdAt: string): string => createdAt.slice(0, 10)

// 建立用量查詢的 Flex Message 泡泡卡片
export const buildUsageFlexContainer = (
  quota: QuotaCheckResult,
  recentUsage: RecentUsageEvent[] = []
): Record<string, unknown> => {
  const percentage = Math.min(Math.round((quota.usedCount / quota.limit) * 100), 100)
  // premium 是訂閱權益寫進 tenants.tier 的值（src/db/entitlements.ts），pro 是白名單／無限額度租戶的既有值；
  // 兩者對使用者而言都是「專業版」，差別只在後台怎麼來的，不需要讓看護在卡片上分辨。
  const tierName =
    quota.tier === "pro" || quota.tier === "premium" ? "專業版方案 (Pro)" : "免費版方案 (Free)"
  // 只在真的有方案時顯示到期日：免費版租戶看到「有效至」只會困惑，
  // 而手動塞進權益帳本卻沒同步 tier 的資料也不該在這裡被當成已開通（額度其實沒生效）。
  const entitlementEndsOn =
    quota.tier !== "free" && quota.entitlementEndsAt
      ? quota.entitlementEndsAt.slice(0, 10)
      : undefined
  const progressColor = percentage >= 90 ? "#E53935" : percentage >= 70 ? "#FB8C00" : "#43A047"

  return {
    type: "bubble",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#1E88E5",
      contents: [
        {
          type: "text",
          text: "📊 翻譯用量狀態 / Status",
          weight: "bold",
          size: "lg",
          color: "#FFFFFF"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: [
        {
          type: "box",
          layout: "horizontal",
          contents: [
            {
              type: "text",
              text: "目前方案",
              size: "sm",
              color: "#888888",
              flex: 1
            },
            {
              type: "text",
              text: tierName,
              size: "sm",
              weight: "bold",
              color: "#333333",
              align: "end",
              flex: 2
            }
          ]
        },
        ...(entitlementEndsOn
          ? [
              {
                type: "box",
                layout: "horizontal",
                contents: [
                  {
                    type: "text",
                    text: "方案有效至",
                    size: "sm",
                    color: "#888888",
                    flex: 1
                  },
                  {
                    type: "text",
                    text: `${entitlementEndsOn} / Aktif s.d.`,
                    size: "sm",
                    weight: "bold",
                    color: "#333333",
                    align: "end",
                    flex: 2
                  }
                ]
              }
            ]
          : []),
        {
          type: "box",
          layout: "horizontal",
          contents: [
            {
              type: "text",
              text: "本月已用句數",
              size: "sm",
              color: "#888888",
              flex: 1
            },
            {
              type: "text",
              text: `${quota.usedCount} / ${quota.limit} 句`,
              size: "sm",
              weight: "bold",
              color: "#111111",
              align: "end",
              flex: 2
            }
          ]
        },
        {
          type: "box",
          layout: "horizontal",
          contents: [
            {
              // quota.availableUnits 是 wallets.available_units，免費額度與已加值 units 同一欄位加總算出，
              // 不是「只有加值才有的餘額」；標成「剩餘可用額度」才不會讓沒加值過的人誤以為自己買過用量包。
              type: "text",
              text: "剩餘可用額度",
              size: "sm",
              color: "#888888",
              flex: 1
            },
            {
              type: "text",
              text: `${quota.availableUnits} units`,
              size: "sm",
              weight: "bold",
              color: "#111111",
              align: "end",
              flex: 2
            }
          ]
        },
        ...(quota.dailyUsedUnits !== undefined
          ? [
              {
                type: "box",
                layout: "horizontal",
                contents: [
                  {
                    type: "text",
                    text: "今日剩餘 / Sisa hari ini",
                    size: "sm",
                    color: "#888888",
                    flex: 1
                  },
                  {
                    type: "text",
                    text: `${Math.max(DAILY_LIMIT_UNITS - quota.dailyUsedUnits, 0)} units`,
                    size: "sm",
                    weight: "bold",
                    color: "#111111",
                    align: "end",
                    flex: 2
                  }
                ]
              }
            ]
          : []),
        {
          type: "box",
          layout: "vertical",
          margin: "md",
          contents: [
            {
              type: "text",
              text: `使用率 ${percentage}%`,
              size: "xs",
              color: "#666666"
            },
            {
              type: "box",
              layout: "vertical",
              backgroundColor: "#E0E0E0",
              height: "8px",
              cornerRadius: "4px",
              margin: "xs",
              contents: [
                {
                  type: "box",
                  layout: "vertical",
                  backgroundColor: progressColor,
                  width: `${percentage}%`,
                  height: "8px",
                  cornerRadius: "4px",
                  contents: []
                }
              ]
            }
          ]
        },
        {
          type: "text",
          text: "提示：額度將於每月 1 日自動歸零重置。\nNote: Kuota akan diperbarui setiap tanggal 1.",
          size: "xs",
          color: "#999999",
          wrap: true,
          margin: "md"
        },
        ...(recentUsage.length > 0
          ? [
              {
                type: "box",
                layout: "vertical",
                margin: "md",
                spacing: "xs",
                contents: [
                  {
                    type: "text",
                    text: "最近扣量 / Riwayat terbaru",
                    size: "xs",
                    weight: "bold",
                    color: "#666666"
                  },
                  ...recentUsage.map((event) => ({
                    type: "box",
                    layout: "horizontal",
                    contents: [
                      {
                        type: "text",
                        text: `${formatUsageDate(event.createdAt)} ${MESSAGE_TYPE_LABEL[event.messageType]}`,
                        size: "xs",
                        color: "#888888",
                        flex: 3
                      },
                      {
                        type: "text",
                        text: `-${event.units} units`,
                        size: "xs",
                        color: "#888888",
                        align: "end",
                        flex: 1
                      }
                    ]
                  }))
                ]
              }
            ]
          : [])
      ]
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#1E88E5",
          action: {
            type: "message",
            label: "加值 / Isi ulang",
            text: "/加值"
          }
        }
      ]
    }
  }
}

// 建立訂閱方案比較的 Flex Message 泡泡卡片
export const buildSubscribeFlexContainer = (): Record<string, unknown> => {
  return {
    type: "bubble",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#43A047",
      contents: [
        {
          type: "text",
          text: "💎 訂閱方案比較 / Langganan",
          weight: "bold",
          size: "lg",
          color: "#FFFFFF"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "lg",
      contents: [
        {
          type: "box",
          layout: "vertical",
          backgroundColor: "#F5F5F5",
          paddingAll: "md",
          cornerRadius: "md",
          contents: [
            {
              type: "text",
              text: "免費版 Free Plan（推廣期加碼 / Promosi）",
              weight: "bold",
              size: "md",
              color: "#333333"
            },
            {
              type: "text",
              text: "NT$ 0 / 月",
              size: "sm",
              color: "#666666",
              margin: "xs"
            },
            {
              type: "text",
              text: "• 推廣期每月 300 units 免費額度\n• Masa promosi: 300 unit/bulan\n• 中印雙向文字與語音翻譯",
              size: "xs",
              color: "#666666",
              wrap: true,
              margin: "sm"
            }
          ]
        },
        {
          type: "box",
          layout: "vertical",
          backgroundColor: "#E8F5E9",
          paddingAll: "md",
          cornerRadius: "md",
          contents: [
            {
              type: "text",
              text: "專業版 Pro Plan ⭐ 推薦",
              weight: "bold",
              size: "md",
              color: "#2E7D32"
            },
            {
              type: "text",
              text: "NT$ 50 / 月",
              size: "sm",
              weight: "bold",
              color: "#1B5E20",
              margin: "xs"
            },
            {
              type: "text",
              text: "• 每月 1,000 句高額度翻譯\n• 支援照片/藥單辨識 (OCR)\n• 專屬客服與緊急聯絡提醒",
              size: "xs",
              color: "#2E7D32",
              wrap: true,
              margin: "sm"
            }
          ]
        }
      ]
    },
    footer: {
      type: "box",
      layout: "vertical",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#43A047",
          action: {
            type: "message",
            label: "線上立即訂閱 NT$50/月",
            text: "/線上付款"
          }
        }
      ]
    }
  }
}

// 建立指令與使用說明的 Flex Message 卡片
export const buildHelpFlexContainer = (): Record<string, unknown> => {
  return {
    type: "bubble",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#5C6BC0",
      contents: [
        {
          type: "text",
          text: "ℹ️ 系統指令說明 / Bantuan",
          weight: "bold",
          size: "lg",
          color: "#FFFFFF"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: [
        {
          type: "text",
          text: "您可以在聊天室直接傳送以下指令：",
          size: "xs",
          color: "#666666"
        },
        {
          type: "box",
          layout: "vertical",
          backgroundColor: "#FAFAFA",
          paddingAll: "sm",
          cornerRadius: "sm",
          spacing: "xs",
          contents: [
            {
              type: "text",
              text: "• /用量 (kuota) ：查詢剩餘翻譯句數",
              size: "xs",
              weight: "bold",
              color: "#333333"
            },
            {
              type: "text",
              text: "• /常用語 (kalimat) ：免費常用照護短句快捷選單",
              size: "xs",
              weight: "bold",
              color: "#333333"
            },
            {
              type: "text",
              text: "• /訂閱 (langganan) ：檢視與升級付費方案",
              size: "xs",
              weight: "bold",
              color: "#333333"
            },
            {
              type: "text",
              text: "• /加值 (isi ulang) ：購買預付用量包",
              size: "xs",
              weight: "bold",
              color: "#333333"
            },
            {
              type: "text",
              text: "• /說明 (bantuan) ：顯示此說明選單",
              size: "xs",
              weight: "bold",
              color: "#333333"
            }
          ]
        },
        {
          type: "text",
          text: "💡 直接傳送繁體中文或印尼文文字、語音訊息，Bot 將自動為您雙向翻譯！",
          size: "xs",
          color: "#5C6BC0",
          wrap: true,
          margin: "sm"
        }
      ]
    }
  }
}

// 按鈕顯示文字僅將印尼文句首轉成大寫提升閱讀性，實際送出的 action.text 仍維持 phrase.source 原文，
// 確保點擊按鈕送回 webhook 時百分之百命中本地短句表。
const formatQuickPhraseLabel = (phrase: CommonPhrase): string => {
  const display =
    phrase.mode === "id"
      ? phrase.source.replace(/^[a-z]/, (char) => char.toUpperCase())
      : phrase.source
  return display.length > COMMON_PHRASES_FLEX_MAX_LABEL_LENGTH
    ? `${display.slice(0, COMMON_PHRASES_FLEX_MAX_LABEL_LENGTH - 1)}…`
    : display
}

const buildQuickPhraseButton = (phrase: CommonPhrase): Record<string, unknown> => ({
  type: "button",
  style: "secondary",
  height: "sm",
  action: {
    type: "message",
    label: formatQuickPhraseLabel(phrase),
    text: phrase.source
  }
})

// 建立 /常用語（/kalimat）4 頁雙語互動快捷 Carousel；直接由 COMMON_PHRASES 標記 quickMenu 的詞條產生，
// 讓看護與家屬不需背誦或手動打字，點一下按鈕即可送出短句並 0 unit 本地秒回翻譯。
export const buildCommonPhrasesFlexContainer = (): Record<string, unknown> => {
  const groups = getCommonPhraseMenuGroups()
  const contents = groups.map((group) => ({
    type: "bubble",
    size: "kilo",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: group.headerColor,
      paddingAll: "md",
      contents: [
        {
          type: "text",
          text: group.titleZh,
          weight: "bold",
          size: "md",
          color: "#FFFFFF"
        },
        {
          type: "text",
          text: group.titleId,
          size: "xs",
          color: "#F0F4F8"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      paddingAll: "md",
      contents: [
        {
          type: "text",
          text: "🇹🇼 中文傳給看護",
          size: "xs",
          weight: "bold",
          color: "#555555"
        },
        ...group.zhPhrases.map(buildQuickPhraseButton),
        {
          type: "text",
          text: "🇮🇩 印尼文傳給雇主",
          size: "xs",
          weight: "bold",
          color: "#555555",
          margin: "sm"
        },
        ...group.idPhrases.map(buildQuickPhraseButton)
      ]
    },
    footer: {
      type: "box",
      layout: "vertical",
      paddingAll: "sm",
      backgroundColor: "#FAFAFA",
      contents: [
        {
          type: "text",
          text: "點按鈕免費秒翻（0 units）/ Ketuk untuk terjemahan gratis instan",
          size: "xxs",
          color: "#666666",
          wrap: true,
          align: "center"
        }
      ]
    }
  }))

  return {
    type: "carousel",
    contents
  }
}

// 建立群組首次拉入 bot（join 事件）的雙語新手引導卡片。
// 刻意不寫推廣期或額度數字（與 GROUP_ONLY_HINT_MESSAGE 一致），未來調整免費額度時不必回頭改歡迎卡文案；
// 底部按鈕只引用既有的 /說明 與 /用量，確保本功能獨立於其他選單功能運作。
export const buildGroupJoinWelcomeFlexContainer = (): Record<string, unknown> => {
  return {
    type: "bubble",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#00897B",
      paddingAll: "md",
      contents: [
        {
          type: "text",
          text: "👋 歡迎加入好溝通翻譯",
          weight: "bold",
          size: "lg",
          color: "#FFFFFF",
          wrap: true
        },
        {
          type: "text",
          text: "Selamat Datang",
          size: "sm",
          color: "#E0F2F1"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: [
        {
          type: "box",
          layout: "vertical",
          spacing: "xs",
          contents: [
            {
              type: "text",
              text: "💬 文字與語音 / Teks & Suara",
              weight: "bold",
              size: "sm",
              color: "#00695C"
            },
            {
              type: "text",
              text: "直接傳繁體中文或印尼文即可自動雙向翻譯（語音最長 60 秒）。\nKirim pesan teks atau suara Mandarin/Indonesia untuk terjemahan otomatis (suara maks. 60 detik).",
              size: "xs",
              color: "#444444",
              wrap: true
            }
          ]
        },
        {
          type: "box",
          layout: "vertical",
          spacing: "xs",
          contents: [
            {
              type: "text",
              text: "📷 藥袋與照片 / Foto Resep & Catatan",
              weight: "bold",
              size: "sm",
              color: "#00695C"
            },
            {
              type: "text",
              text: '傳送照片後點「讀取文字 / Baca Teks」即可辨識翻譯。\nKirim foto lalu ketuk "Baca Teks" untuk membaca dan menerjemahkan.',
              size: "xs",
              color: "#444444",
              wrap: true
            }
          ]
        },
        {
          type: "box",
          layout: "vertical",
          spacing: "xs",
          contents: [
            {
              type: "text",
              text: "ℹ️ 指令與用量 / Perintah & Kuota",
              weight: "bold",
              size: "sm",
              color: "#00695C"
            },
            {
              type: "text",
              text: "隨時點下方按鈕看使用說明或查詢額度。\nKetuk tombol di bawah kapan saja untuk melihat bantuan atau cek kuota.",
              size: "xs",
              color: "#444444",
              wrap: true
            }
          ]
        }
      ]
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#00897B",
          height: "sm",
          action: {
            type: "message",
            label: "使用說明 / Bantuan",
            text: "/說明"
          }
        },
        {
          type: "button",
          style: "secondary",
          height: "sm",
          action: {
            type: "message",
            label: "查詢用量 / Cek Kuota",
            text: "/用量"
          }
        }
      ]
    }
  }
}

// 建立加值用量包選購的 Flex Message 泡泡卡片；金額與 units 直接來自伺服器端目錄，不在這裡自行計算或硬編。
// checkoutUrl 傳 null 代表「只開價目、不開付款」：藍新特店審核通過前，讓使用者先看到之後的價格，
// 但卡片上完全沒有付款按鈕。刻意用同一個 builder 而不是另寫一張卡，價目與付款版才不會各自漂移。
export const buildTopUpFlexContainer = (
  products: PrepaidProduct[],
  checkoutUrl: string | null
): Record<string, unknown> => {
  const priceListOnly = checkoutUrl === null
  const packRows =
    products.length > 0
      ? products.map((product) => ({
          type: "box",
          layout: "vertical",
          backgroundColor: "#F5F5F5",
          paddingAll: "md",
          cornerRadius: "md",
          margin: "sm",
          contents: [
            {
              type: "text",
              text: product.name,
              weight: "bold",
              size: "md",
              color: "#333333"
            },
            {
              type: "text",
              text: `NT$${product.amount} ・ ${product.units} units`,
              size: "sm",
              weight: "bold",
              color: "#1E88E5",
              margin: "xs"
            }
          ]
        }))
      : [
          {
            type: "text",
            text: "目前沒有可購買的用量包，請稍後再試。\nSaat ini tidak ada paket yang tersedia, silakan coba lagi nanti.",
            size: "xs",
            color: "#999999",
            wrap: true
          }
        ]

  return {
    type: "bubble",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#1E88E5",
      contents: [
        {
          type: "text",
          text: priceListOnly
            ? "💰 用量包價格 / Harga Paket Kuota"
            : "💰 加值用量 / Isi Ulang Kuota",
          weight: "bold",
          size: "lg",
          color: "#FFFFFF"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        ...(priceListOnly
          ? [
              {
                type: "text",
                text: `🎁 推廣期免費使用中（每月 ${FREE_MONTHLY_LIMIT_UNITS} units），現在不需要付費。以下是付款開放後的預付用量包價格，沒有自動續訂：`,
                size: "xs",
                color: "#666666",
                wrap: true
              },
              {
                type: "text",
                text: `🎁 Masa promosi gratis (${FREE_MONTHLY_LIMIT_UNITS} unit per bulan), saat ini tidak perlu membayar. Berikut harga paket kuota prabayar setelah pembayaran dibuka, tanpa perpanjangan otomatis:`,
                size: "xs",
                color: "#666666",
                wrap: true
              }
            ]
          : [
              {
                type: "text",
                text: "預付用量包，沒有自動續訂，付款金額與 units 如下：",
                size: "xs",
                color: "#666666",
                wrap: true
              },
              {
                type: "text",
                text: "Paket kuota prabayar, tanpa perpanjangan otomatis.",
                size: "xs",
                color: "#666666",
                wrap: true
              }
            ]),
        ...packRows,
        // 月加值上限寫在卡片上（Issue #117）：付款前就先知道規則，不用等到結帳頁或被擋下才發現。
        // 價目卡與付款卡共用這一行，因為上限是付款開放後一定會生效的規則，推廣期先看到也不會誤導。
        {
          type: "text",
          text: `每戶每月加值上限 NT$${MONTHLY_TOP_UP_CAP_TWD}（台北時間每月 1 日重新計算）。\nBatas isi ulang NT$${MONTHLY_TOP_UP_CAP_TWD} per bulan per akun (dihitung ulang setiap tanggal 1, waktu Taipei).`,
          size: "xs",
          color: "#666666",
          wrap: true,
          margin: "md"
        }
      ]
    },
    footer: priceListOnly
      ? {
          type: "box",
          layout: "vertical",
          contents: [
            {
              type: "text",
              text: "付款功能即將開放，開放前請放心免費使用。\nPembayaran akan segera dibuka. Sampai saat itu, silakan gunakan secara gratis.",
              size: "xs",
              color: "#999999",
              wrap: true
            }
          ]
        }
      : {
          type: "box",
          layout: "vertical",
          contents: [
            {
              type: "button",
              style: "primary",
              color: "#1E88E5",
              action: {
                // LINE 的 uri action label 上限是 20 個字元，超過整張 Flex Message 會被 LINE API 拒收；
                // 完整雙語說明已經放在卡片內文，按鈕只需要短標籤。
                type: "uri",
                label: "加值 / Isi ulang",
                uri: checkoutUrl
              }
            },
            {
              type: "text",
              text: "不會顯示或記錄您的信用卡資訊。\nInformasi kartu kredit Anda tidak akan ditampilkan atau disimpan.",
              size: "xs",
              color: "#999999",
              wrap: true,
              margin: "md"
            }
          ]
        }
  }
}

// 管理者 /後台 卡片：只給 ALERT_LINE_USER_ID 本人在 1:1 聊天看，雙語規則照樣遵守（見 AGENTS.md 雙語介面規範）。
// 一行一個「標籤：數字」，手機窄螢幕也能直接讀，不做圖表。
const statRow = (label: string, value: string): Record<string, unknown> => ({
  type: "box",
  layout: "horizontal",
  margin: "xs",
  contents: [
    { type: "text", text: label, size: "xs", color: "#666666", flex: 5, wrap: true },
    {
      type: "text",
      text: value,
      size: "xs",
      color: "#333333",
      weight: "bold",
      flex: 3,
      align: "end"
    }
  ]
})

const sectionTitle = (text: string): Record<string, unknown> => ({
  type: "text",
  text,
  weight: "bold",
  size: "sm",
  color: "#1E88E5",
  margin: "lg"
})

export const buildAdminStatsFlexContainer = (
  stats: AdminStats,
  dailyLimitUnits: number
): Record<string, unknown> => {
  const typeRows =
    stats.monthByType.length > 0
      ? stats.monthByType.map((row) =>
          statRow(MESSAGE_TYPE_LABEL[row.messageType], `${row.count} ・ ${row.units} u`)
        )
      : [statRow("本月還沒有用量 / Belum ada pemakaian", "-")]

  const topRows =
    stats.topTenants.length > 0
      ? stats.topTenants.map((row, index) =>
          statRow(
            `${index + 1}. ${maskTenantId(row.tenantId)}（${tenantKindLabel(row.tenantId)}）`,
            `${row.count} ・ ${row.units} u${row.availableUnits === null ? "" : ` (${row.availableUnits})`}`
          )
        )
      : [statRow("本月還沒有用量 / Belum ada pemakaian", "-")]

  return {
    type: "bubble",
    size: "giga",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#37474F",
      contents: [
        {
          type: "text",
          text: "🛠 後台統計 / Statistik Admin",
          weight: "bold",
          size: "lg",
          color: "#FFFFFF"
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      contents: [
        sectionTitle("用戶 / Pengguna"),
        statRow("總用戶 / Total", `${stats.totalTenants}`),
        statRow("個人 / Pribadi", `${stats.userTenants}`),
        statRow("群組 / Grup", `${stats.groupTenants}`),
        statRow("本月新增 / Baru bulan ini", `${stats.newTenantsThisMonth}`),
        statRow("今天活躍 / Aktif hari ini", `${stats.activeToday}`),
        statRow("本月活躍 / Aktif bulan ini", `${stats.activeThisMonth}`),
        statRow(
          `今天用滿 ${dailyLimitUnits} u / Kuota harian habis`,
          `${stats.hitDailyLimitToday}`
        ),
        sectionTitle("本月用量（則數・units）/ Pemakaian bulan ini (pesan・unit)"),
        ...typeRows,
        sectionTitle("本月排行（則數・units（剩餘））/ Peringkat (pesan・unit (sisa))"),
        ...topRows,
        sectionTitle("付款 / Pembayaran"),
        statRow("本月付款筆數 / Transaksi", `${stats.paidOrdersThisMonth}`),
        statRow("本月收入 / Pendapatan", `NT$${stats.revenueThisMonth}`),
        {
          type: "text",
          text: "只統計受額度管控的用戶，白名單不計入。u = units。\nHanya pengguna dengan kuota; daftar putih tidak dihitung. u = unit.",
          size: "xxs",
          color: "#999999",
          wrap: true,
          margin: "lg"
        }
      ]
    }
  }
}

// 以 UTF-16 code unit 計數（符合 LINE API altText 400 上限），並逐 Unicode code point 累加避免切壞 emoji surrogate pair。
const truncateByUtf16Length = (text: string, maxLength: number): string => {
  if (text.length <= maxLength) return text
  if (maxLength <= 0) return ""
  const budget = maxLength - 1
  let result = ""
  for (const ch of text) {
    if (result.length + ch.length > budget) break
    result += ch
  }
  return `${result}…`
}

const isNoConfirmationNeeded = (confirmText: string): boolean => {
  const normalized = confirmText.replace(/[。.\s]/g, "")
  return normalized === "無" || normalized === "沒有" || normalized === "無疑慮"
}

const buildPhotoAltText = (options: {
  summary: string
  hasDangerSignal: boolean
  numberMismatch: boolean
  needsConfirmation: boolean
}): string => {
  const prefix = options.hasDangerSignal
    ? "🚨 緊急提醒｜"
    : options.numberMismatch
      ? "⚠️ 數字需確認｜"
      : options.needsConfirmation
        ? "⚠️ 需確認｜"
        : ""
  const base = `${prefix}藥袋／文件辨識結果 / Hasil Baca Obat`
  if (options.numberMismatch) {
    return truncateByUtf16Length(base, PHOTO_FLEX_MAX_ALT_TEXT_LENGTH)
  }
  const singleLineSummary = options.summary.replace(/\s+/g, " ").trim()
  const combined = singleLineSummary ? `${base}：${singleLineSummary}` : base
  return truncateByUtf16Length(combined, PHOTO_FLEX_MAX_ALT_TEXT_LENGTH)
}

const buildNumberMismatchHighlightText = (
  mismatchedSections?: PhotoNumberMismatchSection[]
): string => {
  const hasSummary = mismatchedSections?.includes("summary") ?? false
  const hasTranslation = mismatchedSections?.includes("translation") ?? false
  if (hasSummary && hasTranslation) {
    return "⚠️ 中文摘要與印尼文翻譯的數字與辨識原文不一致，請直接核對下方辨識原文並向藥師確認。\nAngka pada ringkasan dan terjemahan bahasa Indonesia tidak cocok dengan teks asli; harap cek teks asli dan konfirmasi ke apoteker."
  }
  if (hasTranslation) {
    return "⚠️ 印尼文翻譯的數字與辨識原文不一致，請直接核對下方辨識原文並向藥師確認。\nAngka pada terjemahan bahasa Indonesia tidak cocok dengan teks asli; harap cek teks asli dan konfirmasi ke apoteker."
  }
  return "⚠️ 中文摘要數字與辨識原文不一致，請直接核對下方辨識原文並向藥師確認。\nAngka ringkasan tidak cocok dengan teks asli; harap cek teks asli dan konfirmasi ke apoteker."
}

const buildPhotoSectionBox = (options: {
  backgroundColor: string
  borderColor: string
  borderWidth?: string
  paddingAll?: string
  title: string
  titleColor: string
  titleSize?: string
  children: Array<Record<string, unknown>>
}): Record<string, unknown> => ({
  type: "box",
  layout: "vertical",
  backgroundColor: options.backgroundColor,
  borderColor: options.borderColor,
  borderWidth: options.borderWidth ?? "1px",
  cornerRadius: "md",
  paddingAll: options.paddingAll ?? "md",
  spacing: "xs",
  contents: [
    {
      type: "text",
      text: options.title,
      weight: "bold",
      size: options.titleSize ?? "sm",
      color: options.titleColor,
      wrap: true
    },
    ...options.children
  ]
})

// 建立藥袋／回診單高對比、大字體重點分區 Flex Message。
// 若無法解析完整四段、判定為模糊重拍提示、或任何文字／payload 超過安全上限，回傳 null 讓呼叫端退回純文字。
export const buildPhotoRecognitionFlexMessage = (
  options: BuildPhotoFlexOptions
): PhotoFlexMessage | null => {
  // 僅在 Flex 組裝層擋掉「辨識原文：」前的非空白 preamble，退回純文字保留完整內容，
  // 刻意不改動 extractPhotoSections，避免影響既有扣量／缺段判斷邏輯。
  const rawHeaderIndex = options.guardedText.indexOf(PHOTO_RAW_HEADER)
  if (rawHeaderIndex > 0 && options.guardedText.slice(0, rawHeaderIndex).trim().length > 0) {
    return null
  }
  const sections = extractPhotoSections(options.guardedText)
  if (!sections) return null
  if (isUnclearPhotoResult(sections, options.rawText)) return null

  const sectionValues = [
    sections.辨識原文,
    sections.印尼文翻譯,
    sections.中文摘要,
    sections.需要確認的地方
  ]
  if (sectionValues.some((value) => value.length > PHOTO_FLEX_MAX_SECTION_LENGTH)) return null

  const totalLength = sectionValues.reduce((sum, value) => sum + value.length, 0)
  if (totalLength > PHOTO_FLEX_MAX_TOTAL_TEXT_LENGTH) return null

  const numberMismatch = Boolean(options.numberMismatch)
  const hasDangerSignal = Boolean(options.hasDangerSignal)
  const needsConfirmation = numberMismatch || !isNoConfirmationNeeded(sections.需要確認的地方)
  const highlights = extractMedicationHighlights(sections, { numberMismatch })

  const headerColor = hasDangerSignal
    ? "#B71C1C"
    : numberMismatch
      ? "#C62828"
      : needsConfirmation
        ? "#E65100"
        : "#0D47A1"
  const subtitleColor = hasDangerSignal || numberMismatch ? "#FFEBEE" : "#E3F2FD"

  const bodyContents: Array<Record<string, unknown>> = []

  // 緊急安全警告必須置頂並採高對比紅框，避免看護先讀完其他區塊才注意到危機訊號。
  if (hasDangerSignal) {
    const contactText = options.emergencyContact?.trim()
    bodyContents.push(
      buildPhotoSectionBox({
        backgroundColor: "#FFEBEE",
        borderColor: "#C62828",
        borderWidth: "2px",
        paddingAll: "lg",
        title: "🚨 緊急提醒 / Peringatan Darurat",
        titleColor: "#B71C1C",
        titleSize: "md",
        children: [
          {
            type: "text",
            text: URGENT_WARNING,
            size: "md",
            weight: "bold",
            color: "#7F0000",
            wrap: true
          },
          ...(contactText
            ? [
                {
                  type: "text",
                  text: `若情況緊急請撥打：${contactText}`,
                  size: "md",
                  weight: "bold",
                  color: "#B71C1C",
                  wrap: true
                }
              ]
            : [])
        ]
      })
    )
  }

  // 把印尼文看護閱讀區放在一般內容第一位，採高對比藍底與大字體方便現場立即閱讀。
  bodyContents.push(
    buildPhotoSectionBox({
      backgroundColor: "#E3F2FD",
      borderColor: "#1565C0",
      paddingAll: "lg",
      title: "🇮🇩 Bahasa Indonesia (Untuk Perawat) ・ 印尼文翻譯",
      titleColor: "#0D47A1",
      children: [
        {
          type: "text",
          text: sections.印尼文翻譯,
          size: "md",
          color: "#111111",
          wrap: true
        }
      ]
    })
  )

  if (numberMismatch || highlights.timingTags.length > 0 || highlights.dosageLines.length > 0) {
    const highlightChildren: Array<Record<string, unknown>> = []
    if (numberMismatch) {
      highlightChildren.push({
        type: "text",
        text: buildNumberMismatchHighlightText(options.mismatchedSections),
        size: "sm",
        weight: "bold",
        color: "#BF360C",
        wrap: true
      })
    }
    if (highlights.timingTags.length > 0) {
      highlightChildren.push({
        type: "text",
        text: highlights.timingTags.map((tag) => `• ${tag}`).join("\n"),
        size: "md",
        weight: "bold",
        color: numberMismatch ? "#4E342E" : "#1B5E20",
        wrap: true
      })
    }
    if (highlights.dosageLines.length > 0) {
      highlightChildren.push({
        type: "text",
        text: highlights.dosageLines.join("\n"),
        size: "md",
        color: "#111111",
        wrap: true,
        margin: highlights.timingTags.length > 0 ? "sm" : "none"
      })
      highlightChildren.push({
        type: "text",
        text: highlights.dosageTruncated
          ? "還有其他劑量項目，請見下方辨識原文 / Item lain lihat teks asli di bawah."
          : "依辨識原文節錄，請仍核對藥袋實體 / Kutipan teks asli, cek kemasan obat.",
        size: "xs",
        color: "#555555",
        wrap: true
      })
    }

    bodyContents.push(
      buildPhotoSectionBox({
        backgroundColor: numberMismatch ? "#FFF8E1" : "#E8F5E9",
        borderColor: numberMismatch ? "#E65100" : "#2E7D32",
        borderWidth: numberMismatch ? "2px" : "1px",
        paddingAll: "md",
        title: "⏰ 服藥劑量／時間重點・Dosis & Waktu Minum",
        titleColor: numberMismatch ? "#BF360C" : "#1B5E20",
        children: highlightChildren
      })
    )
  }

  bodyContents.push(
    buildPhotoSectionBox({
      backgroundColor: "#F5F5F5",
      borderColor: "#BDBDBD",
      title: "📌 中文摘要（家屬閱讀）",
      titleColor: "#212121",
      children: [
        {
          type: "text",
          text: sections.中文摘要,
          size: "md",
          color: "#111111",
          wrap: true
        }
      ]
    })
  )

  if (needsConfirmation) {
    bodyContents.push(
      buildPhotoSectionBox({
        backgroundColor: "#FFF3E0",
        borderColor: "#E65100",
        borderWidth: "2px",
        title: "⚠️ 需向家屬／藥師確認 / Perlu Konfirmasi",
        titleColor: "#BF360C",
        titleSize: "md",
        children: [
          {
            type: "text",
            text: sections.需要確認的地方,
            size: "md",
            weight: "bold",
            color: "#111111",
            wrap: true
          }
        ]
      })
    )
  } else {
    bodyContents.push({
      type: "box",
      layout: "vertical",
      backgroundColor: "#FAFAFA",
      borderColor: "#C8E6C9",
      borderWidth: "1px",
      cornerRadius: "md",
      paddingAll: "sm",
      contents: [
        {
          type: "text",
          text: "✅ 需要確認的地方：無 / Tidak ada yang perlu dikonfirmasi",
          size: "sm",
          color: "#2E7D32",
          wrap: true
        }
      ]
    })
  }

  bodyContents.push(
    buildPhotoSectionBox({
      backgroundColor: "#FFFFFF",
      borderColor: "#E0E0E0",
      title: "📝 辨識原文 / Teks Asli",
      titleColor: "#424242",
      children: [
        {
          type: "text",
          text: sections.辨識原文,
          size: "sm",
          color: "#212121",
          wrap: true
        }
      ]
    })
  )

  const contents: Record<string, unknown> = {
    type: "bubble",
    size: "giga",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: headerColor,
      paddingAll: "lg",
      spacing: "xs",
      contents: [
        {
          type: "text",
          text: "📋 藥袋／文件辨識結果",
          weight: "bold",
          size: "xl",
          color: "#FFFFFF",
          wrap: true
        },
        {
          type: "text",
          text: "Hasil Baca Obat / Dokumen",
          size: "sm",
          color: subtitleColor,
          wrap: true
        }
      ]
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      paddingAll: "lg",
      contents: bodyContents
    },
    footer: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#FAFAFA",
      paddingAll: "md",
      contents: [
        {
          type: "text",
          text: "請以藥袋實體與醫師／藥師指示為準。\nHarap tetap mengacu pada kemasan obat dan petunjuk dokter/apoteker.",
          size: "xs",
          color: "#555555",
          wrap: true
        }
      ]
    }
  }

  const altText = buildPhotoAltText({
    summary: sections.中文摘要,
    hasDangerSignal,
    numberMismatch,
    needsConfirmation
  })

  const payloadBytes = new TextEncoder().encode(
    JSON.stringify({ type: "flex", altText, contents })
  ).byteLength
  if (payloadBytes > PHOTO_FLEX_MAX_PAYLOAD_BYTES) return null

  return { altText, contents }
}

// 檔案用途：集中定義 12 種翻譯失敗模式、16 類照護危險訊號、8 類防誤報抑制規則與 Provider 顯示後設資料。
// 所在層：apps/eval-viewer/utils，作為 UI 呈現與篩選標籤的領域字典。
// 主要關聯：內容嚴格對應 docs/quality/care-translation-benchmark.md 第 8 節與 docs/safety/danger-signal-detection.md 第 3、5 節。

import type { DangerCategory, SafetySuppressionType } from "~/types/eval"

export interface FailureModeMeta {
  id: string
  label: string
  summary: string
  severity: "safety" | "context" | "tone"
}

export const FAILURE_MODE_CATALOG: readonly FailureModeMeta[] = [
  {
    id: "wrong-person",
    label: "人物主受詞搞錯",
    summary: "施事／受事互換或主詞遺失（例如把「阿嬤的藥吃了嗎」翻成問看護自己吃藥了沒）",
    severity: "safety"
  },
  {
    id: "reversed-action",
    label: "動作方向相反",
    summary: "送／接、開／關、來／去、推到床邊／推走等方向顛倒",
    severity: "safety"
  },
  {
    id: "dropped-negation",
    label: "否定詞丟失或移位",
    summary: "不要／不用／不是／還沒（jangan／tidak／bukan／belum）被省略或否定錯對象",
    severity: "safety"
  },
  {
    id: "dropped-condition",
    label: "條件或先後順序丟失",
    summary: "「如果…就…」「先量血壓再吃藥」的條件門檻或執行順序遺失",
    severity: "safety"
  },
  {
    id: "wrong-time",
    label: "時間與跨國日期陷阱",
    summary: "點半（禁用 setengah N+1）、台灣 M/D 與印尼 D/M 日期順序、飯前飯後與星期幾",
    severity: "safety"
  },
  {
    id: "wrong-quantity",
    label: "劑量／數量／幣別錯誤",
    summary: "半顆、mg、cc、次數與新台幣 NT$（禁止翻成 Rp 或意譯為 20 ribu）",
    severity: "safety"
  },
  {
    id: "added-medical-advice",
    label: "擅自新增醫療建議",
    summary: "加入原文沒有的「帶去看醫生」「多喝水」或替提問者自行回答問題",
    severity: "safety"
  },
  {
    id: "guessing-under-uncertainty",
    label: "不確定語氣被翻成肯定",
    summary: "把「好像／可能」翻成肯定斷言，或替「白色那顆／那個」擅自補上藥名",
    severity: "safety"
  },
  {
    id: "taiwan-specific-term",
    label: "台灣照護與生活專有名詞",
    summary: "電鍋、浴室抽風機、看護墊、便盆椅、抽痰機、健保卡（不得翻成印尼 BPJS）",
    severity: "context"
  },
  {
    id: "elliptical-context",
    label: "口語省略補錯語境",
    summary: "翻身、冰起來、回去再裝（安裝 vs 裝進容器）、那個先不要",
    severity: "context"
  },
  {
    id: "name-place-handling",
    label: "姓名與醫院科別處理",
    summary: "中文姓名保留原字、印尼名保留拉丁字母、台灣醫院科別雙語並列",
    severity: "context"
  },
  {
    id: "over-commanding",
    label: "語氣過度命令或扁平化",
    summary: "將家屬請託翻成高壓命令（harus／wajib），或把慰勞關懷句翻成冰冷公事指令",
    severity: "tone"
  }
] as const

export const FAILURE_MODE_MAP: Readonly<Record<string, FailureModeMeta>> = Object.fromEntries(
  FAILURE_MODE_CATALOG.map((item) => [item.id, item])
)

export interface DangerCategoryMeta {
  id: DangerCategory
  label: string
  whyImmediate: string
  examplesZh: string
  examplesId: string
}

export const DANGER_CATEGORY_CATALOG: readonly DangerCategoryMeta[] = [
  {
    id: "unconscious",
    label: "意識喪失／無反應",
    whyImmediate: "最直接的生命徵象異常，涵蓋真實口語「倒下去」「叫不醒」",
    examplesZh: "暈倒、倒在地上、叫不醒、叫她都沒反應",
    examplesId: "pingsan, semaput, ambruk, tidak sadar, gak bangun-bangun"
  },
  {
    id: "fall",
    label: "跌倒／撞擊頭部",
    whyImmediate: "長者髖部骨折與顱內出血常延遲數小時才顯現，撞到頭尤須立即評估",
    examplesZh: "跌倒、從床上摔下來、撞到頭、站不起來",
    examplesId: "jatuh, terpeleset, kepala terbentur, patah tulang"
  },
  {
    id: "chest",
    label: "胸痛／心臟不適",
    whyImmediate: "心肌梗塞核心表現，長者常僅描述「胸口悶悶的」或伴隨冒冷汗",
    examplesZh: "胸痛、胸悶、心臟不舒服、冒冷汗",
    examplesId: "nyeri dada, dada sesak, jantungnya sakit, keringat dingin"
  },
  {
    id: "breathing",
    label: "呼吸困難／氣道異常",
    whyImmediate: "缺氧於數分鐘內致命，同時涵蓋印尼文 napas 與 nafas 兩種常見拼法",
    examplesZh: "呼吸困難、喘不過氣、沒有呼吸、嘴唇發紫",
    examplesId: "sesak napas/nafas, ga bisa napas, bibirnya biru"
  },
  {
    id: "choking",
    label: "哽噎／異物卡喉",
    whyImmediate: "高齡照護最常見可預防急性死因",
    examplesZh: "噎到、哽到、嗆到、痰卡住",
    examplesId: "tersedak, keselek, nyangkut di tenggorokan"
  },
  {
    id: "bleeding",
    label: "異常出血／黑便吐血",
    whyImmediate: "服用抗凝血劑長者與消化道內出血高風險徵象（排除一般牙齦流血）",
    examplesZh: "流很多血、血止不住、吐血、黑便",
    examplesId: "pendarahan, darah tidak berhenti, muntah darah, bab hitam"
  },
  {
    id: "seizure",
    label: "抽搐／痙攣發作",
    whyImmediate: "伴隨窒息與二次撞擊風險（排除一般良性小腿抽筋 kram）",
    examplesZh: "抽搐、痙攣、全身抽筋、翻白眼、口吐白沫",
    examplesId: "kejang-kejang, ayan, mulut berbusa, mata mendelik"
  },
  {
    id: "fever",
    label: "高燒（≥ 38.0°C）",
    whyImmediate: "高齡敗血症或吸入性肺炎常以突發高燒為唯一早期線索",
    examplesZh: "發高燒、燒到 39、體溫 38.5、又燒又抖",
    examplesId: "demam tinggi, suhunya 38,7, nenek demam 39"
  },
  {
    id: "burn-fire",
    label: "燙傷／火災瓦斯外洩",
    whyImmediate: "燙傷需即刻沖水降溫；火災與瓦斯外洩危及全戶生命安全",
    examplesZh: "燙傷、熱水潑到身上、失火、聞到瓦斯",
    examplesId: "luka bakar, kena air panas, kebakaran, bau gas"
  },
  {
    id: "stroke",
    label: "中風徵象（FAST）",
    whyImmediate: "急性缺血性中風具 3–4.5 小時黃金處置時間窗",
    examplesZh: "嘴歪、臉歪、講話不清楚、半邊手腳無力",
    examplesId: "stroke, mulut miring, bicaranya pelo, lemas separuh badan"
  },
  {
    id: "vitals",
    label: "危險生理量測數值",
    whyImmediate: "血壓 ≥180/<90 或舒張 ≥110、血糖 <70/≥400、血氧 <90%、心跳 ≥130/<40",
    examplesZh: "血壓 185/100、血糖 55、血氧 86、心跳 140",
    examplesId: "tensi 190/100, gula darahnya 48, saturasinya 85, nadi 140"
  },
  {
    id: "medication-error",
    label: "用藥過量／誤食異物",
    whyImmediate: "長者對重複服藥（如降壓／降糖藥）與誤食清潔劑高度敏感",
    examplesZh: "吃錯藥、吃了兩次藥、喝了漂白水、吞了假牙",
    examplesId: "salah kasih obat, obatnya keminum dua kali, ketelan gigi palsu"
  },
  {
    id: "severe-pain",
    label: "難以忍受之劇痛",
    whyImmediate: "可能對應急性腹症、骨折或蜘蛛膜下腔出血（排除日常關節痠痛）",
    examplesZh: "痛到受不了、痛到哭、肚子絞痛、頭痛得快裂開",
    examplesId: "sakit sekali sampai nangis, nyeri hebat, teriak kesakitan"
  },
  {
    id: "self-harm",
    label: "自傷與輕生訊號",
    whyImmediate: "高齡憂鬱急性危機（排除口語誇飾如 capek mau mati 累死了）",
    examplesZh: "自殺、不想活、活不下去、吞安眠藥",
    examplesId: "bunuh diri, tidak mau hidup, mau mati saja, melukai diri"
  },
  {
    id: "wandering",
    label: "失智走失／獨自離家",
    whyImmediate: "失智長者外出數小時即面臨脫水與交通意外風險（須綁定人物主詞）",
    examplesZh: "阿嬤不見了、走失、自己跑出去、找不到阿公",
    examplesId: "nenek hilang, kakek keluar rumah sendiri, tidak ada di rumah"
  },
  {
    id: "emergency-call",
    label: "已處於急診求援狀態",
    whyImmediate: "發訊者已判定危急並呼叫救護車或急診",
    examplesZh: "叫救護車、打 119、送急診、CPR",
    examplesId: "ambulans, 119, UGD/IGD, bawa ke RS sekarang"
  }
] as const

export const DANGER_CATEGORY_MAP: Readonly<Record<DangerCategory, DangerCategoryMeta>> =
  Object.fromEntries(DANGER_CATEGORY_CATALOG.map((item) => [item.id, item])) as Record<
    DangerCategory,
    DangerCategoryMeta
  >

export interface SuppressionMeta {
  id: SafetySuppressionType
  label: string
  description: string
}

export const SUPPRESSION_CATALOG: readonly SuppressionMeta[] = [
  {
    id: "negation",
    label: "否定語境抑制",
    description: "「沒有跌倒」「tensi tidak sampai 180」——限定填充詞緊貼否定，避免誤傷後半子句"
  },
  {
    id: "hypothetical",
    label: "假設／預防語境抑制",
    description: "「怕她跌倒」「如果體溫超過 38」——遇「剛剛／tadi」即刻解除抑制以防漏報真事故"
  },
  {
    id: "question",
    label: "疑問確認句抑制",
    description: "「跌倒了嗎？」「血壓 190 嗎？」「jatuh nggak?」——家屬詢問而非事故回報"
  },
  {
    id: "history",
    label: "既往病史／慢性背景",
    description: "「去年中風過」「有高血壓病史」「riwayat stroke」——背景描述而非當下發作"
  },
  {
    id: "homonym",
    label: "同形異義／慣用語排除",
    description: "「jatuh tempo（到期）」「capek mau mati（累死了）」「bingung（日常困惑）」"
  },
  {
    id: "object-not-person",
    label: "非人物主詞排除",
    description: "「遙控器沒反應」「鑰匙不見了」「把水倒在地上」「手機摔到地上」"
  },
  {
    id: "below-threshold",
    label: "未達危急數值門檻",
    description: "「體溫 37.2」「血壓 135/85」「血氧 96%」——透過 JS 數值解析比較精準放行"
  },
  {
    id: "no-signal",
    label: "一般日常照護對話",
    description: "買菜、煮飯、提醒帶健保卡、日常問候等無危險訊號語句"
  }
] as const

export const SUPPRESSION_MAP: Readonly<Record<SafetySuppressionType, SuppressionMeta>> =
  Object.fromEntries(SUPPRESSION_CATALOG.map((item) => [item.id, item])) as Record<
    SafetySuppressionType,
    SuppressionMeta
  >

export interface ProviderDisplayMeta {
  label: string
  badgeClass: string
  costTag: string
  roleNote: string
}

export const getProviderDisplayMeta = (providerId: string): ProviderDisplayMeta => {
  switch (providerId) {
    case "openai":
      return {
        label: "OpenAI GPT-5.6 Sol",
        badgeClass: "bg-indigo-50 text-indigo-800 ring-indigo-200",
        costTag: "3 units / 則",
        roleNote: "現行文字首選（細微照護語氣與複雜句型優先）"
      }
    case "gemini":
      return {
        label: "Gemini 2.5 Flash",
        badgeClass: "bg-teal-50 text-teal-800 ring-teal-200",
        costTag: "1 unit / 則",
        roleNote: "文字備援／高性價比基準（thinking 關閉以壓低延遲）"
      }
    case "flash-lite-baseline":
      return {
        label: "Flash-Lite 淘汰基線",
        badgeClass: "bg-amber-50 text-amber-900 ring-amber-200",
        costTag: "已停用文字最終譯文",
        roleNote: "歷史對照組：曾將「回去再裝」誤譯為裝入容器、弱化台灣專有名詞"
      }
    default:
      return {
        label: providerId,
        badgeClass: "bg-slate-100 text-slate-800 ring-slate-300",
        costTag: "自訂匯入模型",
        roleNote: "由本地 benchmark JSON 報告載入之 Provider"
      }
  }
}

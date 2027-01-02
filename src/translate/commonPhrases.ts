// 檔案用途：維護居家照護高頻固定短句的本地雙向對照表，於命中時免呼叫外部 LLM 直接回覆。
// 所在層：src/translate，提供確定性的零成本本地翻譯查表能力。
// 主要關聯：被 src/webhook/textHandler.ts 與 src/webhook/audioHandler.ts 呼叫，並由 src/line/flexMessage.ts 產生 /常用語 快捷卡片；
//          收錄短句須與 src/translate/safetyGuard.ts 危險訊號規則及 src/webhook/textCommands.ts 指令保持不衝突。

export type CommonPhraseCategory =
  "courtesy" | "medication_vitals" | "daily_care" | "outing_hospital"

export interface CommonPhrase {
  category: CommonPhraseCategory
  mode: "zh" | "id"
  source: string
  translation: string
  // 標記是否出現在 /常用語（/kalimat）互動快捷卡片；維持同一份陣列為單一真相來源，避免卡片按鈕與查表各自維護而漂移。
  quickMenu?: boolean
}

export interface CommonPhraseMenuCategory {
  category: CommonPhraseCategory
  titleZh: string
  titleId: string
  headerColor: string
}

export interface CommonPhraseMenuGroup extends CommonPhraseMenuCategory {
  zhPhrases: CommonPhrase[]
  idPhrases: CommonPhrase[]
}

// 快捷選單四大分類順序：把最攸關用藥安全與日常照護的類別放前兩頁，看護與雇主打開卡片就能先看到。
export const COMMON_PHRASE_MENU_CATEGORIES: readonly CommonPhraseMenuCategory[] = [
  {
    category: "medication_vitals",
    titleZh: "💊 用藥與量測",
    titleId: "Obat & Cek Kesehatan",
    headerColor: "#00897B"
  },
  {
    category: "daily_care",
    titleZh: "🍽️ 日常照護",
    titleId: "Perawatan Harian",
    headerColor: "#1E88E5"
  },
  {
    category: "outing_hospital",
    titleZh: "🏥 外出與回診",
    titleId: "Keluar & Rumah Sakit",
    headerColor: "#5C6BC0"
  },
  {
    category: "courtesy",
    titleZh: "🙏 禮貌與應答",
    titleId: "Sopan Santun",
    headerColor: "#43A047"
  }
]

const TRAILING_PUNCTUATION = /[\s\u3000?.。，,！!？]+$/
const TRAILING_QUESTION = /[?？][\s\u3000?.。，,！!？]*$/
// 明確陳述／驚嘆／刪節號結尾（用於避免把「Sudah minum obat.」等肯定句誤命中省略問號的問句詞條）。
const TRAILING_STATEMENT_OR_ELLIPSIS = /(?:\.{2,}|。{2,}|…|[.。！!])[\s\u3000]*$/
const HAS_EXPLICIT_QUESTION_PARTICLE =
  /(?:[嗎呢]|\bapakah\b|\bkapan\b|\bdi mana\b|\bbagaimana\b|\bberapa\b|\bsiapa\b|\bapa\b)/i

export const normalizePhrase = (text: string): string => {
  // 為了提高快取命中率，我們需要同時處理全半形空白以及移去句尾的標點符號，因為照顧者輸入時常會省略或多加標點符號。
  // 尾端標點前常會先出現空白，所以要把「空白 + 標點」一起吃掉，不然會留下像 `baik ` 這種半殘字串。
  return text
    .trim()
    .replace(/[\s\u3000]+/g, " ")
    .replace(TRAILING_PUNCTUATION, "")
    .toLowerCase()
}

const hasTrailingQuestion = (text: string): boolean => TRAILING_QUESTION.test(text)

// 收錄原則：
// 1. 僅收居家照護高頻且語意確定的短句，不收臨床診斷、數值正常與否判斷或用藥劑量建議。
// 2. 印尼文無主詞 `sudah + 動詞`（如 `sudah minum obat`、`sudah makan`）常省略問號當作確認問句，
//    一律收錄為問句詞條（source 結尾帶 `?`），避免把確認問句誤翻成肯定陳述；
//    印尼文陳述變體改收帶有 `belum` / `baru` / `tadi` / `sedang` / `lagi` / `mau` / `sebentar lagi` 等明確時間／狀態副詞的說法。
// 3. 所有詞條皆不得觸發 safetyGuard 危險訊號，也不得與 textCommands 指令衝突。
export const COMMON_PHRASES: readonly CommonPhrase[] = [
  // ── 禮貌與應答（既有詞條） ──────────────────────────────────────────
  {
    category: "courtesy",
    mode: "zh",
    source: "好的",
    translation: "Baik.",
    quickMenu: true
  },
  {
    category: "courtesy",
    mode: "zh",
    source: "好",
    translation: "Baik."
  },
  {
    category: "courtesy",
    mode: "zh",
    source: "請喝一點水",
    translation: "Tolong minum sedikit air.",
    quickMenu: true
  },
  {
    category: "courtesy",
    mode: "zh",
    source: "謝謝你",
    translation: "Terima kasih.",
    quickMenu: true
  },
  {
    category: "courtesy",
    mode: "zh",
    source: "謝謝",
    translation: "Terima kasih."
  },
  {
    category: "courtesy",
    mode: "zh",
    source: "不客氣",
    translation: "Sama-sama."
  },
  {
    category: "courtesy",
    mode: "id",
    source: "baik",
    translation: "好的。",
    quickMenu: true
  },
  {
    category: "courtesy",
    mode: "id",
    source: "bos",
    translation: "老闆。"
  },
  {
    category: "courtesy",
    mode: "id",
    source: "baik, bos",
    translation: "好的，老闆。"
  },
  {
    category: "courtesy",
    mode: "id",
    source: "baik bos",
    translation: "好的，老闆。"
  },
  {
    category: "courtesy",
    mode: "id",
    source: "sama sama",
    translation: "不客氣。"
  },
  {
    category: "courtesy",
    mode: "id",
    source: "sama-sama",
    translation: "不客氣。",
    quickMenu: true
  },
  {
    category: "courtesy",
    mode: "id",
    source: "terima kasih",
    translation: "謝謝你。",
    quickMenu: true
  },
  {
    category: "courtesy",
    mode: "id",
    source: "terimakasih",
    translation: "謝謝你。"
  },

  // ── 用藥與量測 ─────────────────────────────────────────────────────
  {
    category: "medication_vitals",
    mode: "zh",
    source: "請記得量血壓",
    translation: "Tolong ingat untuk mengukur tekanan darah.",
    quickMenu: true
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "請記得量體溫",
    translation: "Tolong ingat untuk mengukur suhu tubuh."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "請記得吃藥",
    translation: "Tolong ingat untuk minum obat.",
    quickMenu: true
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "待會記得吃藥",
    translation: "Jangan lupa minum obat nanti."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "飯後記得吃藥",
    translation: "Jangan lupa minum obat setelah makan."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "已經吃藥了嗎？",
    translation: "Sudah minum obat?",
    quickMenu: true
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "已經量血壓了嗎？",
    translation: "Sudah ukur tekanan darah?"
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "已經量體溫了嗎？",
    translation: "Sudah ukur suhu tubuh?"
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "已經吃藥了",
    translation: "Sudah minum obat."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "剛吃完藥",
    translation: "Baru selesai minum obat."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "還沒吃藥",
    translation: "Belum minum obat."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "剛量完血壓",
    translation: "Baru selesai mengukur tekanan darah."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "已經量完血壓了",
    translation: "Sudah selesai mengukur tekanan darah."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "還沒量血壓",
    translation: "Belum mengukur tekanan darah."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "剛量完體溫",
    translation: "Baru selesai mengukur suhu tubuh."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "已經量完體溫了",
    translation: "Sudah selesai mengukur suhu tubuh."
  },
  {
    category: "medication_vitals",
    mode: "zh",
    source: "還沒量體溫",
    translation: "Belum mengukur suhu tubuh."
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "sudah minum obat?",
    translation: "已經吃藥了嗎？",
    quickMenu: true
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "sudah ukur tekanan darah?",
    translation: "已經量血壓了嗎？"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "sudah ukur suhu?",
    translation: "已經量體溫了嗎？"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "sudah ukur suhu tubuh?",
    translation: "已經量體溫了嗎？"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "belum minum obat",
    translation: "還沒吃藥。",
    quickMenu: true
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru minum obat",
    translation: "剛吃完藥。",
    quickMenu: true
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru selesai minum obat",
    translation: "剛吃完藥。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "sudah minum obat tadi",
    translation: "剛剛已經吃藥了。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "belum ukur tekanan darah",
    translation: "還沒量血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "belum ukur tensi",
    translation: "還沒量血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru ukur tekanan darah",
    translation: "剛量完血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru selesai ukur tekanan darah",
    translation: "剛量完血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru selesai mengukur tekanan darah",
    translation: "剛量完血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru ukur tensi",
    translation: "剛量完血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru cek tensi",
    translation: "剛量完血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "belum ukur suhu",
    translation: "還沒量體溫。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "belum ukur suhu tubuh",
    translation: "還沒量體溫。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru ukur suhu",
    translation: "剛量完體溫。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru selesai mengukur suhu tubuh",
    translation: "剛量完體溫。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "baru cek suhu",
    translation: "剛量完體溫。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "tolong ingat minum obat",
    translation: "請記得吃藥。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "tolong ingat ukur tekanan darah",
    translation: "請記得量血壓。"
  },
  {
    category: "medication_vitals",
    mode: "id",
    source: "tolong ingat ukur suhu",
    translation: "請記得量體溫。"
  },

  // ── 日常照護與起居 ──────────────────────────────────────────────────
  {
    category: "daily_care",
    mode: "zh",
    source: "剛換完尿布",
    translation: "Baru selesai ganti popok."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經換好尿布了",
    translation: "Sudah selesai ganti popok."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經換尿布了嗎？",
    translation: "Sudah ganti popok?",
    quickMenu: true
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "還沒換尿布",
    translation: "Belum ganti popok."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "請記得換尿布",
    translation: "Tolong ingat untuk ganti popok."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經吃飯了",
    translation: "Sudah makan."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經吃飯了嗎？",
    translation: "Sudah makan?",
    quickMenu: true
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "剛吃完飯",
    translation: "Baru selesai makan."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "正在吃飯",
    translation: "Sedang makan."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "還沒吃飯",
    translation: "Belum makan."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "準備吃飯了",
    translation: "Mau makan sekarang."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "請記得喝水",
    translation: "Tolong ingat untuk minum air.",
    quickMenu: true
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "正在睡覺",
    translation: "Sedang tidur."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經睡著了",
    translation: "Sudah tidur."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "還沒睡覺",
    translation: "Belum tidur."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "正在休息",
    translation: "Sedang istirahat."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "準備休息了",
    translation: "Mau istirahat sekarang."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經洗好澡了",
    translation: "Sudah selesai mandi."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "已經洗澡了嗎？",
    translation: "Sudah mandi?"
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "準備去洗澡了",
    translation: "Mau mandi sekarang."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "剛上完廁所",
    translation: "Baru selesai ke toilet."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "早安",
    translation: "Selamat pagi."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "午安",
    translation: "Selamat siang."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "晚安",
    translation: "Selamat malam."
  },
  {
    category: "daily_care",
    mode: "zh",
    source: "辛苦了",
    translation: "Terima kasih atas kerja kerasnya."
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sudah makan?",
    translation: "已經吃飯了嗎？"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "belum makan",
    translation: "還沒吃飯。",
    quickMenu: true
  },
  {
    category: "daily_care",
    mode: "id",
    source: "baru makan",
    translation: "剛吃完飯。",
    quickMenu: true
  },
  {
    category: "daily_care",
    mode: "id",
    source: "baru selesai makan",
    translation: "剛吃完飯。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sudah makan tadi",
    translation: "剛剛已經吃飯了。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sedang makan",
    translation: "正在吃飯。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "lagi makan",
    translation: "正在吃飯。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sudah ganti popok?",
    translation: "已經換尿布了嗎？"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "belum ganti popok",
    translation: "還沒換尿布。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "baru ganti popok",
    translation: "剛換完尿布。",
    quickMenu: true
  },
  {
    category: "daily_care",
    mode: "id",
    source: "baru selesai ganti popok",
    translation: "剛換完尿布。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sudah mandi?",
    translation: "已經洗澡了嗎？"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "baru selesai mandi",
    translation: "剛洗完澡。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sedang tidur",
    translation: "正在睡覺。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "lagi tidur",
    translation: "正在睡覺。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "belum tidur",
    translation: "還沒睡覺。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "sedang istirahat",
    translation: "正在休息。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "lagi istirahat",
    translation: "正在休息。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "mau istirahat",
    translation: "準備休息了。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "mau istirahat dulu",
    translation: "準備先休息了。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "mau tidur",
    translation: "準備睡覺了。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "mau tidur dulu",
    translation: "準備先睡覺了。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "baru selesai ke toilet",
    translation: "剛上完廁所。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "selamat pagi",
    translation: "早安。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "selamat siang",
    translation: "午安。"
  },
  {
    category: "daily_care",
    mode: "id",
    source: "selamat malam",
    translation: "晚安。"
  },

  // ── 外出就醫與通知 ──────────────────────────────────────────────────
  {
    category: "outing_hospital",
    mode: "zh",
    source: "等等去醫院",
    translation: "Sebentar lagi pergi ke rumah sakit."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "準備出門了",
    translation: "Mau berangkat sekarang.",
    quickMenu: true
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "正在去醫院的路上",
    translation: "Sedang di jalan menuju rumah sakit."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "已經到醫院了",
    translation: "Sudah sampai di rumah sakit."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "正在等看診",
    translation: "Sedang menunggu giliran periksa."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "看完醫生了",
    translation: "Sudah selesai periksa dokter.",
    quickMenu: true
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "已經在回家的路上了",
    translation: "Sedang di jalan pulang."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "剛到家",
    translation: "Baru sampai di rumah."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "已經到家了",
    translation: "Sudah sampai di rumah.",
    quickMenu: true
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "還沒到家",
    translation: "Belum sampai di rumah."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "還沒到",
    translation: "Belum sampai."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "已經到了",
    translation: "Sudah sampai."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "我到了",
    translation: "Saya sudah sampai."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "快到了",
    translation: "Sebentar lagi sampai."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "等等到家",
    translation: "Sebentar lagi sampai di rumah."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "正在外面散步",
    translation: "Sedang jalan-jalan di luar."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "出門散步了",
    translation: "Sudah keluar untuk jalan-jalan."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "麻煩開門",
    translation: "Tolong bukakan pintu."
  },
  {
    category: "outing_hospital",
    mode: "zh",
    source: "請幫忙開門",
    translation: "Tolong bukakan pintu."
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sebentar lagi ke rumah sakit",
    translation: "等等去醫院。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sebentar lagi pergi ke rumah sakit",
    translation: "等等去醫院。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "nanti ke rumah sakit",
    translation: "等等去醫院。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "mau berangkat",
    translation: "準備出門了。",
    quickMenu: true
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "mau berangkat sekarang",
    translation: "準備出門了。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "di jalan ke rumah sakit",
    translation: "正在去醫院的路上。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sedang di jalan menuju rumah sakit",
    translation: "正在去醫院的路上。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah sampai rumah sakit?",
    translation: "已經到醫院了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah sampai di rumah sakit?",
    translation: "已經到醫院了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah sampai rs?",
    translation: "已經到醫院了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sedang menunggu dokter",
    translation: "正在等看診。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sedang menunggu giliran periksa",
    translation: "正在等看診。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah selesai periksa?",
    translation: "看完醫生了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah selesai periksa dokter?",
    translation: "看完醫生了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "di jalan pulang",
    translation: "正在回家的路上。",
    quickMenu: true
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sedang di jalan pulang",
    translation: "正在回家的路上。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sebentar lagi sampai",
    translation: "快到了。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sebentar lagi sampai rumah",
    translation: "等等到家。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sebentar lagi sampai di rumah",
    translation: "等等到家。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "baru sampai rumah",
    translation: "剛到家。",
    quickMenu: true
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "baru sampai di rumah",
    translation: "剛到家。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah sampai rumah?",
    translation: "已經到家了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah sampai di rumah?",
    translation: "已經到家了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sudah sampai?",
    translation: "已經到了嗎？"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "belum sampai",
    translation: "還沒到。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "belum sampai rumah",
    translation: "還沒到家。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "belum sampai di rumah",
    translation: "還沒到家。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "tolong buka pintu",
    translation: "麻煩開門。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "tolong bukakan pintu",
    translation: "麻煩開門。"
  },
  {
    category: "outing_hospital",
    mode: "id",
    source: "sedang jalan-jalan di luar",
    translation: "正在外面散步。"
  }
]

const COMMON_PHRASE_INDEX = new Map<string, CommonPhrase>()
for (const phrase of COMMON_PHRASES) {
  const key = normalizePhrase(phrase.source)
  // 若未來不小心加入正規化後相同的鍵，保留第一筆避免靜默覆寫既有語意；單元測試會進一步阻擋重複鍵。
  if (key && !COMMON_PHRASE_INDEX.has(key)) {
    COMMON_PHRASE_INDEX.set(key, phrase)
  }
}

// 依快捷選單分類順序取出標記 quickMenu 的中印代表短句，讓 /常用語 卡片永遠直接讀同一份詞庫。
export const getCommonPhraseMenuGroups = (): CommonPhraseMenuGroup[] => {
  return COMMON_PHRASE_MENU_CATEGORIES.map((meta) => {
    const items = COMMON_PHRASES.filter(
      (phrase) => phrase.quickMenu && phrase.category === meta.category
    )
    return {
      ...meta,
      zhPhrases: items.filter((phrase) => phrase.mode === "zh"),
      idPhrases: items.filter((phrase) => phrase.mode === "id")
    }
  })
}

export const translateCommonPhrase = (text: string): string | null => {
  const normalized = normalizePhrase(text)
  if (!normalized) return null

  // 只做完全相同的固定短句命中；照護訊息一旦自由發揮就交給外部 LLM，避免省錢省到改變意思。
  // 移除語言模式 (mode) 的比對，因為極短句的語言偵測容易誤判或回傳 unknown，直接比對內容更為強健且省錢。
  const phrase = COMMON_PHRASE_INDEX.get(normalized)
  if (!phrase) return null

  // 若使用者句尾明確帶問號（例如「已經吃藥了？」或「sudah sampai rumah sakit?」），
  // 不得命中非問句的陳述／祈使短句，避免把確認問句誤翻成肯定事實；這類句子退回 LLM 翻譯。
  // 無問號時仍允許命中問句詞條（如既有的 `sudah minum obat` -> `已經吃藥了嗎？`），維持對省略問號口語的相容。
  if (hasTrailingQuestion(text) && !hasTrailingQuestion(phrase.source)) {
    return null
  }
  // 句尾若明確帶句號／驚嘆號／刪節號（例如語音轉文字回傳的「Sudah minum obat.」或「已經吃藥了...」），
  // 絕不命中無疑問詞的問句詞條（如省略問號的 `sudah + 動詞?`），避免把肯定陳述誤翻成問句；
  // 帶有刪節號時也退回 LLM，保留猶豫或未說完的語氣脈絡。
  if (/(?:\.{2,}|。{2,}|…)/.test(text)) {
    return null
  }
  if (
    hasTrailingQuestion(phrase.source) &&
    TRAILING_STATEMENT_OR_ELLIPSIS.test(text) &&
    !HAS_EXPLICIT_QUESTION_PARTICLE.test(phrase.source)
  ) {
    return null
  }

  // 這個標籤是刻意給家人/開發者看見：部署初期需要直接確認短句有命中本地表，避免為固定短語浪費外部 API。
  // 依「輸出語言」標示來源；中文輸入會輸出印尼文，所以用印尼文 Lokal，印尼文輸入會輸出中文，所以用「本地」。
  const tag = phrase.mode === "zh" ? " (Lokal)" : " (本地)"
  return phrase.translation + tag
}

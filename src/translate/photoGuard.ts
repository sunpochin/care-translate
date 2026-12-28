// 檔案用途：照片辨識輸出守門與結構解析（Issue #72 與 Flex 卡片升級）。
// 檢查四段標題完整性、「中文摘要」與「印尼文翻譯」雙向數字一致性，並提供單一真相來源的區塊解析、模糊重拍判斷與服藥劑量／時間重點抽取。
// 數字守門設計決策見 TECHNICAL.md「翻譯數字守門與語言判斷修正」；Flex 卡片升級見「藥袋／回診單辨識升級重點分區 Flex Card」。
// 所在層：src/translate，被 src/webhook/photoHandler.ts 與 src/line/flexMessage.ts 呼叫；只做純字串處理，不呼叫外部 API。
// 主要關聯：四段標題與重拍提示字串必須跟 src/gemini/prompt.ts 的 PHOTO_INSTRUCTION 完全一致，改一邊要同步改另一邊。

import { safeLog } from "../privacy/logGuard"

export type PhotoGuardFailureType = "missing_section" | "number_mismatch"

// 哪一個輸出段的數字對不上原文；兩段可能同時出錯，所以用陣列而不是再加一種 failureType。
export type PhotoNumberMismatchSection = "summary" | "translation"

export interface PhotoGuardResult {
  text: string
  // 結構不齊全時整段替換成 fallback，辨識本身不算成功，不扣量；數字不一致時辨識仍算成功，照常扣量。
  chargeable: boolean
  failureType?: PhotoGuardFailureType
  mismatchedSections?: PhotoNumberMismatchSection[]
}

// 順序即檢查依據：四段標題必須依序出現，順序錯或缺任何一段都視為辨識不可靠。
const RAW_HEADER = "辨識原文："
export const PHOTO_RAW_HEADER = RAW_HEADER
const ID_HEADER = "印尼文翻譯："
const SUMMARY_HEADER = "中文摘要："
const CONFIRM_HEADER = "需要確認的地方："
const SECTION_HEADERS = [RAW_HEADER, ID_HEADER, SUMMARY_HEADER, CONFIRM_HEADER] as const

// 與 src/gemini/prompt.ts PHOTO_INSTRUCTION 的模糊照片重拍提示保持完全一致。
export const PHOTO_UNCLEAR_PROMPT_HINT = "照片不清楚，請重新拍攝更清楚、對焦正確的照片再傳一次"

const UNCLEAR_RAW_ONLY_VALUES = new Set([
  "無法辨識",
  "無法辨識文字",
  "無法可靠辨識",
  "看不清楚",
  "照片模糊",
  "照片不清楚",
  "辨識失敗"
])

export interface PhotoSections {
  辨識原文: string
  印尼文翻譯: string
  中文摘要: string
  需要確認的地方: string
}

export interface MedicationHighlights {
  // 不含數字的雙語時段標籤，方便看護與家屬快速掃視服藥時段。
  timingTags: string[]
  // 直接從「辨識原文」保留原字的劑量／頻率節錄；數字不一致時留空，避免誤導。
  dosageLines: string[]
  dosageTruncated: boolean
}

export const extractPhotoSections = (text: string): PhotoSections | null => {
  const [rawStart, idStart, summaryStart, confirmStart] = SECTION_HEADERS.map((header) =>
    text.indexOf(header)
  )
  if (
    rawStart === undefined ||
    idStart === undefined ||
    summaryStart === undefined ||
    confirmStart === undefined ||
    rawStart === -1 ||
    idStart === -1 ||
    summaryStart === -1 ||
    confirmStart === -1
  ) {
    return null
  }
  // 四段必須依序出現，順序錯視同結構不可靠。
  if (!(rawStart < idStart && idStart < summaryStart && summaryStart < confirmStart)) return null

  const sections: PhotoSections = {
    辨識原文: text.slice(rawStart + RAW_HEADER.length, idStart).trim(),
    印尼文翻譯: text.slice(idStart + ID_HEADER.length, summaryStart).trim(),
    中文摘要: text.slice(summaryStart + SUMMARY_HEADER.length, confirmStart).trim(),
    需要確認的地方: text.slice(confirmStart + CONFIRM_HEADER.length).trim()
  }

  // 標題都在，但內容是空的（模型漏寫該段實際內容）一樣視為結構不可靠：
  // 「需要確認的地方」沒有疑慮時 prompt 要求寫「無」，不能是空字串；其餘三段更不該是空的。
  // Codex review：這裡曾經只檢查標題存在，內容全空的情況會被規則 b（數字比對）誤判成一致而放行。
  if (Object.values(sections).some((value) => value.length === 0)) return null

  return sections
}

// 全形數字先轉半形；不比對單位，見 TECHNICAL.md 的已知缺口說明。
const normalizeDigits = (text: string): string =>
  text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))

type GuardNumberKind = "number" | "percent"

interface ParsedGuardToken {
  kind: GuardNumberKind
  value: number
}

const makeNumberKey = (kind: GuardNumberKind, value: number): string => `${kind}:${value}`

// 一個 token 最多只有一個分隔符號，可能是千分位逗號也可能是小數點（逗號當小數點是常見寫法，
// 例如藥單寫「0,5mg」）。判斷方式跟 src/translate/safetyGuard.ts 的 parseMeasurement 與翻譯品質
// benchmark 的千分位規則一致：分隔符號後面剛好 3 位數字才當千分位去掉，否則一律當小數點解析。
// 同時連同後面的百分比／千分比標記（%、％、‰、persen）一起擷取，讓「百分之五」「5%」「5 persen」落在同一尺度，
// 避免「百分之五」被當成 0.05 後放行「0.05%」這種百倍濃度錯誤。
// Codex review：原本不分青紅皂白把逗號當千分位去掉，「0,5mg」會被吃成 5，跟「5mg」的摘要錯誤配對。
const NUMBER_TOKEN_PATTERN = /\d+(?:[.,]\d+)?(?:[ \t]*(?:[%％‰]|persen(?![a-zA-Z])))?/gi

//
// 千分位只在「整數部分本身像一個千分位開頭」時成立：1～3 位、且不是 0 開頭。
// 「0.125」「0,125」永遠是小數（千分位不會以 0 開頭），舊版把它們吃成 125，摘要寫「125mg」會被判一致；
// 「1234.567」整數部分已經超過 3 位，也不可能是千分位。
// 「1.000」「2,500」仍然歧義（印尼文用點當千分位、用逗號當小數點；中文／英文相反），這裡維持當千分位：
// 原文與輸出用同一個規則解析，寫法一樣就一定配對；寫法被模型改掉（例如「2.500」變「2,5」）時會判不一致、
// 警告使用者自己確認——守門寧可多提醒一次，也不要猜哪個語言的寫法而放行。
const parseNumberToken = (raw: string): number => {
  const match = raw.match(/^(\d+)(?:[.,](\d+))?$/)
  if (!match) return Number.NaN
  const [, whole = "", fraction] = match
  if (fraction === undefined) return Number(whole)
  const couldBeThousands = fraction.length === 3 && whole.length <= 3 && !whole.startsWith("0")
  if (couldBeThousands) return Number(whole + fraction)
  return Number(`${whole}.${fraction}`)
}

const extractNumberTokens = (text: string): { token: string; key: string }[] => {
  const normalized = normalizeDigits(text)
  const matches = normalized.match(NUMBER_TOKEN_PATTERN) ?? []
  return matches
    .map((raw) => {
      const token = raw.trim()
      if (/[ \t]*‰$/.test(token)) {
        const value = parseNumberToken(token.replace(/[ \t]*‰$/, ""))
        if (Number.isNaN(value)) return null
        return { token, key: makeNumberKey("percent", Number((value / 10).toPrecision(12))) }
      }
      if (/(?:[%％]|persen)$/i.test(token)) {
        const value = parseNumberToken(token.replace(/[ \t]*(?:[%％]|persen)$/i, ""))
        if (Number.isNaN(value)) return null
        return { token, key: makeNumberKey("percent", value) }
      }
      const value = parseNumberToken(token)
      if (Number.isNaN(value)) return null
      return { token, key: makeNumberKey("number", value) }
    })
    .filter((item): item is { token: string; key: string } => item !== null)
}

const extractNumberKeys = (text: string): string[] =>
  extractNumberTokens(text).map(({ key }) => key)

// 藥袋原文常用中文數字（「每日三次」），印尼文翻譯則幾乎一定寫成阿拉伯數字（「3 kali sehari」）。
// 只用阿拉伯數字當原文集合的話，印尼文方向的檢查幾乎每張藥袋都會誤報，所以原文額外加入中文數字的值。
// 裸中文整數仍須緊鄰單位、頻率、量詞或區間脈絡（避免「一般」「萬一」「十分」等詞污染允許集合），
// 並支援「半」、省略前導零小數、分數、百分比與萬／億等常見藥袋寫法。
const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  兩: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}
const CHINESE_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
const CHINESE_SECTION_UNITS: Record<string, number> = {
  萬: 10_000,
  万: 10_000,
  億: 100_000_000,
  亿: 100_000_000
}
const CHINESE_DECIMAL_DIGIT_CHARS = "零〇一二三四五六七八九"
const CHINESE_DECIMAL_DIGIT_SET = new Set([...CHINESE_DECIMAL_DIGIT_CHARS])
const CHINESE_NUMERAL_CHARS = "零〇一二兩两三四五六七八九十百千萬万億亿"
const CHINESE_NUMERAL_CHAR_SET = new Set([...CHINESE_NUMERAL_CHARS])
// 統一維護 ASCII 劑量與量測單位，避免前導省略零小數、連續單位判斷與「半＋單位」清單彼此漂移。
const ASCII_DOSE_UNITS =
  "(?:[mM][lLgG]|[mM][cC][gG]|[cC][cC]|[iI][uU]|[kK][gG]|[cC][mM]|[mM][mM]|[uUμµ][gG]|[gGlL])(?![a-zA-Z])"
// 省略整數前導零的中文小數（如「每次點五毫克」「點二五顆」「點五％」）；
// 必須先抓完整個中文字串再檢查是否全為小數數位，排除「晚點一顆」「早點一包」「吃點一碗粥」「痛點一個」等日常／動詞用法，
// 並刻意不收容器量詞（瓶／罐／杯／碗／個等）、裸「滴」，以及高頻動作／餐飲／時間詞（份／噴／下／秒），
// 避免「點一下」「每次點五下」「餐點一份」「甜點一份」「點五秒」「點五噴」被誤判成 0.1／0.5。
const CHINESE_LEADING_DECIMAL_UNITS = `(?:毫克|公克|毫升|微克|公升|公斤|公分|公尺|毫米|湯匙|茶匙|小匙|大匙|小包|大包|單位|膠囊|[顆粒錠片包袋匙量劑丸貼倍升克]|${ASCII_DOSE_UNITS}|[%％‰])`
const CHINESE_LEADING_DECIMAL_PATTERN = new RegExp(
  `(?<![${CHINESE_NUMERAL_CHARS}\\d０-９重缺優特論視焦要賣買看考難熱亮起終地站據節試晚早吃喝多少清盤痛快補紅間慢再先這那加留斑白差黑黃癢輕餐甜糕午])[點点]\\s*([${CHINESE_NUMERAL_CHARS}]+)(?![${CHINESE_NUMERAL_CHARS}])(?=[ \\t]*${CHINESE_LEADING_DECIMAL_UNITS})`,
  "g"
)
// 混寫「阿拉伯數字＋點＋中文小數數位」（如「0 點五毫克」「0 點兩毫克」「1點五毫克」「3 點二五毫克」「0 點五％」「0 點五 persen」），
// 一併納入異常多分隔／全形分隔前導（1,000.5／1.2.3／1.5..2／1．5／1，000）與異常尾段（1點二點三／又／分之／0 點五十）以便原子遮罩，
// 必須於純阿拉伯與純中文擷取之前先處理，否則會漏出 0／1 或放行 10×–100× 過量「5」「50」。
const MIXED_ARABIC_CHINESE_DECIMAL_PATTERN = new RegExp(
  `(?<![\\d０-９])(?<![\\d０-９][.,．，]+)([\\d０-９]+(?:[.,．，]+[\\d０-９]+)*)\\s*[點点]\\s*([${CHINESE_NUMERAL_CHARS}]+(?:\\s*(?:[點点]|分\\s*之|又)\\s*[${CHINESE_NUMERAL_CHARS}]+)*)(?:[ \\t]*([%％‰]|persen(?![a-zA-Z])))?`,
  "gi"
)
// 排除「分鐘」（時長）與「分次／分散／分開／分配／分劑／分別／分包／分組／分兩次」等給藥分割詞，避免「1 點五分次／分包」誤判為鐘點。
const SPLIT_DOSE_AFTER_PATTERN =
  /^[ \t]*分[ \t]*(?:次|散|開|开|配|劑|剂|服|別|别|包|組|组|批|兩|两|二|三|四|五|六|七|八|九|十|\d)/
const MINUTE_SUFFIX_AFTER_PATTERN =
  /^[ \t]*分(?![ \t]*(?:之|鐘|次|散|開|开|配|劑|剂|服|別|别|包|組|组|批|兩|两|二|三|四|五|六|七|八|九|十|\d))/
// 先略過尾端水平空白再切固定長度尾段，避免 Step 5 對整段 before 反覆跑尾錨正則造成 O(N^2)，
// 也避免「早上       1 點二」因空白過多而切掉時段前綴。
const getTrimmedTail = (source: string, offset: number, maxLen: number): string => {
  let end = offset
  while (end > 0 && (source[end - 1] === " " || source[end - 1] === "\t")) end--
  return source.slice(Math.max(0, end - maxLen), end)
}
type PrecedingConnectorKind = "fraction_or_mixed" | "dot" | "numeral" | null
// 精確跳過空白判斷前導連接詞，不使用固定視窗以免「四 分   ...   之 一顆半／點五毫克」截斷「分」；
// 因每段匹配都以非空白字元起頭，同一段空白在單一步驟最多掃描一次，攤銷時間仍為 O(N)。
const getPrecedingConnectorKind = (source: string, offset: number): PrecedingConnectorKind => {
  let end = offset
  while (end > 0 && /\s/.test(source[end - 1] ?? "")) end--
  if (end === 0) return null
  const last = source[end - 1] ?? ""
  if (last === "又") return "fraction_or_mixed"
  if (last === "點" || last === "点") return "dot"
  if (last === "之") {
    let prev = end - 1
    while (prev > 0 && /\s/.test(source[prev - 1] ?? "")) prev--
    return prev > 0 && source[prev - 1] === "分" ? "fraction_or_mixed" : null
  }
  if (CHINESE_NUMERAL_CHAR_SET.has(last) || /[\d０-９]/.test(last)) return "numeral"
  return null
}
const STEP5_IDIOM_YIDIAN_BEFORE_PATTERN = /(?:有|這|那|(?<!每)[晚早]|稍|再|多|少|快|慢|喝|吃)$/
const STEP5_IDIOM_YIXIA_BEFORE_PATTERN =
  /(?:休息|搖|等|看|問|量|擦|揉|拍|拉|停|動|試|想|確認|注意|檢查|稍微|輕輕)$/
// 只收明確表示「鐘點時刻」的一天時段前綴；刻意排除「睡前」「每早」「每晚」「夜間」「早晨」，
// 因為藥袋上「睡前一點五毫克」「睡前一點二五毫克」是指劑量 1.5／1.25，不是凌晨一點。
const TIME_OF_DAY_PREFIX_PATTERN = /(?:早上|上午|中午|下午|傍晚|晚上|清晨|半夜|凌晨)[ \t]*$/
// 連續量測單位前綴（用於排除鐘點拆解：例如「一點五毫克」「一點二五 mg」「一點五 ug」「一點五 mm」一定是小數劑量而非時刻）。
const CONTINUOUS_DOSE_UNIT_AFTER_PATTERN = new RegExp(
  `^[ \\t]*(?:毫克|公克|毫升|微克|公升|公斤|公分|公尺|毫米|${ASCII_DOSE_UNITS})`
)
// 把「點／点」「分之」「又」以及「萬／億」連在一起擷取（允許 OCR 在符號前後或「分之」之間插入空白／換行），
// 並一併捕捉緊接其後的 %／％／‰ 百分比記號，讓「五％」「零點五%」與「百分之五」都落在同一 percent 尺度。
const CHINESE_NUMERAL_TOKEN_PATTERN = new RegExp(
  `[${CHINESE_NUMERAL_CHARS}]+(?:\\s*(?:[點点]|分\\s*之|又)\\s*[${CHINESE_NUMERAL_CHARS}]+)*(?:[ \\t]*[%％‰])?`,
  "g"
)
// 「一顆半」「兩湯匙半」「一個半小時」裡的整數部分被後面的「半」加上了 0.5，必須先整段抽出並遮掉原字，
// 否則「一顆半」會把 1 放進允許集合，讓「每次 1 顆」漏報。
// 「個半」後面本來就會接名詞（一個半月、一個半小時）；其他量詞若「半」後面緊接另一個劑量量詞（如「一次半顆」），
// 代表「半」屬於下一個詞組（一次 + 半顆），用負向預查保留給下面的獨立「半＋量詞」規則處理。
const DOSE_UNIT_HEAD_CHARS = "顆粒錠片包袋匙湯茶滴瓶罐支管盒排格杯碗個"
// 多字元劑量、重量、體積與時間單位需與單字元單位一起納入負向預查及獨立「半＋單位」規則，
// 避免「每日一次半毫升」「每日一次半公升」「每日一次半膠囊」「一顆半小時後吃」把頻率/劑量與後續半單位黏成 1.5 倍以上。
const MULTI_CHAR_DOSE_OR_TIME_UNITS =
  "毫克|公克|毫升|微克|公升|公斤|公分|公尺|毫米|湯匙|茶匙|小匙|大匙|小包|大包|單位|膠囊|小時|鐘頭|分鐘|禮拜|星期"
const SINGLE_CHAR_DOSE_OR_TIME_UNITS = `${DOSE_UNIT_HEAD_CHARS}克升量劑份丸貼噴下秒天日週周月年`
const HALF_FOLLOW_UNITS = `(?:${MULTI_CHAR_DOSE_OR_TIME_UNITS}|[${SINGLE_CHAR_DOSE_OR_TIME_UNITS}]|${ASCII_DOSE_UNITS})`
// 裸中文整數／一般數字必須緊鄰單位、頻率、量詞或數值區間，避免「一般」「一起」「萬一」「千萬」
// 「萬分小心」「十分嚴重」「百分比」「一時頭暈」「百憂解」「萬芳醫院」「零食」等非數詞語污染 rawNumbers、放行 2×–4× 錯誤劑量。
// 刻意排除裸「分」（保留「分鐘」與分數「分之」與鐘點「八點零五分」）、裸「時」（保留「小時」）與裸「度」（避免「一度發燒」誤放行 1），並補入「餐」（「三餐飯後」）。
const CHINESE_NUMERIC_CONTEXT_AFTER_PATTERN = new RegExp(
  `^[ \\t]*(?:${MULTI_CHAR_DOSE_OR_TIME_UNITS}|[${SINGLE_CHAR_DOSE_OR_TIME_UNITS}餐次回遍位名種項條行號樓室歲岁倍點点滴]|${ASCII_DOSE_UNITS}|[%％‰]|(?:至|到|或|[~～\\-－])[ \\t]*(?:[${CHINESE_NUMERAL_CHARS}]|\\d|半))`
)
// 照片 OCR 常在數字、量詞與「半」之間插入空白或換行（例如「每次一顆 半」「每次一顆\n半」「每次一 顆半」），
// 必須原子性地當作完整「1.5」處理，避免漏出整數 1 放行劑量錯誤。
// 注意「點／点」刻意不列入此處量詞：「早上八點半一顆」「一點半」是時刻（8:30、1:30）而不是 8.5／1.5 劑量，
// 也不額外抽出 30 分以免放行「每次 30 顆」這種倍數級誤譯。
// 開頭加負向後顧 (?<![中文數字]) 防止長串連續中文數字在後方沒有「半」時觸發 O(N^2) 回溯（Polynomial ReDoS）。
const CHINESE_UNIT_PLUS_HALF_PATTERN = new RegExp(
  `(?<![${CHINESE_NUMERAL_CHARS}])([${CHINESE_NUMERAL_CHARS}]+)\\s*(?:個\\s*半|(?:${MULTI_CHAR_DOSE_OR_TIME_UNITS}|${ASCII_DOSE_UNITS}|[${DOSE_UNIT_HEAD_CHARS}量劑份丸貼噴下秒升天日週周月年歲岁克次倍])\\s*半(?!\\s*${HALF_FOLLOW_UNITS}))`,
  "g"
)
const CHINESE_DIRECT_HALF_PATTERN = new RegExp(
  `(?<![${CHINESE_NUMERAL_CHARS}])([${CHINESE_NUMERAL_CHARS}]+)\\s*半(?!\\s*${HALF_FOLLOW_UNITS})`,
  "g"
)
// 照片 OCR 常在「半」和後面的單位之間留下空白或換行（如「每日一次半\n毫升」「每日一次半 mg」），
// 因此負向預查與獨立「半＋單位」規則必須一致允許中間出現空白字元。
const STANDALONE_HALF_UNIT_PATTERN = new RegExp(`半\\s*${HALF_FOLLOW_UNITS}`, "g")

const parseChineseNumeral = (raw: string): number | null => {
  const chars = [...raw]
  if (chars.length === 0) return null
  // 沒有單位字的連續數字（常見於年份「二〇二六」）是逐位寫法，但「兩三」「一兩」「三四」這類口語連寫
  // 在藥袋上通常是概數區間（2–3 顆、1–2 天），不是 23 或 12；含「兩／两」或兩字相鄰遞增寫法一律保守排除。
  if (chars.length > 1 && chars.every((ch) => ch in CHINESE_DIGITS)) {
    if (chars.some((ch) => ch === "兩" || ch === "两")) return null
    const [c0, c1] = chars
    if (chars.length === 2 && c0 !== undefined && c1 !== undefined) {
      const first = CHINESE_DIGITS[c0]
      const second = CHINESE_DIGITS[c1]
      if (first !== undefined && second !== undefined && first >= 1 && second === first + 1) {
        return null
      }
    }
    return Number(chars.map((ch) => CHINESE_DIGITS[ch]).join(""))
  }
  let total = 0
  let section = 0
  let current = 0
  let hasPendingNonZeroDigit = false
  // 記錄最近一個沒有被「零／〇」隔開的位值單位（十／百／千／萬／億），讓「一百五」(=150)、
  // 「一千五」(=1500)、「一萬五」(=15000) 這類省略尾字位值的常見簡稱保留正確進位，不被誤算成 105。
  let lastUnit: number | null = null
  for (const ch of chars) {
    const sectionUnit = CHINESE_SECTION_UNITS[ch]
    if (sectionUnit !== undefined) {
      const base = section + current
      total += (base === 0 ? 1 : base) * sectionUnit
      section = 0
      current = 0
      hasPendingNonZeroDigit = false
      lastUnit = sectionUnit
      continue
    }
    const unit = CHINESE_UNITS[ch]
    if (unit !== undefined) {
      // 「十二」開頭沒有係數時代表 1×10。
      section += (current === 0 ? 1 : current) * unit
      current = 0
      hasPendingNonZeroDigit = false
      lastUnit = unit
    } else {
      const digit = CHINESE_DIGITS[ch]
      if (digit === undefined) return null
      if (digit === 0) {
        // 含單位的數字中不該在非零係數後緊接「零」（如「一百五零」），保守排除不放行。
        if (hasPendingNonZeroDigit) return null
        current = 0
        lastUnit = null
        continue
      }
      // 含單位的數字若出現連續兩個非零數字（如「一百五六」），語意不明確，保守排除不放行。
      if (hasPendingNonZeroDigit) return null
      current = digit
      hasPendingNonZeroDigit = true
    }
  }
  const trailingValue =
    hasPendingNonZeroDigit && lastUnit !== null ? current * (lastUnit / 10) : current
  return total + section + trailingValue
}

const parseSimpleChineseDecimalOrInt = (raw: string): number | null => {
  if (raw.length === 0 || /分之|又/.test(raw)) return null
  const parts = raw.split(/[點点]/)
  if (parts.length === 1) return parseChineseNumeral(raw)
  // 中文小數只接受單一小數點且小數部分全為逐位數字（如「零點五」→ 0.5、「一點二五」→ 1.25）；
  // 若小數部分含單位字或有多個「點」，整段排除而不拆出子元件，寧可多提醒核對也絕不放行倍數級誤差。
  if (parts.length !== 2) return null
  const [intPart = "", fracPart = ""] = parts
  const fracChars = [...fracPart]
  if (intPart.length === 0 || fracChars.length === 0) return null
  if (!fracChars.every((ch) => ch in CHINESE_DIGITS)) return null
  const whole = parseChineseNumeral(intPart)
  if (whole === null) return null
  const fraction = fracChars.map((ch) => CHINESE_DIGITS[ch]).join("")
  return Number(`${whole}.${fraction}`)
}

const parseChineseFraction = (raw: string): ParsedGuardToken | null => {
  const parts = raw.split("分之")
  if (parts.length !== 2) return null
  const [denomRaw = "", numerRaw = ""] = parts
  const numer = parseSimpleChineseDecimalOrInt(numerRaw)
  if (numer === null) return null
  // 「百分之X」對應阿拉伯數字的「X%」，「千分之X」對應「(X/10)%」，與阿拉伯比例記號維持同一百分比尺度，
  // 不可直接除成 0.05 而放行「0.05%」這種百倍濃度誤差。
  if (denomRaw === "百" || denomRaw === "一百") {
    return { kind: "percent", value: numer }
  }
  if (denomRaw === "千" || denomRaw === "一千") {
    return { kind: "percent", value: Number((numer / 10).toPrecision(12)) }
  }
  const denom = parseSimpleChineseDecimalOrInt(denomRaw)
  if (denom === null || denom === 0) return null
  return { kind: "number", value: numer / denom }
}

const parseChineseNumeralToken = (raw: string): ParsedGuardToken | null => {
  // 先檢查尾隨的 %／％／‰ 記號（如「五％」「零點五%」），再壓掉 OCR 在複合中文數字裡插入的空白與換行。
  const trimmed = raw.trim()
  if (trimmed.endsWith("‰")) {
    const inner = parseChineseNumeralToken(trimmed.slice(0, -1))
    if (inner === null || inner.kind !== "number") return null
    return { kind: "percent", value: Number((inner.value / 10).toPrecision(12)) }
  }
  if (trimmed.endsWith("%") || trimmed.endsWith("％")) {
    const inner = parseChineseNumeralToken(trimmed.slice(0, -1))
    if (inner === null || inner.kind !== "number") return null
    return { kind: "percent", value: inner.value }
  }
  const compact = trimmed.replace(/\s+/g, "")
  if (compact.includes("又")) {
    // 帶分數（如「一又二分之一」→ 1.5）：整數部分不能再含小數點或分數，不合法組合一律排除不拆出子元件。
    const mixedParts = compact.split("又")
    if (mixedParts.length !== 2) return null
    const [wholeRaw = "", fractionRaw = ""] = mixedParts
    if (wholeRaw.length === 0 || /[點点]|分之/.test(wholeRaw)) return null
    const whole = parseChineseNumeral(wholeRaw)
    const fraction = parseChineseFraction(fractionRaw)
    if (whole === null || fraction === null || fraction.kind !== "number") return null
    return { kind: "number", value: whole + fraction.value }
  }
  if (compact.includes("分之")) return parseChineseFraction(compact)
  const parsed = parseSimpleChineseDecimalOrInt(compact)
  return parsed === null ? null : { kind: "number", value: parsed }
}

const DISCRETE_DOSE_CLASSIFIER_AFTER_PATTERN = new RegExp(`^[ \\t]*[${DOSE_UNIT_HEAD_CHARS}次]`)

// 區分中文時間點＋劑量／分鐘（如「早上八點一顆」「八點一顆」「晚上九點兩顆」「八點零五分」）與小數（如「一點五顆」「八點五毫克」）：
// 時間點必須拆成獨立的「小時」與「劑量／分鐘」，不可合併成 8.1 或 9.2 放行錯誤劑量。
const tryExtractClockTimeKeys = (token: string, before: string, after: string): string[] | null => {
  if (/[%％‰]$/.test(token)) return null
  const compact = token.replace(/\s+/g, "")
  if (compact.includes("分之") || compact.includes("又")) return null
  const parts = compact.split(/[點点]/)
  if (parts.length !== 2) return null
  const [hourRaw = "", tailRaw = ""] = parts
  const hourVal = parseChineseNumeral(hourRaw)
  if (hourVal === null || !Number.isInteger(hourVal) || hourVal < 1 || hourVal > 24) return null

  // 後方緊接連續量測單位（如「一點五毫克」「一點二五 mg」）時必為小數劑量，絕不可拆成鐘點＋整數（否則 1.25 會放行 25）。
  if (CONTINUOUS_DOSE_UNIT_AFTER_PATTERN.test(after)) return null

  // 排除「分鐘」（時長）與「分次／分散／分開／分包／分兩次」等給藥分割詞，避免「早上一點二分包／分兩次」誤拆成鐘點。
  if (SPLIT_DOSE_AFTER_PATTERN.test(after)) return null
  const hasMinuteSuffix = MINUTE_SUFFIX_AFTER_PATTERN.test(after)
  // 沒有「分」字時，兩位以上尾段（如「一點二五」）與「一點五／兩點五」（中文口語 8:05 會說八點零五而非八點五）
  // 應交回小數解析器處理，避免「早上一點五單位／顆／湯匙／ug」被誤拆成鐘點並放行 3.3× 過量劑量「5」。
  if (!hasMinuteSuffix && (tailRaw.length > 1 || tailRaw === "五")) return null

  const isClockTime =
    TIME_OF_DAY_PREFIX_PATTERN.test(before) ||
    /[兩两]/.test(tailRaw) ||
    hasMinuteSuffix ||
    (DISCRETE_DOSE_CLASSIFIER_AFTER_PATTERN.test(after) && tailRaw.length === 1)
  if (!isClockTime) return null

  const keys = [makeNumberKey("number", hourVal)]
  const tailVal = parseChineseNumeral(tailRaw)
  if (tailVal !== null && !Number.isNaN(tailVal)) {
    keys.push(makeNumberKey("number", tailVal))
  }
  return keys
}

const extractMixedArabicChineseDecimals = (text: string): { keys: string[]; remaining: string } => {
  const keys: string[] = []
  const remaining = text.replace(
    MIXED_ARABIC_CHINESE_DECIMAL_PATTERN,
    (
      full,
      wholeRaw: string,
      fracRaw: string,
      percentSuffix: string | undefined,
      offset: number,
      source: string
    ) => {
      const compactFrac = fracRaw.replace(/\s+/g, "")
      const fracChars = [...compactFrac]
      // 前方緊接「分之／又」（如「四 分之 1 點五毫克」）、無前導整數的小數點（如「.5 點五毫克」／「．0 點五毫克」）、
      // 異常前導（含多分隔／全形分隔如「1,000.5 點五」「1.2.3 點五」「1.5..2 點一」「1．5 點五」「1，000 點五」）、
      // 複合尾段（如「1點二點三」「1點二又二分之一」「0點五分之二」「0 點五十」），或多位數含口語「兩／两」（如「0 點兩三」），
      // 整段遮罩並採 fail-closed 不吐出任何子數字，避免後續規則誤撈或捏造 5／50／0.3／2.1。
      const prevChar = offset > 0 ? (source[offset - 1] ?? "") : ""
      const prev2Char = offset > 1 ? (source[offset - 2] ?? "") : ""
      const isBareLeadingDot =
        (prevChar === "." || prevChar === "．") &&
        (offset < 2 || /[\s.,．，、。：；！？!?;:()（）「」『』[\]{}\-—–a-zA-Z]/.test(prev2Char))
      if (
        isBareLeadingDot ||
        getPrecedingConnectorKind(source, offset) === "fraction_or_mixed" ||
        /[.,．，]/.test(wholeRaw) ||
        !fracChars.every((ch) => ch in CHINESE_DIGITS) ||
        (fracChars.length > 1 && fracChars.some((ch) => ch === "兩" || ch === "两"))
      ) {
        return " "
      }
      const after = source.slice(offset + full.length)
      const whole = normalizeDigits(wholeRaw)
      const hourVal = Number(whole)
      const hasMinuteSuffix = MINUTE_SUFFIX_AFTER_PATTERN.test(after)
      const hasSplitDoseSuffix = SPLIT_DOSE_AFTER_PATTERN.test(after)
      const beforeTail = getTrimmedTail(source, offset, 8)
      // 百分比（如「1 點五% 分次」「早上 1 點二％」「1 點二%瓶」「早上 1 點二 persen」）與分包／分兩次皆不是鐘點時刻；
      // 鐘點（如「8點一顆」「晚上 9 點兩顆」「早上 8 點五分」）保留原字串不誤轉為 8.1／9.2／8.5：
      // 離散量詞由後續分別抽出小時與量詞數字，裸「分」則維持保守不轉小數也不額外放行分鐘數。
      const isClockLike =
        !percentSuffix &&
        !hasSplitDoseSuffix &&
        Number.isInteger(hourVal) &&
        hourVal >= 1 &&
        hourVal <= 24 &&
        !CONTINUOUS_DOSE_UNIT_AFTER_PATTERN.test(after) &&
        (hasMinuteSuffix ||
          (fracChars.length === 1 &&
            compactFrac !== "五" &&
            (TIME_OF_DAY_PREFIX_PATTERN.test(beforeTail) ||
              DISCRETE_DOSE_CLASSIFIER_AFTER_PATTERN.test(after))))
      if (isClockLike) {
        return full
      }
      const fracDigits = fracChars.map((ch) => CHINESE_DIGITS[ch]).join("")
      const value = Number(`${whole}.${fracDigits}`)
      if (!Number.isNaN(value)) {
        if (percentSuffix === "‰") {
          keys.push(makeNumberKey("percent", Number((value / 10).toPrecision(12))))
        } else if (percentSuffix !== undefined) {
          keys.push(makeNumberKey("percent", value))
        } else {
          keys.push(makeNumberKey("number", value))
        }
      }
      return " "
    }
  )
  return { keys, remaining }
}

const extractChineseNumeralKeys = (text: string): string[] => {
  const keys: string[] = []
  let remaining = text

  // 1. 先抽出「<整數><量詞>半」（如「一顆半」→ 1.5、「兩湯匙半」→ 2.5、「一個半小時」→ 1.5），避免整數被單獨拆出。
  // 若前面緊接「點／点／分之／又」（允許中間有空白），代表這段是中文小數、分數或帶分數的尾段（如「零點 五顆 半小時」），
  // 不得從中截出整數部分而漏掉小數點或分數。
  remaining = remaining.replace(
    CHINESE_UNIT_PLUS_HALF_PATTERN,
    (full, numRaw: string, offset: number, source: string) => {
      const prevKind = getPrecedingConnectorKind(source, offset)
      if (prevKind === "fraction_or_mixed" || prevKind === "dot") {
        return full
      }
      const base = parseSimpleChineseDecimalOrInt(numRaw)
      if (base !== null && Number.isInteger(base)) {
        keys.push(makeNumberKey("number", base + 0.5))
      }
      return " "
    }
  )

  // 2. 處理直接相連的「一半」（0.5）或其他「<數字>半」（整段遮掉避免拆出 1），同樣避開小數／分數尾段。
  remaining = remaining.replace(
    CHINESE_DIRECT_HALF_PATTERN,
    (full, numRaw: string, offset: number, source: string) => {
      const prevKind = getPrecedingConnectorKind(source, offset)
      if (prevKind === "fraction_or_mixed" || prevKind === "dot") {
        return full
      }
      if (numRaw === "一") {
        keys.push(makeNumberKey("number", 0.5))
      }
      return " "
    }
  )

  // 3. 獨立的「半顆」「半包」「半小時」代表 0.5。
  remaining = remaining.replace(STANDALONE_HALF_UNIT_PATTERN, () => {
    keys.push(makeNumberKey("number", 0.5))
    return " "
  })

  // 4. 省略前導零的中文小數（如「每次點五毫克」→ 0.5）；
  // - 前方緊接數字（如「一 點五毫克」）交回 Step 5 完整解析；
  // - 前方緊接「分之／又」（如「四 分之 點五毫克」「百分之 點五毫克」「一又 點五毫克」）必須直接遮罩為 fail-closed，
  //   不可保留給 Step 5，否則 Step 5 會從殘段「點五毫克」抽出 5／25／5% 放行 10×–100× 過量。
  remaining = remaining.replace(
    CHINESE_LEADING_DECIMAL_PATTERN,
    (full, fracRaw: string, offset: number, source: string) => {
      const prevKind = getPrecedingConnectorKind(source, offset)
      if (prevKind === "fraction_or_mixed") {
        return " "
      }
      if (prevKind === "numeral") {
        return full
      }
      const after = source.slice(offset + full.length)
      const percentMatch = after.match(/^[ \t]*([%％‰])/)
      const percentSuffix = percentMatch?.[1]
      // 僅對非「含有／還有」、無連續劑量單位且無百分比記號的「有點一<離散量詞>」（如「有點一顆」）略過，
      // 讓「有點五%／有點五‰／有點五顆／有點二五顆／含有點五毫克／還有點五毫克」仍按 0.x 解析，
      // 絕不退回 Step 5 漏出 10×–100× 過量「5」「25」「5%」。
      const prevChar = offset > 0 ? (source[offset - 1] ?? "") : ""
      const prev2Char = offset > 1 ? (source[offset - 2] ?? "") : ""
      if (
        prevChar === "有" &&
        prev2Char !== "含" &&
        prev2Char !== "還" &&
        fracRaw === "一" &&
        !percentSuffix &&
        !CONTINUOUS_DOSE_UNIT_AFTER_PATTERN.test(after)
      ) {
        return full
      }
      const fracChars = [...fracRaw]
      if (!fracChars.every((ch) => CHINESE_DECIMAL_DIGIT_SET.has(ch))) {
        return full
      }
      const fracDigits = fracChars.map((ch) => CHINESE_DIGITS[ch]).join("")
      const value = Number(`0.${fracDigits}`)
      if (!Number.isNaN(value)) {
        if (percentSuffix === "‰") {
          keys.push(makeNumberKey("percent", Number((value / 10).toPrecision(12))))
        } else if (percentSuffix === "%" || percentSuffix === "％") {
          keys.push(makeNumberKey("percent", value))
        } else {
          keys.push(makeNumberKey("number", value))
        }
      }
      return " "
    }
  )

  // 5. 其餘整數、小數、分數、百分比、帶分數與時間點（如「早上八點一顆」拆成 8 與 1）。
  for (const match of remaining.matchAll(CHINESE_NUMERAL_TOKEN_PATTERN)) {
    const token = match[0]
    const offset = match.index ?? 0
    // Step 4 不含瓶／罐／滴／次，若遇到「四 分之 點五 瓶／滴／次」或「一又 點五 瓶」，
    // 不可讓 Step 5 從殘段抽出整數 5／25 放行 10×–100× 過量。
    if (getPrecedingConnectorKind(remaining, offset) === "dot") {
      let dotEnd = offset
      while (dotEnd > 0 && /\s/.test(remaining[dotEnd - 1] ?? "")) dotEnd--
      if (getPrecedingConnectorKind(remaining, dotEnd - 1) === "fraction_or_mixed") {
        continue
      }
    }
    const beforeTail = getTrimmedTail(remaining, offset, 8)
    const after = remaining.slice(offset + token.length)
    const clockKeys = tryExtractClockTimeKeys(token, beforeTail, after)
    if (clockKeys !== null) {
      keys.push(...clockKeys)
      continue
    }
    const compactToken = token.replace(/\s+/g, "")
    // 排除常見非數詞慣用語（「萬一」「萬一十毫克」「有一點」「這一點」「晚一點」「多喝一點」「休息一下」「搖一下」），
    // 避免「萬一量血壓」放行 11000 或「這一點二位」放行 1.2（「一萬一千」開頭為「一」不受影響）。
    if (compactToken.startsWith("萬一") || compactToken.startsWith("万一")) continue
    if (
      !(compactToken !== "一" && CONTINUOUS_DOSE_UNIT_AFTER_PATTERN.test(after)) &&
      ((compactToken === "一" && /^[ \t]*[點点]/.test(after)) ||
        compactToken.startsWith("一點") ||
        compactToken.startsWith("一点"))
    ) {
      if (STEP5_IDIOM_YIDIAN_BEFORE_PATTERN.test(beforeTail)) continue
    }
    if (
      compactToken === "一" &&
      /^[ \t]*下/.test(after) &&
      STEP5_IDIOM_YIXIA_BEFORE_PATTERN.test(beforeTail)
    ) {
      continue
    }
    // 裸中文數字（不含 分之／又／%／％／‰／點）必須有單位／頻率／量詞／區間脈絡，
    // 防止「一般」「一起」「千萬」「萬分小心」「十分嚴重」「百分比」「百憂解」「萬芳醫院」「零食」等一般詞彙污染 rawNumbers。
    const isInherentNumericExpression = /分\s*之|又|[%％‰]/.test(token)
    const isDecimalExpression = /[點点]/.test(token)
    if (
      !isInherentNumericExpression &&
      !isDecimalExpression &&
      !CHINESE_NUMERIC_CONTEXT_AFTER_PATTERN.test(after)
    ) {
      continue
    }
    const parsed = parseChineseNumeralToken(token)
    if (parsed !== null && !Number.isNaN(parsed.value)) {
      keys.push(makeNumberKey(parsed.kind, parsed.value))
    }
  }

  return keys
}

const MISMATCH_SUMMARY_TEXT =
  "摘要中的數字與辨識原文不一致，請以辨識原文為準並向藥師確認。\n" +
  "Angka pada ringkasan tidak konsisten dengan teks asli, harap merujuk ke teks asli " +
  "dan konfirmasi ke apoteker."

const MISMATCH_CONFIRM_NOTE =
  "中文摘要的數字與辨識原文不一致，已用辨識原文為準，請另外確認。\n" +
  "Angka pada ringkasan bahasa Mandarin tidak konsisten dengan teks asli; " +
  "teks asli digunakan sebagai acuan, harap konfirmasi ulang."

// 避免異常輸出塞滿數百個數字 token 或超長單一 token 時把警告文字撐爆 LINE 5,000 字上限、進而截斷後方的確認警語。
const MAX_WARNING_TOKENS = 8
const MAX_WARNING_TOKEN_LENGTH = 32

const truncateWarningToken = (token: string): string =>
  token.length > MAX_WARNING_TOKEN_LENGTH ? `${token.slice(0, MAX_WARNING_TOKEN_LENGTH)}…` : token

// 印尼文翻譯的數字對不上原文時，放在譯文最前面的警告；列出具體是哪些數字，看護才知道要核對哪裡。
const buildTranslationWarning = (tokens: string[]): string => {
  const shown = tokens.slice(0, MAX_WARNING_TOKENS).map(truncateWarningToken)
  const idList =
    tokens.length > MAX_WARNING_TOKENS
      ? `${shown.join(", ")} (+${tokens.length - MAX_WARNING_TOKENS} lainnya)`
      : shown.join(", ")
  const zhList =
    tokens.length > MAX_WARNING_TOKENS
      ? `${shown.join("、")}等（共 ${tokens.length} 個）`
      : shown.join("、")
  return (
    `⚠️ Angka berikut tidak ditemukan di teks asli: ${idList}. ` +
    "Jangan langsung mengikuti angka ini; harap tanyakan ke keluarga atau apoteker.\n" +
    `⚠️ 印尼文翻譯中的數字在辨識原文裡找不到：${zhList}，請家屬協助核對。`
  )
}

const TRANSLATION_MISMATCH_CONFIRM_NOTE =
  "印尼文翻譯的數字與辨識原文不一致，請家屬協助確認。\n" +
  "Angka pada terjemahan bahasa Indonesia tidak konsisten dengan teks asli; harap konfirmasi ulang."

interface MismatchDetail {
  summary: boolean
  // 印尼文翻譯裡對不上的原始 token（去重、保留出現順序），空陣列代表譯文數字一致。
  translationTokens: string[]
}

const rebuildWithMismatch = (sections: PhotoSections, mismatch: MismatchDetail): string => {
  const notes: string[] = []
  if (mismatch.summary) notes.push(MISMATCH_CONFIRM_NOTE)
  if (mismatch.translationTokens.length > 0) notes.push(TRANSLATION_MISMATCH_CONFIRM_NOTE)
  // extractSections 已經擋掉空字串，這裡只需要判斷「無」（prompt 規定沒有疑慮時的固定寫法）。
  const confirmNote =
    sections.需要確認的地方 === "無"
      ? notes.join("\n")
      : [sections.需要確認的地方, ...notes].join("\n")

  // 為什麼印尼文譯文是「前面加警告」而不是像中文摘要那樣整段替換：家屬看得懂辨識原文，摘要沒了還能看原文；
  // 看護通常看不懂中文原文，譯文整段拿掉就什麼都沒有了，而且民國年轉西元這類合理改寫也會觸發。
  // 把對不上的數字點名放在最前面，看護在讀到劑量之前就會先看到「不要直接照這個數字」。
  const translation =
    mismatch.translationTokens.length > 0
      ? `${buildTranslationWarning(mismatch.translationTokens)}\n${sections.印尼文翻譯}`
      : sections.印尼文翻譯
  const summary = mismatch.summary ? MISMATCH_SUMMARY_TEXT : sections.中文摘要

  return (
    `${RAW_HEADER}\n${sections.辨識原文}\n\n` +
    `${ID_HEADER}\n${translation}\n\n` +
    `${SUMMARY_HEADER}\n${summary}\n\n` +
    `${CONFIRM_HEADER}\n${confirmNote}`
  )
}

// 判斷是否為「雖然輸出完整四段，但模型實際上認定照片模糊並請使用者重拍」。
// 避免誤傷正常藥袋上只有某一小欄位寫「無法辨識有效日期」的情況，因此僅比對完整提示或純無法辨識原文。
export const isUnclearPhotoResult = (sections: PhotoSections, rawText: string): boolean => {
  if (rawText.includes(PHOTO_UNCLEAR_PROMPT_HINT)) return true
  if (sections.需要確認的地方.includes("請重新拍攝")) return true

  const normalizedRaw = sections.辨識原文.replace(/[（()）。.！!？?\s]/g, "")
  return UNCLEAR_RAW_ONLY_VALUES.has(normalizedRaw)
}

// 子句層級否定詞防護：先依句界切句，再依逗號切子句；
// 同一句內一旦出現否定詞，後續未帶顯式轉折／肯定引導詞的列舉子句仍延續否定作用域，
// 避免「請勿於飯前，空腹服用」「Jangan diminum sebelum makan, perut kosong atau sebelum tidur」漏出禁忌綠標；
// 「別」排除常見非否定詞（特別／分別／區別／個別／差別／類別／性別／識別／級別／辨別／科別／判別／鑑別／別名），避免誤抑正常用藥提醒。
const TIMING_HARD_SENTENCE_SPLIT_PATTERN = /[。\n；;！？!?]/
const TIMING_ABBREVIATION_TOKENS = new Set([
  "tab",
  "cap",
  "no",
  "dr",
  "min",
  "maks",
  "max",
  "dlm",
  "dgn",
  "pd",
  "tgl",
  "utk",
  "sblm",
  "tdk",
  "jgn",
  "dll",
  "dsb",
  "etc",
  "vs",
  "mr",
  "mrs",
  "ms",
  "prof",
  "apt"
])
const TIMING_SUBCLAUSE_SPLIT_PATTERN = /[，,]/
const ZH_TIMING_CLAUSE_NEGATION_PATTERN =
  /(?:請勿|切勿|勿|不可|不要|不宜|不准|不許|不吃|不服|不行|不是|不適合|不適宜|無須|無需|忌|切忌|禁|禁止|避免|不能|不需|不用|不必|不得|停用|停服|停吃|停止|暫停|(?<![特分區個差類性識級辨科判鑑])別(?!名)|不應|不建議)/
const ID_TIMING_CLAUSE_NEGATION_PATTERN =
  /\b(?:janganlah|jangan|jgn|dilarang|dihindari|menghindari|hindari|tanpa|bukan|hentikan|stop|pantang|(?:tidak|tak|tdk|gak|ga|nggak)\s+(?:boleh|perlu|dianjurkan|disarankan|usah|diminum|baik|bisa|aman|sebelum|sesudah|saat|pada|di|ketika|waktu))\b/i
const ZH_CLAUSE_CONTRAST_RESET_PATTERN =
  /^\s*(?:但(?:是)?|不過|然而|而是|請|改(?:為|在|成|於|用|吃|服|早|中|晚|飯|餐|睡)|應該|應|建議|宜|可於|可以)/
const ID_CLAUSE_CONTRAST_RESET_PATTERN =
  /^\s*(?:tetapi|tapi|melainkan|namun|akan\s+tetapi|sebaiknya|seharusnya|dianjurkan|harus|boleh|silakan)\b/i

// 保守判斷 ASCII 句點是否為真實句界，避免 s.d.／tab.／No.／p.m.／1.／... 提前切斷否定作用域。
const isSentenceBoundaryDot = (segment: string, dotIndex: number): boolean => {
  const prev = segment[dotIndex - 1]
  const next = segment[dotIndex + 1]
  if (prev === "." || next === ".") return false
  if (next !== undefined && /\d/.test(next)) return false
  if (prev !== undefined && /\d/.test(prev)) return false

  let wordStart = dotIndex
  while (wordStart > 0) {
    const ch = segment[wordStart - 1]
    if (ch === undefined || !/[A-Za-z]/.test(ch)) break
    wordStart -= 1
  }
  const prevWord = segment.slice(wordStart, dotIndex)
  // 單字母（如 s.d.、a.m.、p.m.）與已知醫療／印尼文縮寫一律不切句。
  if (prevWord.length === 1) return false
  if (prevWord.length > 1 && TIMING_ABBREVIATION_TOKENS.has(prevWord.toLowerCase())) return false

  // 以索引往前掃描維持 O(N)，僅在行尾、漢字（支援中印混排無空白）或空白＋大寫字母／漢字處切句。
  if (next === undefined) return true
  if (/[\u4e00-\u9fff]/.test(next)) return true
  if (!/\s/.test(next)) return false
  let cursor = dotIndex + 1
  while (cursor < segment.length) {
    const ch = segment[cursor]
    if (ch === undefined || !/\s/.test(ch)) break
    cursor += 1
  }
  const afterSpaces = segment[cursor]
  if (afterSpaces === undefined) return true
  return /[A-Z\u4e00-\u9fff]/.test(afterSpaces)
}

const splitTimingSentences = (text: string): string[] => {
  const sentences: string[] = []
  for (const segment of text.split(TIMING_HARD_SENTENCE_SPLIT_PATTERN)) {
    if (!segment) continue
    let start = 0
    for (let i = 0; i < segment.length; i += 1) {
      if (segment[i] !== "." || !isSentenceBoundaryDot(segment, i)) continue
      const piece = segment.slice(start, i)
      if (piece) sentences.push(piece)
      start = i + 1
    }
    const tail = segment.slice(start)
    if (tail) sentences.push(tail)
  }
  return sentences
}

interface TimingRule {
  label: string
  zhPattern: RegExp
  idPattern?: RegExp
}

const TIMING_RULES: readonly TimingRule[] = [
  {
    label: "飯前 / Sebelum makan",
    zhPattern: /(?:飯|餐|早餐|午餐|晚餐)前/g,
    idPattern: /\bsebelum\s+makan\b/gi
  },
  {
    label: "飯後 / Sesudah makan",
    zhPattern: /(?:飯|餐|早餐|午餐|晚餐)後/g,
    idPattern: /\b(?:sesudah|setelah)\s+makan\b/gi
  },
  {
    label: "隨餐 / Saat makan",
    zhPattern: /隨餐/g,
    idPattern: /\b(?:saat|bersama|sewaktu)\s+makan\b/gi
  },
  {
    label: "空腹 / Perut kosong",
    zhPattern: /空腹/g,
    idPattern: /\bperut\s+kosong\b/gi
  },
  {
    label: "睡前 / Sebelum tidur",
    zhPattern: /睡前/g,
    idPattern: /\bsebelum\s+tidur\b/gi
  },
  {
    label: "早中晚 / Pagi・Siang・Malam",
    zhPattern: /早\s*[、,，/・]?\s*中\s*[、,，/・]?\s*晚/g
  },
  {
    label: "三餐 / Pagi・Siang・Malam",
    zhPattern: /三餐/g
  },
  {
    label: "早晚 / Pagi & Malam",
    zhPattern: /早\s*[、,，/・]?\s*晚/g
  },
  {
    label: "早上 / Pagi",
    zhPattern: /早(?:上|餐)/g,
    idPattern: /\bpagi\b/gi
  },
  {
    label: "中午 / Siang",
    zhPattern: /中(?:午|餐)/g,
    idPattern: /\bsiang\b/gi
  },
  {
    label: "傍晚 / Sore",
    zhPattern: /傍晚|下午/g,
    idPattern: /\bsore\b/gi
  },
  {
    label: "晚上 / Malam",
    zhPattern: /晚(?:上|餐)/g,
    idPattern: /\bmalam\b/gi
  }
]

const DOSAGE_UNIT_PATTERN =
  /\d+(?:[.,]\d+)?\s*(?:(?:mg|mcg|g|ml|cc|IU)(?![A-Za-z])|顆|粒|錠|包|匙|滴|噴|片|支|袋|單位)/i
const FREQUENCY_PATTERN =
  /(?:每日|每天|一天|一日|每\s*\d+\s*小時|一次|每次|早中晚|早晚|睡前|(?:飯|餐|早餐|午餐|晚餐)[前後]|空腹|隨餐).{0,16}(?:[一二三四五六七八九十半\d]+(?:[.,]\d+)?\s*(?:次|顆|粒|錠|包|匙|滴|噴|片|支|袋|小時|天|mg|mcg|ml|cc)|服用)/i
const SHORT_RATE_PATTERN = /[一二三四五六七八九十半\d]+\s*(?:次|顆|粒|錠|包)\s*(?:\/|每|日|天)/

const MAX_DOSAGE_LINES = 6
const MAX_DOSAGE_LINE_LENGTH = 80

const isClauseNegated = (clause: string, lang: "zh" | "id"): boolean =>
  lang === "zh"
    ? ZH_TIMING_CLAUSE_NEGATION_PATTERN.test(clause)
    : ID_TIMING_CLAUSE_NEGATION_PATTERN.test(clause)

const isClauseContrastReset = (clause: string, lang: "zh" | "id"): boolean =>
  lang === "zh"
    ? ZH_CLAUSE_CONTRAST_RESET_PATTERN.test(clause)
    : ID_CLAUSE_CONTRAST_RESET_PATTERN.test(clause)

const scanTimingMatches = (
  text: string,
  pattern: RegExp,
  lang: "zh" | "id"
): { matched: boolean; negated: boolean } => {
  const matcher = new RegExp(pattern.source, pattern.flags)
  let matched = false
  let negated = false
  for (const sentence of splitTimingSentences(text)) {
    if (!sentence) continue
    let negatedInSentence = false
    for (const subClause of sentence.split(TIMING_SUBCLAUSE_SPLIT_PATTERN)) {
      if (!subClause) continue
      const selfNegated = isClauseNegated(subClause, lang)
      if (selfNegated) {
        negatedInSentence = true
      } else if (negatedInSentence && isClauseContrastReset(subClause, lang)) {
        // 僅在出現顯式轉折或肯定引導詞（如「請飯後服用」「tetapi sesudah makan」）時才結束前段否定作用域。
        negatedInSentence = false
      }
      // pattern 帶有 g flag，逐子句重用前必須歸零 lastIndex，避免前一子句匹配後漏掃下一子句。
      matcher.lastIndex = 0
      if (!matcher.test(subClause)) continue
      if (negatedInSentence) {
        negated = true
      } else {
        matched = true
      }
    }
  }
  return { matched, negated }
}

// 從照片結構化段落抽取高可讀的時段標籤與原文劑量節錄。
// 數字片段只取自「辨識原文」且在 numberMismatch 時留空，不從摘要推估或拼湊跨句數字。
export const extractMedicationHighlights = (
  sections: PhotoSections,
  options?: { numberMismatch?: boolean }
): MedicationHighlights => {
  const negatedLabels = new Set<string>()
  const matchedLabels = new Set<string>()

  for (const rule of TIMING_RULES) {
    const zh = scanTimingMatches(sections.辨識原文, rule.zhPattern, "zh")
    const id = rule.idPattern
      ? scanTimingMatches(sections.印尼文翻譯, rule.idPattern, "id")
      : { matched: false, negated: false }

    // 只要中文原文或印尼文任一側出現否定語境就擋掉該正向標籤，採保守安全原則。
    if (zh.negated || id.negated) {
      negatedLabels.add(rule.label)
      continue
    }
    if (zh.matched || id.matched) {
      matchedLabels.add(rule.label)
    }
  }

  // 若子時段（早／中／晚）任一遭否定，必須同步抑制包含它的集合標籤，避免「早中晚飯後，但不要在晚上吃」仍輸出「早中晚」。
  if (
    negatedLabels.has("早上 / Pagi") ||
    negatedLabels.has("中午 / Siang") ||
    negatedLabels.has("晚上 / Malam")
  ) {
    negatedLabels.add("早中晚 / Pagi・Siang・Malam")
    negatedLabels.add("三餐 / Pagi・Siang・Malam")
  }
  if (negatedLabels.has("早上 / Pagi") || negatedLabels.has("晚上 / Malam")) {
    negatedLabels.add("早晚 / Pagi & Malam")
  }

  const timingTags: string[] = []
  // 必須確認「早中晚」本身未被子時段否定抑制，否則會把合法的「早晚」標籤一併誤藏。
  const hasFullDay =
    matchedLabels.has("早中晚 / Pagi・Siang・Malam") &&
    !negatedLabels.has("早中晚 / Pagi・Siang・Malam")
  for (const rule of TIMING_RULES) {
    if (negatedLabels.has(rule.label) || !matchedLabels.has(rule.label)) continue
    // 已命中「早中晚」時省略同義的「三餐」與子集合「早晚」，避免版面重複擁擠。
    if (
      hasFullDay &&
      (rule.label === "三餐 / Pagi・Siang・Malam" || rule.label === "早晚 / Pagi & Malam")
    ) {
      continue
    }
    if (!timingTags.includes(rule.label)) timingTags.push(rule.label)
  }

  if (options?.numberMismatch) {
    return { timingTags, dosageLines: [], dosageTruncated: false }
  }

  const seenLines = new Set<string>()
  const allDosageLines: string[] = []
  // 保留原始未正規化行文字以便對照藥袋，逐行正規化數字比對以避免兩份陣列索引漂移。
  const rawCandidates = sections.辨識原文
    .split(/[\n。；;]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= MAX_DOSAGE_LINE_LENGTH)

  for (const rawLine of rawCandidates) {
    if (seenLines.has(rawLine)) continue
    const normalizedLine = normalizeDigits(rawLine)
    if (
      DOSAGE_UNIT_PATTERN.test(normalizedLine) ||
      FREQUENCY_PATTERN.test(normalizedLine) ||
      SHORT_RATE_PATTERN.test(normalizedLine)
    ) {
      seenLines.add(rawLine)
      allDosageLines.push(rawLine)
    }
  }

  return {
    timingTags,
    dosageLines: allDosageLines.slice(0, MAX_DOSAGE_LINES),
    dosageTruncated: allDosageLines.length > MAX_DOSAGE_LINES
  }
}

// rawText 是 Gemini 照片辨識的原始輸出；fallbackMessage 是結構不齊全時要回覆的中印雙語提示。
export const applyPhotoGuard = (rawText: string, fallbackMessage: string): PhotoGuardResult => {
  const sections = extractPhotoSections(rawText)
  if (!sections) {
    safeLog({ type: "photo_guard_failed", detail: "missing_section" })
    return { text: fallbackMessage, chargeable: false, failureType: "missing_section" }
  }

  const mixed = extractMixedArabicChineseDecimals(sections.辨識原文)
  const rawNumbers = new Set([
    ...mixed.keys,
    ...extractNumberKeys(mixed.remaining),
    ...extractChineseNumeralKeys(mixed.remaining)
  ])
  const summaryMismatch = extractNumberKeys(sections.中文摘要).some((k) => !rawNumbers.has(k))
  // 印尼文翻譯是看護真正照著做的那一段，舊版只檢查中文摘要，譯文把 500mg 寫成 50mg 完全沒人發現。
  // 只檢查「譯文 ⊆ 原文」，不檢查「原文 ⊆ 譯文」：日期、電話、批號在譯文裡本來就常被改寫或省略，
  // 檢查漏寫會讓幾乎每張藥袋都誤報；「多出一個原文沒有的數字」才是劑量寫錯的典型形狀。
  const translationTokens = [
    ...new Set(
      extractNumberTokens(sections.印尼文翻譯)
        .filter(({ key }) => !rawNumbers.has(key))
        .map(({ token }) => token)
    )
  ]

  const mismatchedSections: PhotoNumberMismatchSection[] = []
  if (summaryMismatch) mismatchedSections.push("summary")
  if (translationTokens.length > 0) mismatchedSections.push("translation")

  if (mismatchedSections.length === 0) return { text: rawText, chargeable: true }

  // log 只記是哪一段對不上，不記數字本身：劑量屬於照護內容，不進 log。
  safeLog({ type: "photo_guard_failed", detail: `number_mismatch:${mismatchedSections.join(",")}` })
  return {
    text: rebuildWithMismatch(sections, { summary: summaryMismatch, translationTokens }),
    chargeable: true,
    failureType: "number_mismatch",
    mismatchedSections
  }
}

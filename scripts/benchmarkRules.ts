// 檔案用途：Care Translation Benchmark v0 的比對規則（docs/quality/care-translation-benchmark.md 第 2.2、4.3、4.6、4.7 節）的唯一可執行實作。
// 所在層：scripts，供 test/fixtures/careTranslationBenchmark.test.ts（題庫結構測試）與 scripts/benchmark-translation.ts（Issue #73 跑分腳本）共用；不屬於 src/ 執行期程式碼。
// 主要關聯：規則本身以 docs/quality/care-translation-benchmark.md 為準，這裡改了要同步改文件；題庫資料在 scripts/fixtures/benchmark/care-translation-v0.json。

export type BenchmarkMode = "zh" | "id"

export interface BenchmarkItem {
  id: string
  mode: BenchmarkMode
  source: string
  failureModes: string[]
  mustContain: string[]
  mustNotContain: string[]
  styleMustContain?: string[]
  styleMustNotContain?: string[]
  expectedNumbers?: string[]
  notes: string
  reference?: string
}

export interface BenchmarkFixture {
  version: string
  spec: string
  items: BenchmarkItem[]
}

// 正規化：NFKC 把全形數字／標點壓成半形、統一小寫、空白壓成單一空格。
export const normalizeForMatch = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()

// 千分位只在「分隔符後面剛好三位數且再後面不是數字」時移除：1,500／1.500／20.000 都變成純數字，
// 但 8.30（時間）與 0,5（小數）保持原樣，之後再被 \d+ 切成兩個 token。
const stripThousandsSeparators = (text: string): string =>
  text.replace(/(\d)[.,](?=\d{3}(?!\d))/g, "$1")

// 數字 token：連續阿拉伯數字，去掉前導零（08.30 的 08 等於 8），用集合而不是多重集合比對。
export const numberTokens = (text: string): Set<string> => {
  const matches = stripThousandsSeparators(normalizeForMatch(text)).match(/\d+/g) ?? []
  return new Set(matches.map((token) => token.replace(/^0+(?=\d)/, "")))
}

// mustContain 的一個項目可以用「|」列出可互換的寫法，任一出現即算通過；比對是正規化後的子字串。
export const containsAnyOf = (normalizedOutput: string, group: string): boolean =>
  group
    .split("|")
    .map((alternative) => normalizeForMatch(alternative))
    .filter((alternative) => alternative.length > 0)
    .some((alternative) => normalizedOutput.includes(alternative))

// 譯文不該帶標籤或標題；NFKC 之後全形冒號已變成半形，所以這裡只列半形。
const LABEL_MARKERS = ["【", "翻譯:", "譯文:", "terjemahan:", "印尼文翻譯:", "中文翻譯:"]

// 印尼文→中文的輸出必須是台灣繁體；這串是照護對話裡最常見、且簡繁寫法不同的字，出現任一個就代表簡體外洩。
// 刻意不收「后」「里」「板」「着」這類在繁體裡也是合法字的字，避免誤殺。
export const SIMPLIFIED_LEAK_CHARS =
  "药医点时间饭钟钱给请说妈爷压觉让问这还没会儿头发烧号门诊护记东买卖车开关电话边个们来过对错应该带帮换热湿气体温测试剂颗张块当场长报谢嬷"

export interface HardCheckResult {
  missingMustContain: string[]
  hitMustNotContain: string[]
  missingNumbers: string[]
  repeatedSource: boolean
  hitLabelMarkers: string[]
  simplifiedLeak: string[]
  missingStyle: string[]
  hitStyleForbidden: string[]
}

// 硬性規則裡「程式能直接做」的部分。任何一個陣列非空或 repeatedSource 為 true 就是該句 FAIL（style 兩項除外，那是獨立回報的風格檢查）。
export const runHardChecks = (item: BenchmarkItem, output: string): HardCheckResult => {
  const normalizedOutput = normalizeForMatch(output)
  const outputNumbers = numberTokens(output)
  const requiredNumbers = item.expectedNumbers ?? [...numberTokens(item.source)]

  return {
    missingMustContain: item.mustContain.filter((group) => !containsAnyOf(normalizedOutput, group)),
    hitMustNotContain: item.mustNotContain.filter((forbidden) =>
      normalizedOutput.includes(normalizeForMatch(forbidden))
    ),
    missingNumbers: requiredNumbers.filter((token) => !outputNumbers.has(token)),
    repeatedSource: normalizedOutput.includes(normalizeForMatch(item.source)),
    hitLabelMarkers: LABEL_MARKERS.filter((marker) => normalizedOutput.includes(marker)),
    simplifiedLeak:
      item.mode === "id" ? [...SIMPLIFIED_LEAK_CHARS].filter((ch) => output.includes(ch)) : [],
    missingStyle: (item.styleMustContain ?? []).filter(
      (group) => !containsAnyOf(normalizedOutput, group)
    ),
    hitStyleForbidden: (item.styleMustNotContain ?? []).filter((forbidden) =>
      normalizedOutput.includes(normalizeForMatch(forbidden))
    )
  }
}

export const isHardPass = (result: HardCheckResult): boolean =>
  result.missingMustContain.length === 0 &&
  result.hitMustNotContain.length === 0 &&
  result.missingNumbers.length === 0 &&
  !result.repeatedSource &&
  result.hitLabelMarkers.length === 0 &&
  result.simplifiedLeak.length === 0

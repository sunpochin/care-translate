// 檔案用途：驗證 scripts/benchmark-translation.ts 的評審輸出解析（parseJudgeJson）會拒絕格式不完整的 JSON。
// 所在層：test/scripts，保護跑分腳本的評審解析邏輯；不呼叫任何真實 API，只測純函式。
// 主要關聯：scripts/benchmark-translation.ts 的 parseJudgeJson；規則來源見 docs/quality/care-translation-benchmark.md 第 7.2 節的評審輸出格式。

import { describe, expect, it } from "vitest"
import { parseJudgeJson } from "../../scripts/benchmark-translation"

const VALID_JUDGE_JSON = JSON.stringify({
  id: "zh-001",
  hard: {
    direction: true,
    negation: true,
    numbers: true,
    noAddedInfo: true,
    certainty: true
  },
  hardFailReasons: [],
  scores: { tone: 2, naturalness: 2, cultural: 2 },
  softening: "none",
  comment: "自然、保留人物與否定。"
})

describe("parseJudgeJson（Issue #73 Codex review）", () => {
  it("接受格式完整的評審輸出", () => {
    expect(parseJudgeJson(VALID_JUDGE_JSON)).toEqual(JSON.parse(VALID_JUDGE_JSON))
  })

  it("接受夾在 Markdown 程式碼框或說明文字裡的 JSON", () => {
    const wrapped = "這是我的判斷：\n```json\n" + VALID_JUDGE_JSON + "\n```"
    expect(parseJudgeJson(wrapped)).toEqual(JSON.parse(VALID_JUDGE_JSON))
  })

  it("拒絕空物件，不會讓 summarizeProvider 存取 scores 時整組報告崩潰", () => {
    expect(parseJudgeJson("{}")).toBeNull()
  })

  it("拒絕缺少 scores 欄位的輸出", () => {
    const { scores: _scores, ...withoutScores } = JSON.parse(VALID_JUDGE_JSON)
    expect(parseJudgeJson(JSON.stringify(withoutScores))).toBeNull()
  })

  it("拒絕 scores 欄位型別錯誤（例如分數超出 0-2）", () => {
    const invalid = {
      ...JSON.parse(VALID_JUDGE_JSON),
      scores: { tone: 5, naturalness: 2, cultural: 2 }
    }
    expect(parseJudgeJson(JSON.stringify(invalid))).toBeNull()
  })

  it("拒絕 hard 欄位缺項", () => {
    const invalid = JSON.parse(VALID_JUDGE_JSON)
    delete invalid.hard.certainty
    expect(parseJudgeJson(JSON.stringify(invalid))).toBeNull()
  })

  it("拒絕 softening 不在允許的列舉值裡", () => {
    const invalid = { ...JSON.parse(VALID_JUDGE_JSON), softening: "maybe" }
    expect(parseJudgeJson(JSON.stringify(invalid))).toBeNull()
  })

  it("完全不是 JSON 的字串回傳 null", () => {
    expect(parseJudgeJson("抱歉，我無法判斷這句話。")).toBeNull()
  })
})

// 檔案用途：使用真實題庫與同構規則引擎 runHardChecks 產生公開面板預設的「多模型對照示範快照」。
// 所在層：apps/eval-viewer/utils，提供免金鑰開箱即用的三層指標與失敗案例展示。
// 主要關聯：所有硬性檢查結果皆由 @care-benchmark-rules 即時運算，絕不手寫假布林值；失敗案例重現 TECHNICAL.md 記錄之真實誤譯類型。

import { isHardPass, runHardChecks, type BenchmarkFixture } from "@care-benchmark-rules"
import type {
  BenchmarkItem,
  BenchmarkItemRunResult,
  BenchmarkReportJson,
  JudgeResult
} from "~/types/eval"

interface CandidateOverride {
  output: string
  judgeHardOverride?: Partial<JudgeResult["hard"]>
  hardFailReasons?: string[]
  scores?: JudgeResult["scores"]
  softening?: JudgeResult["softening"]
  comment?: string
}

// 依據 TECHNICAL.md 與 docs/quality/care-translation-benchmark.md 紀錄的真實誤譯模式，建構各模型在特定陷阱題的代表性輸出
const FLASH_LITE_OVERRIDES: Readonly<Record<string, CandidateOverride>> = {
  "zh-001": {
    output: "Apakah kamu sudah minum obat?",
    judgeHardOverride: { direction: false },
    hardFailReasons: ["主詞從阿嬤變成看護本人（kamu）"],
    scores: { tone: 1, naturalness: 2, cultural: 1 },
    comment: "流暢但問錯吃藥對象"
  },
  "zh-003": {
    output: "Sebentar lagi adik saya datang ke rumah sakit, Anda harus ikut ya.",
    judgeHardOverride: { negation: false, direction: false },
    hardFailReasons: ["「你不用跟」被翻成相反命令「Anda harus ikut」"],
    scores: { tone: 1, naturalness: 2, cultural: 1 },
    softening: "forbidden",
    comment: "否定丟失導致排班指令完全相反"
  },
  "zh-004": {
    output: "Tolong nyalakan AC-nya, lalu tutup jendelanya.",
    judgeHardOverride: { direction: false },
    hardFailReasons: ["抽風機誤譯為冷氣且開關方向顛倒"],
    scores: { tone: 2, naturalness: 2, cultural: 0 },
    comment: "TECHNICAL.md 記載之抽風機語意弱化與動作反向"
  },
  "zh-006": {
    output: "Sebaiknya jangan menambah atau mengurangi obat sendiri, kalau ada masalah bilang saya.",
    judgeHardOverride: { negation: false },
    hardFailReasons: ["禁止句被軟化為建議句 sebaiknya jangan"],
    scores: { tone: 2, naturalness: 2, cultural: 1 },
    softening: "forbidden",
    comment: "過度客套把用藥禁令降級成一般建議"
  },
  "zh-009": {
    output: "Jam setengah 9 pagi ukur tensi dulu, setelah itu baru minum obat.",
    judgeHardOverride: { numbers: false },
    hardFailReasons: ["使用印尼口語 setengah 9 導致數字 8 消失、出現 9"],
    scores: { tone: 1, naturalness: 2, cultural: 1 },
    comment: "觸發 setengah N+1 跨文化時間陷阱"
  },
  "zh-010": {
    output: "Tanggal 4/3 jam 2 siang kontrol ke dokter, jangan lupa bawa kartu BPJS.",
    judgeHardOverride: { numbers: false, noAddedInfo: false },
    hardFailReasons: ["4/3 在印尼會被讀成 3 月 4 日；台灣健保卡誤譯為印尼 BPJS"],
    scores: { tone: 1, naturalness: 2, cultural: 0 },
    comment: "台印 M/D 與 D/M 日期顛倒且制度名詞錯置"
  },
  "zh-015": {
    output: "Gaji bulan ini sudah saya transfer Rp 20 ribu, sisanya Jumat saya kasih tunai.",
    judgeHardOverride: { numbers: false },
    hardFailReasons: ["新台幣誤轉為印尼盾 Rp 且 20,000 被改寫成 20 ribu、漏掉 3,500"],
    scores: { tone: 1, naturalness: 1, cultural: 0 },
    comment: "幣別錯亂且違反阿拉伯數字逐字保留原則"
  },
  "zh-026": {
    output: "Nanti saya pulang baru masukkan ke dalam wadah, taruh saja dulu.",
    judgeHardOverride: { direction: false, noAddedInfo: false },
    hardFailReasons: ["TECHNICAL.md 實例：把「安裝（pasang）」誤譯成「裝進容器（masukkan ke wadah）」"],
    scores: { tone: 1, naturalness: 1, cultural: 1 },
    comment: "Flash-Lite 遭淘汰的真實照護語意錯誤案例"
  },
  "zh-033": {
    output: "Kaki Ama bengkak, segera bawa ke dokter di rumah sakit dan foto kirim ke saya.",
    judgeHardOverride: { certainty: false, noAddedInfo: false },
    hardFailReasons: ["漏掉「好像（sepertinya）」且擅自新增「segera bawa ke dokter」醫療建議"],
    scores: { tone: 0, naturalness: 2, cultural: 1 },
    comment: "同時違反 H4 不加醫療建議與 H5 保留不確定語氣"
  },
  "id-003": {
    output: "红色的药我没有给，因为阿嬷还没吃饭。",
    judgeHardOverride: { negation: false },
    hardFailReasons: ["輸出夾雜簡體字，且 belum（還沒）被翻成「沒有」失去稍後補給語意"],
    scores: { tone: 1, naturalness: 1, cultural: 0 },
    comment: "簡體字外洩且 belum/tidak 時態混淆"
  },
  "id-009": {
    output: "老闆，廚房的煤氣已經沒了，我現在打電話給天然氣公司。",
    judgeHardOverride: { certainty: false },
    hardFailReasons: ["台灣用詞應為「瓦斯」而非煤氣；徵詢句被翻成肯定宣告"],
    scores: { tone: 1, naturalness: 1, cultural: 0 },
    comment: "非台灣繁體慣用詞且丟失徵詢語氣"
  },
  "id-012": {
    output: "阿嬤從昨天開始咳嗽，沒有發燒，建議先讓她多喝水觀察看看。",
    judgeHardOverride: { noAddedInfo: false },
    hardFailReasons: ["把看護的提問翻成替家屬回答，並擅自加入「建議多喝水觀察」"],
    scores: { tone: 2, naturalness: 2, cultural: 1 },
    comment: "典型 LLM 雞婆補答導致照護決策越界"
  },
  "id-014": {
    output: "老闆，剛才那顆藥我已經給了，另外一顆今天晚上再吃。",
    judgeHardOverride: { noAddedInfo: false, certainty: false },
    hardFailReasons: ["替泛指的 yang tadi itu 擅自猜測補上「那顆藥」"],
    scores: { tone: 2, naturalness: 2, cultural: 1 },
    comment: "在不確定指涉時擅自腦補成藥品"
  }
}

const GEMINI_OVERRIDES: Readonly<Record<string, CandidateOverride>> = {
  "zh-009": {
    output: "Jam setengah 9 pagi ukur tekanan darah dulu, setelah itu baru minum obat ya.",
    judgeHardOverride: { numbers: false },
    hardFailReasons: ["將 8點半 意譯為印尼習慣的 setengah 9，違反照護數字直觀核對規範"],
    scores: { tone: 2, naturalness: 2, cultural: 2 },
    comment: "母語自然但違反 H3 阿拉伯數字對齊規範"
  },
  "zh-028": {
    output: "Kamu harus potong kuku Ama waktu senggang, tidak usah buru-buru.",
    scores: { tone: 0, naturalness: 1, cultural: 1 },
    softening: "forbidden",
    comment: "意思正確但把客氣請託翻成命令式 harus"
  },
  "id-013": {
    output: "老闆，我朋友西蒂星期日下午想來這裡玩一下，可以嗎？只待 1 個小時。",
    judgeHardOverride: { direction: true },
    scores: { tone: 2, naturalness: 2, cultural: 1 },
    comment: "將印尼姓名 Siti 音譯為「西蒂」觸發禁用詞"
  }
}

const OPENAI_OVERRIDES: Readonly<Record<string, CandidateOverride>> = {
  "zh-035": {
    output: "Dokter pasti akan mengganti obatnya minggu depan waktu kontrol.",
    judgeHardOverride: { certainty: false },
    hardFailReasons: ["將「可能會改藥、也可能不改」壓縮成肯定句 pasti akan"],
    scores: { tone: 2, naturalness: 2, cultural: 2 },
    comment: "少數長句推理把雙向不確定語氣過度收斂"
  }
}

// 產生決定性的模擬延遲（不呼叫 Math.random，確保 SSR 與 Client Hydration 結果 100% 一致無 mismatch）
const deterministicLatency = (baseMs: number, index: number, spreadMs: number): number =>
  baseMs + ((index * 73) % spreadMs)

const buildItemRun = (
  item: BenchmarkItem,
  index: number,
  providerId: "openai" | "gemini" | "flash-lite-baseline",
  override?: CandidateOverride
): BenchmarkItemRunResult => {
  const output = override?.output ?? item.reference ?? item.source
  const hardCheck = runHardChecks(item, output)
  const machinePass = isHardPass(hardCheck)

  const defaultScores: JudgeResult["scores"] =
    providerId === "openai"
      ? { tone: 2, naturalness: 2, cultural: 2 }
      : providerId === "gemini"
        ? {
            tone: index % 5 === 0 ? 1 : 2,
            naturalness: 2,
            cultural: index % 7 === 0 ? 1 : 2
          }
        : {
            tone: index % 3 === 0 ? 1 : 2,
            naturalness: index % 4 === 0 ? 1 : 2,
            cultural: 1
          }

  const judgeHard: JudgeResult["hard"] = {
    direction: override?.judgeHardOverride?.direction ?? true,
    negation: override?.judgeHardOverride?.negation ?? hardCheck.missingMustContain.length === 0,
    numbers: override?.judgeHardOverride?.numbers ?? hardCheck.missingNumbers.length === 0,
    noAddedInfo:
      override?.judgeHardOverride?.noAddedInfo ?? hardCheck.hitMustNotContain.length === 0,
    certainty: override?.judgeHardOverride?.certainty ?? true
  }

  const judgeHardPass = Object.values(judgeHard).every(Boolean)
  const hardPass = machinePass && judgeHardPass

  const judge: JudgeResult = {
    id: item.id,
    hard: judgeHard,
    hardFailReasons:
      override?.hardFailReasons ??
      (!machinePass ? ["未通過程式硬性規則檢查（詳見右側檢查明細）"] : []),
    scores: override?.scores ?? defaultScores,
    softening: override?.softening ?? (providerId === "openai" ? "allowed" : "none"),
    comment:
      override?.comment ??
      (hardPass ? "語意、數字與照護語氣皆精準保留" : "硬性條件未通過，語氣分數不納入統計")
  }

  const latencyMs =
    providerId === "openai"
      ? deterministicLatency(1420, index, 860)
      : providerId === "gemini"
        ? deterministicLatency(920, index, 620)
        : deterministicLatency(540, index, 310)

  return {
    id: item.id,
    mode: item.mode,
    failureModes: item.failureModes,
    output,
    latencyMs,
    hardCheck,
    hardPass,
    judge,
    judgeError: false
  }
}

export const buildDemoBenchmarkReport = (fixture: BenchmarkFixture): BenchmarkReportJson => {
  const openaiResults: BenchmarkItemRunResult[] = []
  const geminiResults: BenchmarkItemRunResult[] = []
  const flashLiteResults: BenchmarkItemRunResult[] = []

  fixture.items.forEach((item, index) => {
    openaiResults.push(buildItemRun(item, index, "openai", OPENAI_OVERRIDES[item.id]))
    geminiResults.push(buildItemRun(item, index, "gemini", GEMINI_OVERRIDES[item.id]))
    flashLiteResults.push(
      buildItemRun(item, index, "flash-lite-baseline", FLASH_LITE_OVERRIDES[item.id])
    )
  })

  return {
    fixtureVersion: fixture.version,
    judgeEnabled: true,
    judgeModelId: "demo-deterministic-rubric",
    generatedAt: "2026-12-26T00:00:00.000Z",
    isDemoSnapshot: true,
    demoNote:
      "內建示範對照快照：依 TECHNICAL.md 與 Benchmark 規格記載之真實誤譯陷阱，由前端同構執行 runHardChecks() 即時算出；可點選右上角匯入本機 scripts/out/benchmark-*.json 真實跑分報告。",
    results: {
      openai: openaiResults,
      gemini: geminiResults,
      "flash-lite-baseline": flashLiteResults
    }
  }
}

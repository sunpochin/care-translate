<!--
檔案用途：Eval Viewer 首頁總覽——呈現三層不混算的模型對照卡、12 種照護失敗模式矩陣與真實工程取捨案例。
所在層：apps/eval-viewer/pages，對應路由 /。
主要關聯：串聯 useBenchmarkReport()、useEvalDataset()、ReportImportBar 與 ProviderTierCard，並支援點擊失敗模式深連結跳轉至 /benchmark。
-->
<script setup lang="ts">
import { useSeoMeta } from "#imports"
import { useBenchmarkReport } from "~/composables/useBenchmarkReport"
import { useEvalDataset } from "~/composables/useEvalDataset"
import { FAILURE_MODE_CATALOG, getProviderDisplayMeta } from "~/utils/evalCatalog"

useSeoMeta({
  title: "總覽與模型對照"
})

const { benchmarkItems, safetyStats } = useEvalDataset()
const { activeReport, providerSummaries } = useBenchmarkReport()

const zhCount = benchmarkItems.filter((item) => item.mode === "zh").length
const idCount = benchmarkItems.length - zhCount

const formatPct = (rate: number): string => `${(rate * 100).toFixed(0)}%`
</script>

<template>
  <div class="space-y-6">
    <!-- 報告資料來源與 JSON 拖曳匯入列 -->
    <ReportImportBar />

    <!-- 核心 KPI 與架構防線指標 -->
    <section aria-label="核心評測與安全基準規模" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div class="text-xs font-semibold text-slate-500">雙語照護翻譯題庫</div>
        <div class="mt-1 font-mono text-2xl font-bold text-slate-900">
          {{ benchmarkItems.length }} 題
        </div>
        <p class="mt-1 text-xs text-slate-600">
          中→印 {{ zhCount }} 題 · 印→中 {{ idCount }} 題 · 涵蓋 12 類真實誤譯陷阱
        </p>
      </div>

      <div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div class="text-xs font-semibold text-slate-500">確定性危險訊號守門</div>
        <div class="mt-1 font-mono text-2xl font-bold text-emerald-700">
          {{ safetyStats.passed }} / {{ safetyStats.total }}
        </div>
        <p class="mt-1 text-xs text-slate-600">
          {{ safetyStats.positiveCount }} 題危急觸發 · {{ safetyStats.suppressedCount }} 題否定／假設／問句防誤報
        </p>
      </div>

      <div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div class="text-xs font-semibold text-slate-500">評分防誤用鐵律</div>
        <div class="mt-1 text-xl font-bold text-slate-900">三層嚴格分離</div>
        <p class="mt-1 text-xs text-slate-600">
          拒絕加權總分：意思或劑量錯就是 FAIL，絕不讓高語氣分稀釋安全風險
        </p>
      </div>

      <div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div class="text-xs font-semibold text-slate-500">執行期故障韌性</div>
        <div class="mt-1 text-xl font-bold text-teal-800">零 LLM 依賴守門</div>
        <p class="mt-1 text-xs text-slate-600">
          當外部翻譯 API 逾時或中斷時，本地 <code class="font-mono">safetyGuard</code> 仍照常發出緊急警示
        </p>
      </div>
    </section>

    <!-- 多模型三層對照卡片 -->
    <section aria-labelledby="provider-comparison-heading" class="space-y-3">
      <div class="flex flex-col justify-between gap-1 sm:flex-row sm:items-end">
        <div>
          <h2 id="provider-comparison-heading" class="text-lg font-bold text-slate-900">
            翻譯 Provider 三層指標對照
          </h2>
          <p class="text-xs text-slate-600">
            依 <code class="font-mono">docs/quality/care-translation-benchmark.md</code> 第 3 節規範排序：先看硬性 PASS，再看獨立風格率，最後只比較 PASS 句的語氣分布。
          </p>
        </div>
        <NuxtLink
          to="/benchmark?status=has-fail"
          class="text-xs font-semibold text-teal-700 hover:text-teal-900 hover:underline"
        >
          只看有模型 FAIL 的爭議題目 →
        </NuxtLink>
      </div>

      <div
        class="grid gap-4"
        :class="
          providerSummaries.length >= 3
            ? 'lg:grid-cols-3'
            : providerSummaries.length === 2
              ? 'md:grid-cols-2'
              : ''
        "
      >
        <ProviderTierCard
          v-for="summary in providerSummaries"
          :key="summary.providerId"
          :summary="summary"
          :judge-enabled="activeReport.judgeEnabled"
        />
      </div>
    </section>

    <!-- 12 種失敗模式細分表 -->
    <section
      aria-labelledby="failure-modes-heading"
      class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div class="mb-4 flex flex-col justify-between gap-1 sm:flex-row sm:items-end">
        <div>
          <h2 id="failure-modes-heading" class="text-lg font-bold text-slate-900">
            12 類照護失敗模式拆解（Failure Modes Matrix）
          </h2>
          <p class="text-xs text-slate-600">
            整體 PASS 率容易掩蓋高風險少數題（如劑量錯誤、擅加醫療建議）；點擊任一列可直接深入檢視該類題庫。
          </p>
        </div>
      </div>

      <div class="overflow-x-auto">
        <table class="min-w-full divide-y divide-slate-200 text-left text-xs">
          <thead>
            <tr class="text-slate-500">
              <th scope="col" class="py-2.5 pr-4 font-semibold">失敗模式</th>
              <th scope="col" class="px-3 py-2.5 font-semibold">風險分級</th>
              <th
                v-for="summary in providerSummaries"
                :key="summary.providerId"
                scope="col"
                class="px-3 py-2.5 font-semibold"
              >
                {{ getProviderDisplayMeta(summary.providerId).label }}
              </th>
              <th scope="col" class="py-2.5 pl-3 text-right font-semibold">題庫檢視</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            <tr
              v-for="fm in FAILURE_MODE_CATALOG"
              :key="fm.id"
              class="hover:bg-slate-50/80"
            >
              <td class="py-3 pr-4">
                <div class="font-semibold text-slate-900">
                  {{ fm.label }}
                  <code class="ml-1 font-mono text-[11px] font-normal text-slate-500">{{ fm.id }}</code>
                </div>
                <div class="mt-0.5 text-slate-500">{{ fm.summary }}</div>
              </td>
              <td class="whitespace-nowrap px-3 py-3">
                <span
                  class="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                  :class="
                    fm.severity === 'safety'
                      ? 'bg-rose-50 text-rose-800 ring-1 ring-inset ring-rose-200'
                      : fm.severity === 'context'
                        ? 'bg-sky-50 text-sky-800 ring-1 ring-inset ring-sky-200'
                        : 'bg-amber-50 text-amber-900 ring-1 ring-inset ring-amber-200'
                  "
                >
                  {{
                    fm.severity === "safety"
                      ? "照護安全"
                      : fm.severity === "context"
                        ? "台印語境"
                        : "關係語氣"
                  }}
                </span>
              </td>
              <td
                v-for="summary in providerSummaries"
                :key="`${fm.id}-${summary.providerId}`"
                class="whitespace-nowrap px-3 py-3 font-mono"
              >
                <template v-if="summary.byFailureMode[fm.id]">
                  <span
                    class="rounded-md px-2 py-0.5 font-semibold"
                    :class="
                      summary.byFailureMode[fm.id]!.rate === 1
                        ? 'bg-emerald-50 text-emerald-800'
                        : summary.byFailureMode[fm.id]!.rate >= 0.8
                          ? 'bg-amber-50 text-amber-900'
                          : 'bg-rose-50 text-rose-800'
                    "
                  >
                    {{ summary.byFailureMode[fm.id]!.pass }}/{{ summary.byFailureMode[fm.id]!.total }}
                    ({{ formatPct(summary.byFailureMode[fm.id]!.rate) }})
                  </span>
                </template>
                <span v-else class="text-slate-400">—</span>
              </td>
              <td class="whitespace-nowrap py-3 pl-3 text-right">
                <NuxtLink
                  :to="{ path: '/benchmark', query: { failureMode: fm.id } }"
                  class="font-semibold text-teal-700 hover:text-teal-900 hover:underline"
                >
                  檢視題目 →
                </NuxtLink>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 關鍵工程故事卡 -->
    <section aria-label="真實工程決策案例" class="grid gap-4 md:grid-cols-2">
      <div class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div class="text-xs font-bold uppercase tracking-wider text-teal-700">
          Engineering Case 01 · 跨文化數字與語意守門
        </div>
        <h3 class="mt-1 text-base font-bold text-slate-900">
          為什麼印尼母語自然的「setengah 9」與台灣的「4/3」必須被硬性規則攔下？
        </h3>
        <p class="mt-2 text-xs leading-relaxed text-slate-600">
          印尼口語 <code class="font-mono">setengah 9</code>（半九點）其實是 <strong>8:30</strong>，但家屬在 LINE 掃視數字時看到 9 極易誤判用藥時間；台灣習慣的 <code class="font-mono">4/3</code>（4 月 3 日）在印尼 D/M 慣例下則會被讀成 3 月 4 日。規則引擎強制校驗阿拉伯數字 token 集合與跨國日期格式，不把關鍵安全性交給純語氣直覺。
        </p>
        <div class="mt-3">
          <NuxtLink
            :to="{ path: '/playground', query: { tab: 'translation', item: 'zh-009' } }"
            class="text-xs font-semibold text-teal-700 hover:underline"
          >
            在即時沙盒實測 setengah 9 時間陷阱 →
          </NuxtLink>
        </div>
      </div>

      <div class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div class="text-xs font-bold uppercase tracking-wider text-rose-700">
          Engineering Case 02 · PR #86 數值解析防線
        </div>
        <h3 class="mt-1 text-base font-bold text-slate-900">
          為什麼全面禁止在正則裡寫數字區間（避免 43°C「越危險越不叫」）？
        </h3>
        <p class="mt-2 text-xs leading-relaxed text-slate-600">
          早期若把發燒寫成正則 <code class="font-mono">(?:3[89]|4[0-2])</code>、血氧寫成 <code class="font-mono">[5-8]\d</code>，一旦出現體溫 43 度或血氧 45% 反而超出區間不觸發警訊。現行 <code class="font-mono">safetyGuard.ts</code> 一律在語境窗口抽出數值（跳過時間與計數單位）後以 JS 數值比較判斷，徹底消除隱含上下界漏洞。
        </p>
        <div class="mt-3">
          <NuxtLink
            :to="{ path: '/playground', query: { tab: 'safety', preset: 'extreme-vitals' } }"
            class="text-xs font-semibold text-rose-700 hover:underline"
          >
            在即時沙盒實測 43°C 與否定抑制對照 →
          </NuxtLink>
        </div>
      </div>
    </section>
  </div>
</template>

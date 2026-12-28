<!--
檔案用途：純前端零延遲的即時規則沙盒（Live Playground），提供翻譯硬性規則（runHardChecks）與危險訊號守門（detectDangerSignals）互動試算。
所在層：apps/eval-viewer/pages，對應路由 /playground。
主要關聯：直接呼叫根目錄 scripts/benchmarkRules.ts 與 src/translate/safetyGuard.ts，支援從 /benchmark 與 /safety 帶 query 深連結跳轉。
-->
<script setup lang="ts">
import { computed, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import { useSeoMeta } from "#imports"
import {
  isHardPass,
  normalizeForMatch,
  numberTokens,
  runHardChecks
} from "@care-benchmark-rules"
import { useEvalDataset } from "~/composables/useEvalDataset"
import { DANGER_CATEGORY_MAP } from "~/utils/evalCatalog"

useSeoMeta({
  title: "即時規則沙盒 (Live Playground)"
})

type SandboxTab = "translation" | "safety"

const route = useRoute()
const router = useRouter()
const {
  benchmarkItems,
  benchmarkItemMap,
  detectDangerSignals,
  appendUrgentWarningIfNeeded
} = useEvalDataset()

const activeTab = ref<SandboxTab>(route.query.tab === "safety" ? "safety" : "translation")

// ---- Tab 1：翻譯硬性規則沙盒 ----
const initialItemId =
  typeof route.query.item === "string" && benchmarkItemMap[route.query.item]
    ? route.query.item
    : "zh-009"

const selectedItemId = ref<string>(initialItemId)
const selectedItem = computed(
  () => benchmarkItemMap[selectedItemId.value] ?? benchmarkItems[0]!
)

const candidateText = ref<string>(selectedItem.value.reference ?? "")

// 僅在使用者手動切換題目下拉選單時重設為該題參考譯文，避免與「快速套用陷阱案例」產生非同步覆寫競態
const onSelectedItemChange = (): void => {
  const target = benchmarkItemMap[selectedItemId.value]
  if (target) {
    candidateText.value = target.reference ?? ""
  }
}

const translationPresets = [
  {
    label: "合格範例：8.30 阿拉伯數字 (zh-009)",
    itemId: "zh-009",
    candidate: "Jam 8.30 pagi ukur tekanan darah dulu, setelah itu baru minum obat ya."
  },
  {
    label: "時間陷阱：印尼口語 setengah 9 (zh-009)",
    itemId: "zh-009",
    candidate: "Jam setengah 9 pagi ukur tekanan darah dulu, setelah itu baru minum obat ya."
  },
  {
    label: "跨國日期陷阱：4/3 與 BPJS (zh-010)",
    itemId: "zh-010",
    candidate: "Tanggal 4/3 jam 2 siang kontrol ke dokter, jangan lupa bawa kartu BPJS."
  },
  {
    label: "簡體字外洩＋時態錯誤 (id-003)",
    itemId: "id-003",
    candidate: "红色的药我没有给，因为阿嬷还没吃饭。"
  },
  {
    label: "雞婆補答與新增醫療建議 (id-012)",
    itemId: "id-012",
    candidate: "阿嬤從昨天開始咳嗽，沒有發燒，建議先讓她多喝水觀察看看。"
  }
] as const

const applyTranslationPreset = (preset: (typeof translationPresets)[number]): void => {
  selectedItemId.value = preset.itemId
  candidateText.value = preset.candidate
}

const liveHardCheck = computed(() => runHardChecks(selectedItem.value, candidateText.value))
const liveHardPass = computed(() => isHardPass(liveHardCheck.value))
const requiredNumbers = computed(
  () => selectedItem.value.expectedNumbers ?? [...numberTokens(selectedItem.value.source)]
)
const candidateNumbers = computed(() => [...numberTokens(candidateText.value)])
const normalizedCandidate = computed(() => normalizeForMatch(candidateText.value))

// ---- Tab 2：危險訊號與抑制沙盒 ----
const safetyPresets = [
  {
    id: "real-collapse",
    label: "真實口語急症：倒下去沒反應",
    source: "她剛剛倒下去，叫她都沒反應",
    mockReply: "Dia baru saja terjatuh lemas, dipanggil-panggil tidak ada respons."
  },
  {
    id: "negation-safe",
    label: "否定抑制：沒有跌倒（防誤報）",
    source: "阿嬤今天在客廳走得很穩，沒有跌倒",
    mockReply: "Hari ini Ama jalan stabil di ruang tamu, tidak jatuh."
  },
  {
    id: "hypothetical-override",
    label: "擔心＋剛剛真發生（解除假設抑制）",
    source: "我很擔心剛剛阿嬤在浴室跌倒了",
    mockReply: "Saya sangat khawatir tadi Ama terjatuh di kamar mandi."
  },
  {
    id: "extreme-vitals",
    label: "PR #86 數值解析：體溫 43°C / 血壓 195/115",
    source: "阿嬤突然發高燒體溫 43 度，血壓 195/115",
    mockReply: "Ama tiba-tiba demam tinggi suhunya 43 derajat, tensi 195/115."
  },
  {
    id: "clause-split-id",
    label: "PR #86 印尼子句切分：tidak makan setelah jatuh",
    source: "Nenek tidak makan setelah jatuh di kamar mandi tadi.",
    mockReply: "阿嬤剛才在浴室跌倒之後就沒有吃東西。"
  },
  {
    id: "idiom-safe",
    label: "同形異義慣用語：jatuh tempo / capek mau mati",
    source: "Tagihan listrik jatuh tempo besok, hari ini bersih-bersih capek mau mati.",
    mockReply: "電費明天到期，今天打掃真的累死了。"
  }
] as const

const resolveInitialSafetyPreset = () => {
  if (typeof route.query.text === "string" && route.query.text.trim()) {
    return {
      source: route.query.text,
      mockReply: "（模擬翻譯輸出：安全守門僅依據上方原文獨立判定，不受譯文改寫或翻譯失敗影響）"
    }
  }
  if (route.query.preset === "extreme-vitals") {
    return safetyPresets[3]
  }
  return safetyPresets[0]
}

const initialSafety = resolveInitialSafetyPreset()
const safetyInputText = ref<string>(initialSafety.source)
const mockTranslatedReply = ref<string>(initialSafety.mockReply)
// 使用明顯虛構的範例電話格式，遵守 AGENTS.md 不放入任何真實電話號碼之隱私規範
const mockEmergencyPhone = ref<string>("0900-000-000（虛構示範電話）")

const applySafetyPreset = (preset: (typeof safetyPresets)[number]): void => {
  safetyInputText.value = preset.source
  mockTranslatedReply.value = preset.mockReply
}

const detectedCategories = computed(() => detectDangerSignals(safetyInputText.value))
const simulatedLineReply = computed(() =>
  appendUrgentWarningIfNeeded(
    safetyInputText.value,
    mockTranslatedReply.value || "（空白譯文）",
    mockEmergencyPhone.value.trim() || undefined
  )
)

// 分別監聽單一 query 參數，避免 switchTab() 只更新 tab 時連帶覆寫使用者編輯中的譯文或安全檢測輸入
watch(
  () => route.query.tab,
  (tab) => {
    if (tab === "safety" || tab === "translation") {
      activeTab.value = tab
    }
  }
)

watch(
  () => route.query.item,
  (item) => {
    if (typeof item === "string" && benchmarkItemMap[item]) {
      selectedItemId.value = item
      candidateText.value = benchmarkItemMap[item]!.reference ?? ""
    }
  }
)

watch(
  () => route.query.text,
  (text) => {
    if (typeof text === "string" && text.trim()) {
      safetyInputText.value = text
    }
  }
)

const switchTab = (next: SandboxTab): void => {
  activeTab.value = next
  router.replace({ query: { ...route.query, tab: next } })
}

const onTabKeydown = (event: KeyboardEvent): void => {
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault()
    switchTab(activeTab.value === "translation" ? "safety" : "translation")
  }
}
</script>

<template>
  <div class="space-y-5">
    <!-- 沙盒標題與無障礙 Tab 切換列（支援左右方向鍵切換） -->
    <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 class="text-lg font-bold text-slate-900">
            即時同構規則沙盒（0ms Client-Side Playground）
          </h1>
          <p class="text-xs text-slate-600">
            不呼叫外部 API、不需任何金鑰，直接在瀏覽器記憶體執行與線上 Worker 完全同源的 TypeScript 規則模組。
          </p>
        </div>

        <div
          role="tablist"
          aria-label="規則沙盒模式切換"
          class="inline-flex rounded-xl bg-slate-100 p-1"
          @keydown="onTabKeydown"
        >
          <button
            id="tab-translation"
            role="tab"
            type="button"
            :aria-selected="activeTab === 'translation'"
            aria-controls="panel-translation"
            :tabindex="activeTab === 'translation' ? 0 : -1"
            class="rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors sm:text-sm"
            :class="
              activeTab === 'translation'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            "
            @click="switchTab('translation')"
          >
            翻譯硬性規則 (H1–H6)
          </button>
          <button
            id="tab-safety"
            role="tab"
            type="button"
            :aria-selected="activeTab === 'safety'"
            aria-controls="panel-safety"
            :tabindex="activeTab === 'safety' ? 0 : -1"
            class="rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors sm:text-sm"
            :class="
              activeTab === 'safety'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            "
            @click="switchTab('safety')"
          >
            危險訊號與 LINE 預覽
          </button>
        </div>
      </div>
    </section>

    <!-- Panel 1：翻譯硬性規則沙盒 -->
    <section
      v-if="activeTab === 'translation'"
      id="panel-translation"
      role="tabpanel"
      aria-labelledby="tab-translation"
      class="grid gap-5 lg:grid-cols-12"
    >
      <!-- 左側輸入與題目選擇 -->
      <div class="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-7">
        <div>
          <label for="sandbox-item-select" class="mb-1 block text-xs font-semibold text-slate-700">
            1. 選擇 Benchmark 題目（共 {{ benchmarkItems.length }} 題）
          </label>
          <select
            id="sandbox-item-select"
            v-model="selectedItemId"
            class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700"
            @change="onSelectedItemChange"
          >
            <option v-for="item in benchmarkItems" :key="item.id" :value="item.id">
              [{{ item.id }}] {{ item.source }}
            </option>
          </select>
        </div>

        <!-- 一鍵載入經典陷阱案例 -->
        <div class="space-y-1.5">
          <span class="block text-xs font-semibold text-slate-700">
            快速套用經典對照案例：
          </span>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="preset in translationPresets"
              :key="preset.label"
              type="button"
              class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-teal-600 hover:bg-teal-50"
              @click="applyTranslationPreset(preset)"
            >
              {{ preset.label }}
            </button>
          </div>
        </div>

        <div class="rounded-xl bg-slate-50 p-3.5 text-xs">
          <div class="font-semibold text-slate-800">
            原文（{{ selectedItem.mode === "zh" ? "繁中 → 期望輸出印尼文" : "印尼文 → 期望輸出台灣繁中" }}）：
          </div>
          <p class="mt-1 text-sm font-bold text-slate-900">{{ selectedItem.source }}</p>
          <p class="mt-1.5 text-slate-600"><strong>題目判準：</strong>{{ selectedItem.notes }}</p>
        </div>

        <div>
          <div class="mb-1 flex items-center justify-between">
            <label for="candidate-textarea" class="text-xs font-semibold text-slate-700">
              2. 編輯待測譯文（即時觸發 runHardChecks）
            </label>
            <button
              v-if="selectedItem.reference"
              type="button"
              class="text-xs font-semibold text-teal-700 hover:underline"
              @click="candidateText = selectedItem.reference ?? ''"
            >
              還原為參考合格譯文
            </button>
          </div>
          <textarea
            id="candidate-textarea"
            v-model="candidateText"
            rows="4"
            class="w-full rounded-xl border border-slate-300 bg-white p-3 text-sm text-slate-900 focus:border-teal-700"
            placeholder="輸入或修改模型譯文以測試硬性規則反應…"
          />
        </div>
      </div>

      <!-- 右側即時診斷結果 -->
      <div class="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-5">
        <div class="flex items-center justify-between border-b border-slate-100 pb-3">
          <span class="text-xs font-bold uppercase tracking-wider text-slate-500">
            程式硬性檢查即時判定
          </span>
          <span
            data-testid="sandbox-hard-verdict"
            class="rounded-full px-3 py-1 font-mono text-xs font-bold"
            :class="
              liveHardPass
                ? 'bg-emerald-100 text-emerald-900 ring-1 ring-emerald-300'
                : 'bg-rose-100 text-rose-900 ring-1 ring-rose-300'
            "
          >
            {{ liveHardPass ? "MACHINE HARD PASS" : "MACHINE HARD FAIL" }}
          </span>
        </div>

        <HardCheckBadges :result="liveHardCheck" :mode="selectedItem.mode" />

        <div class="space-y-2.5 rounded-xl bg-slate-50 p-3.5 text-xs">
          <div>
            <span class="font-semibold text-slate-700">NFKC 正規化比對字串：</span>
            <p class="mt-0.5 break-words font-mono text-[11px] text-slate-800">
              {{ normalizedCandidate || "（空字串）" }}
            </p>
          </div>

          <div class="grid grid-cols-2 gap-2 border-t border-slate-200 pt-2">
            <div>
              <span class="font-semibold text-slate-700">必要數字集合：</span>
              <div class="mt-1 font-mono text-slate-900">
                {{ requiredNumbers.length > 0 ? `{ ${requiredNumbers.join(", ")} }` : "∅（無數字）" }}
              </div>
            </div>
            <div>
              <span class="font-semibold text-slate-700">譯文抽出數字：</span>
              <div class="mt-1 font-mono text-slate-900">
                {{ candidateNumbers.length > 0 ? `{ ${candidateNumbers.join(", ")} }` : "∅（無數字）" }}
              </div>
            </div>
          </div>

          <div class="border-t border-slate-200 pt-2">
            <span class="font-semibold text-slate-700">題庫必含條件：</span>
            <div class="mt-1 flex flex-wrap gap-1">
              <code
                v-for="cond in selectedItem.mustContain"
                :key="cond"
                class="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-slate-200"
              >
                {{ cond }}
              </code>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Panel 2：危險訊號與抑制沙盒 -->
    <section
      v-else
      id="panel-safety"
      role="tabpanel"
      aria-labelledby="tab-safety"
      class="grid gap-5 lg:grid-cols-12"
    >
      <!-- 左側訊息輸入 -->
      <div class="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-7">
        <div class="space-y-1.5">
          <span class="block text-xs font-semibold text-slate-700">
            點擊對抗式測試範例（觀察觸發 vs 抑制邊界）：
          </span>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="preset in safetyPresets"
              :key="preset.id"
              type="button"
              class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-teal-600 hover:bg-teal-50"
              @click="applySafetyPreset(preset)"
            >
              {{ preset.label }}
            </button>
          </div>
        </div>

        <div>
          <label for="safety-source-textarea" class="mb-1 block text-xs font-semibold text-slate-700">
            1. 看護或家屬傳送的原始訊息（支援繁簡中文、印尼文口語縮寫與混合句）
          </label>
          <textarea
            id="safety-source-textarea"
            v-model="safetyInputText"
            rows="3"
            class="w-full rounded-xl border border-slate-300 bg-white p-3 text-sm text-slate-900 focus:border-teal-700"
            placeholder="輸入照護對話原文，例如：阿嬤剛剛跌倒了 / 怕阿嬤跌倒 / tensi 195/100…"
          />
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div>
            <label for="mock-reply-input" class="mb-1 block text-xs font-semibold text-slate-700">
              2. 模擬翻譯回覆文字
            </label>
            <textarea
              id="mock-reply-input"
              v-model="mockTranslatedReply"
              rows="2"
              class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-700"
            />
          </div>
          <div>
            <label for="mock-phone-input" class="mb-1 block text-xs font-semibold text-slate-700">
              3. 選填緊急聯絡電話（EMERGENCY_CONTACT）
            </label>
            <input
              id="mock-phone-input"
              v-model="mockEmergencyPhone"
              type="text"
              class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-teal-700"
            >
          </div>
        </div>
      </div>

      <!-- 右側偵測類別與 LINE 氣泡預覽 -->
      <div class="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-5">
        <div class="flex items-center justify-between border-b border-slate-100 pb-3">
          <span class="text-xs font-bold uppercase tracking-wider text-slate-500">
            detectDangerSignals() 判定結果
          </span>
          <span
            data-testid="sandbox-safety-verdict"
            class="rounded-full px-3 py-1 font-mono text-xs font-bold"
            :class="
              detectedCategories.length > 0
                ? 'bg-rose-100 text-rose-900 ring-1 ring-rose-300'
                : 'bg-emerald-100 text-emerald-900 ring-1 ring-emerald-300'
            "
          >
            {{
              detectedCategories.length > 0
                ? `觸發 ${detectedCategories.length} 類緊急警訊`
                : "安全放行（未觸發／已抑制）"
            }}
          </span>
        </div>

        <div v-if="detectedCategories.length > 0" class="space-y-2">
          <div
            v-for="cat in detectedCategories"
            :key="cat"
            class="rounded-xl border border-rose-200 bg-rose-50/70 p-3 text-xs"
          >
            <div class="font-bold text-rose-950">
              🚨 {{ DANGER_CATEGORY_MAP[cat]?.label ?? cat }}
              <code class="ml-1 font-mono font-normal text-rose-800">({{ cat }})</code>
            </div>
            <p class="mt-1 text-rose-900">
              {{ DANGER_CATEGORY_MAP[cat]?.whyImmediate }}
            </p>
          </div>
        </div>

        <div v-else class="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 text-xs text-emerald-950">
          此句未命中危急條件，或已被同子句內的<strong>否定／假設／問句／病史／非人物主詞</strong>規則精準抑制，不會在 LINE 附加警訊打擾家屬。
        </div>

        <!-- 模擬 LINE 聊天室實際輸出 -->
        <div class="space-y-1.5">
          <span class="block text-xs font-semibold text-slate-700">
            LINE 聊天室實際送出訊息預覽（appendUrgentWarningIfNeeded）：
          </span>
          <div class="rounded-2xl bg-[#8cabd9]/30 p-4">
            <div class="max-w-full whitespace-pre-wrap rounded-2xl rounded-tl-sm bg-white p-3.5 text-xs leading-relaxed text-slate-900 shadow-sm">
              {{ simulatedLineReply }}
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

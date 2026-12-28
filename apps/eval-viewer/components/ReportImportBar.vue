<!--
檔案用途：提供本地 benchmark-*.json 跑分報告的檔案選取／拖曳匯入列、目前資料來源提示與錯誤恢復訊息。
所在層：apps/eval-viewer/components，嵌入於預設版面或總覽頁頂部。
主要關聯：透過 useBenchmarkReport() 在瀏覽器記憶體解析報告，絕不對外上傳任何資料。
-->
<script setup lang="ts">
import { ref } from "vue"
import { useBenchmarkReport } from "~/composables/useBenchmarkReport"

const {
  activeReport,
  importedFileName,
  importError,
  isUsingDemoSnapshot,
  importReportText,
  resetToDemoSnapshot,
  clearImportError
} = useBenchmarkReport()

const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragging = ref(false)
const lastSuccessMessage = ref<string | null>(null)

const handleFileObject = async (file: File): Promise<void> => {
  lastSuccessMessage.value = null
  const text = await file.text()
  const ok = importReportText(text, file.name)
  if (ok) {
    lastSuccessMessage.value = `已載入本地報告「${file.name}」（僅存於瀏覽器記憶體，未上傳伺服器）。`
  }
}

const onFileInputChange = async (event: Event): Promise<void> => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    await handleFileObject(file)
  }
  // 清空 value，讓使用者修正同一份 JSON 檔案後重新選取同名檔案時仍會觸發 change 事件
  input.value = ""
}

const onDrop = async (event: DragEvent): Promise<void> => {
  isDragging.value = false
  const file = event.dataTransfer?.files?.[0]
  if (file) {
    await handleFileObject(file)
  }
}

const onReset = (): void => {
  lastSuccessMessage.value = null
  resetToDemoSnapshot()
}
</script>

<template>
  <section
    aria-label="評測報告資料來源與本地 JSON 匯入"
    class="rounded-xl border transition-colors"
    :class="
      isDragging
        ? 'border-teal-600 bg-teal-50/70'
        : isUsingDemoSnapshot
          ? 'border-amber-200 bg-amber-50/60'
          : 'border-emerald-200 bg-emerald-50/60'
    "
    @dragover.prevent="isDragging = true"
    @dragleave.prevent="isDragging = false"
    @drop.prevent="onDrop"
  >
    <div class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="min-w-0 space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <span
            class="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset"
            :class="
              isUsingDemoSnapshot
                ? 'bg-amber-100 text-amber-900 ring-amber-300'
                : 'bg-emerald-100 text-emerald-900 ring-emerald-300'
            "
          >
            {{ isUsingDemoSnapshot ? "內建示範對照快照" : "已載入本地正式跑分報告" }}
          </span>
          <span class="text-xs text-slate-600">
            題庫版本：<strong class="font-mono text-slate-800">{{ activeReport.fixtureVersion }}</strong>
            <template v-if="importedFileName">
              · 檔案：<strong class="font-mono text-slate-800">{{ importedFileName }}</strong>
            </template>
          </span>
        </div>
        <p class="text-xs leading-relaxed text-slate-700">
          <template v-if="isUsingDemoSnapshot">
            {{ activeReport.demoNote }}
          </template>
          <template v-else>
            產出時間：{{ activeReport.generatedAt }} · 評審模式：{{
              activeReport.judgeEnabled
                ? `已啟用（${activeReport.judgeModelId ?? "未標記評審模型"}）`
                : "僅執行程式硬性規則（未啟用 --judge）"
            }}
          </template>
        </p>
      </div>

      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <input
          ref="fileInputRef"
          type="file"
          accept="application/json,.json"
          class="sr-only"
          aria-label="選擇 benchmark JSON 報告檔案"
          @change="onFileInputChange"
        >
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-slate-800"
          @click="fileInputRef?.click()"
        >
          <span>匯入 benchmark JSON</span>
        </button>
        <button
          v-if="!isUsingDemoSnapshot"
          type="button"
          class="inline-flex items-center rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          @click="onReset"
        >
          還原示範快照
        </button>
      </div>
    </div>

    <div
      v-if="importError"
      role="alert"
      class="flex items-center justify-between gap-3 border-t border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-900"
    >
      <span><strong>匯入失敗（已保留原報告資料）：</strong>{{ importError }}</span>
      <button
        type="button"
        class="shrink-0 rounded px-2 py-0.5 font-medium text-rose-800 underline hover:bg-rose-100"
        @click="clearImportError"
      >
        關閉提示
      </button>
    </div>

    <div
      v-else-if="lastSuccessMessage"
      role="status"
      class="border-t border-emerald-200 bg-emerald-50/80 px-4 py-1.5 text-xs text-emerald-900"
    >
      {{ lastSuccessMessage }}
    </div>
  </section>
</template>

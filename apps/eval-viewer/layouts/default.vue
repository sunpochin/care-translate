<!--
檔案用途：提供全站一致的無障礙導覽標頭、語料版本徽章、Skip Link 與隱私邊界頁尾。
所在層：apps/eval-viewer/layouts，包覆所有頁面路由。
主要關聯：透過 useEvalDataset() 顯示即時載入的題庫規模（54 題翻譯、245 題危險訊號）。
-->
<script setup lang="ts">
import { useRoute } from "vue-router"
import { useEvalDataset } from "~/composables/useEvalDataset"

const route = useRoute()
const { benchmarkVersion, benchmarkItems, safetyVersion, safetyStats } = useEvalDataset()

const navItems = [
  { to: "/", label: "總覽與模型對照", badge: "3-Tier" },
  { to: "/benchmark", label: "翻譯評測題庫", badge: `${benchmarkItems.length}` },
  { to: "/safety", label: "危險訊號與抑制", badge: `${safetyStats.total}` },
  { to: "/playground", label: "即時規則沙盒", badge: "Live" }
] as const

const isActiveRoute = (target: string): boolean =>
  target === "/" ? route.path === "/" : route.path.startsWith(target)
</script>

<template>
  <div class="flex min-h-screen flex-col">
    <!-- 讓鍵盤與螢幕閱讀器使用者能一鍵跳過重複導覽列 -->
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-slate-900 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
    >
      跳至主要內容
    </a>

    <header class="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div class="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div class="flex flex-col gap-3 py-3.5 md:flex-row md:items-center md:justify-between">
          <div class="flex items-center gap-3">
            <div
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-teal-700 font-mono text-sm font-bold text-white shadow-sm"
              aria-hidden="true"
            >
              CT
            </div>
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <NuxtLink to="/" class="text-base font-bold tracking-tight text-slate-900 sm:text-lg">
                  Care-translate AI 照護評測與安全基準
                </NuxtLink>
                <span
                  class="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-semibold text-teal-800 ring-1 ring-inset ring-teal-200"
                >
                  公開唯讀 · 同構規則引擎
                </span>
              </div>
              <p class="text-xs text-slate-500">
                好溝通翻譯（台灣家庭 × 印尼看護 LINE Bot）· Benchmark {{ benchmarkVersion }}（{{
                  benchmarkItems.length
                }}
                題）· Safety Guard {{ safetyVersion }}（{{ safetyStats.categoryTotal }} 類
                {{ safetyStats.total }} 題）
              </p>
            </div>
          </div>

          <nav aria-label="主要檢視導覽" class="flex flex-wrap gap-1.5">
            <NuxtLink
              v-for="nav in navItems"
              :key="nav.to"
              :to="nav.to"
              :aria-current="isActiveRoute(nav.to) ? 'page' : undefined"
              class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors sm:text-sm"
              :class="
                isActiveRoute(nav.to)
                  ? 'bg-slate-900 text-white shadow-sm'
                  : 'text-slate-700 hover:bg-slate-100'
              "
            >
              <span>{{ nav.label }}</span>
              <span
                class="rounded-full px-1.5 py-0.2 font-mono text-[11px]"
                :class="
                  isActiveRoute(nav.to)
                    ? 'bg-white/20 text-white'
                    : 'bg-slate-200/80 text-slate-700'
                "
              >
                {{ nav.badge }}
              </span>
            </NuxtLink>
          </nav>
        </div>
      </div>
    </header>

    <main id="main-content" tabindex="-1" class="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
      <slot />
    </main>

    <footer class="border-t border-slate-200 bg-white py-5 text-xs text-slate-500">
      <div
        class="mx-auto flex max-w-7xl flex-col justify-between gap-2 px-4 sm:flex-row sm:items-center sm:px-6 lg:px-8"
      >
        <p>
          規則與語料單一來源：<code class="font-mono text-slate-700">scripts/benchmarkRules.ts</code>
          · <code class="font-mono text-slate-700">src/translate/safetyGuard.ts</code>（Nuxt 3 + Vue
          3 + TypeScript SSG）
        </p>
        <p>隱私保證：全題庫均為虛構照護語料；匯入之本地跑分 JSON 僅於瀏覽器記憶體解析，零外部傳輸。</p>
      </div>
    </footer>
  </div>
</template>

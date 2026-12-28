<!--
檔案用途：Nuxt 3 應用程式根入口元件，掛載共用版面（NuxtLayout）與檔案路由頁面（NuxtPage）。
所在層：apps/eval-viewer 根目錄。
主要關聯：對應 layouts/default.vue 與 pages/ 下的四個主要檢視路由。
-->
<template>
  <NuxtRouteAnnouncer />
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
</template>

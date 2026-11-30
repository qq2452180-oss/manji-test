<script setup>
import PageBack from './PageBack.vue';
import { pageBackLabel } from '../lib/page-back.js';

defineProps({
  title: { type: String, default: '' },
  back: { type: String, default: 'index.html' },
  backLabel: String,
  home: { type: String, default: 'index.html' },
});
</script>

<template>
  <header class="site-header">
    <PageBack v-if="back" class="header-back" :href="'./' + back">{{ backLabel || pageBackLabel('./' + back) }}</PageBack>
    <a v-else class="site-brand" :href="'./' + home">慢记</a>
    <span class="site-title">{{ title }}</span>
    <a v-if="back" class="site-brand" :href="'./' + home">慢记</a>
  </header>
</template>

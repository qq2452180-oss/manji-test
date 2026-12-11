<script setup>
import { computed, ref } from 'vue';
import BiographyAiEditor from '../components/BiographyAiEditor.vue';
import PageBack from '../components/PageBack.vue';
import { useWorkflowRead } from '../composables/workflow-read.js';
import { applyBiographyChapterDraft, getBiographyChapterDraft } from '../lib/biography-outline.js';
import { navigate } from '../lib/navigation.js';
import { getBiography, saveBiography } from '../lib/workflow-api.js';
import { biographyUrl, loginUrl } from '../lib/workflow-navigation.js';
import '../styles/prototype-library.css';

const chapterKey = new URLSearchParams(location.search).get('chapter');
const intro = chapterKey === 'intro';
const { data: book, loading, error, authRequired, refresh } = useWorkflowRead(getBiography);
const draft = computed(() => chapterKey && getBiographyChapterDraft(book.value?.body, intro ? null : chapterKey));
const title = computed(() => draft.value?.title || '传记正文');
const readingUrl = computed(() => biographyUrl(draft.value ? (intro ? 'biography-text' : chapterKey) : null));
const saving = ref(false), saveError = ref(''), conflict = ref(false);

function returnToReading() {
  navigate(readingUrl.value, { replace: true });
}

async function saveRevision(revisedText) {
  const base = book.value;
  const original = draft.value;
  if (!original || saving.value || conflict.value) return;
  saving.value = true;
  saveError.value = '';
  try {
    const body = applyBiographyChapterDraft(base.body, original, { title: original.title, body: revisedText });
    await saveBiography(body, base.updated_time);
    if (book.value === base) returnToReading();
  } catch (cause) {
    if (book.value !== base) return;
    conflict.value = cause.status === 409;
    saveError.value = conflict.value
      ? '传记在别处更新了。请先复制想保留的改稿，再返回阅读查看最新正文。'
      : cause.message || '暂时无法保存，请重试。';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <main class="prototype-library" data-testid="biography-ai-page">
    <BiographyAiEditor v-if="draft?.body && book.updated_time" :key="book.updated_time"
      :title="title" :chapter-text="draft.body" :photos="book.photos" :saving="saving" :save-error="saveError" :conflict="conflict"
      @back="returnToReading" @save="saveRevision" />
    <template v-else>
      <PageBack :href="readingUrl">返回阅读</PageBack>
      <p v-if="loading" class="connected-notice" role="status">正在读取本章原文…</p>
      <div v-else-if="error" class="connected-notice connected-error" role="alert">
        {{ error }}
        <a v-if="authRequired" :href="loginUrl()">重新登录</a>
        <button v-else class="connected-retry" @click="refresh">重试</button>
      </div>
      <p v-else class="connected-notice" role="status">当前章节没有可修改的正文，请返回阅读重新选择。</p>
    </template>
  </main>
</template>

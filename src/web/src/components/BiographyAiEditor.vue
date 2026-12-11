<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import BiographyRevisionInput from './BiographyRevisionInput.vue';
import BiographyIllustration from './BiographyIllustration.vue';
import { splitBiographyPhotos } from '../lib/biography-outline.js';
import { reviewBiographyChapter, rewriteBiographyChapter } from '../lib/workflow-api.js';

const props = defineProps({
  title: { type: String, required: true },
  chapterText: { type: String, required: true },
  photos: { type: Array, default: () => [] },
  saving: Boolean,
  saveError: String,
  conflict: Boolean,
});
const emit = defineEmits(['back', 'save']);

const advice = ref('');
const instruction = ref('');
const revisedText = ref('');
const manuscript = computed(() => splitBiographyPhotos(revisedText.value || props.chapterText));
const reviewing = ref(false), rewriting = ref(false);
const reviewError = ref(''), rewriteError = ref('');
const heading = ref(null), composer = ref(null);
const requests = new AbortController();

async function loadAdvice() {
  if (reviewing.value) return;
  reviewing.value = true;
  reviewError.value = '';
  try {
    const result = await reviewBiographyChapter(props.chapterText, { signal: requests.signal });
    if (!requests.signal.aborted) advice.value = result.advice;
  } catch (error) {
    if (!requests.signal.aborted) reviewError.value = error.message;
  } finally {
    reviewing.value = false;
  }
}

async function generateDraft() {
  const request = instruction.value.trim();
  if (!request || rewriting.value) return;
  rewriting.value = true;
  rewriteError.value = '';
  try {
    const result = await rewriteBiographyChapter(props.chapterText, request, advice.value, { signal: requests.signal });
    if (requests.signal.aborted) return;
    revisedText.value = result.revised_text;
    await nextTick();
    heading.value?.focus();
  } catch (error) {
    if (!requests.signal.aborted) rewriteError.value = error.message;
  } finally {
    rewriting.value = false;
  }
}

async function adjustRequest() {
  revisedText.value = '';
  await nextTick();
  composer.value?.focus();
}

onMounted(loadAdvice);
onBeforeUnmount(() => requests.abort());
</script>

<template>
  <article class="revision" data-testid="biography-ai-editor" aria-labelledby="revision-title">
    <header class="revision-bar">
      <button type="button" class="text-action" :disabled="saving" @click="emit('back')">
        <span aria-hidden="true">←</span> 返回阅读
      </button>
    </header>

    <div class="revision-body">
      <h1 id="revision-title" ref="heading" tabindex="-1">
        {{ revisedText ? '改稿预览' : title }}
      </h1>

      <template v-if="!revisedText">
        <section aria-labelledby="revision-original">
          <h2 id="revision-original" class="section-label">本章原文</h2>
          <div class="manuscript" data-testid="revision-original">
            <template v-for="(part, index) in manuscript" :key="index">
              <BiographyIllustration v-if="part.mediaId" :media-id="part.mediaId" :photos="photos" />
              <template v-else>{{ part.text }}</template>
            </template>
          </div>
        </section>

        <aside class="advice" aria-labelledby="revision-advice-title">
          <h2 id="revision-advice-title">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
              <path d="M4 20 15 9M7 16c-.5-5 3-11 9-12 2-.3 4-.2 5-.3 0 2-1 7-4 10-2 2-5 3-10 2Z"/>
            </svg>
            小暖的修改意见
          </h2>
          <p v-if="reviewError" role="alert">
            {{ reviewError }} <button type="button" class="text-action" @click="loadAdvice">重新获取建议</button>
          </p>
          <p v-else role="status">{{ reviewing ? '小暖正在读这一章…' : advice }}</p>
        </aside>
      </template>

      <div v-show="!revisedText" class="composer">
        <BiographyRevisionInput ref="composer" v-model="instruction" :rewriting="rewriting"
          @submit="generateDraft" />
        <span class="sr-only" role="status">{{ rewriting ? '小暖在改稿' : '' }}</span>
        <p v-if="rewriteError" role="alert">{{ rewriteError }}</p>
      </div>

      <template v-if="revisedText">
        <div class="request">
          <div class="request-heading">
            <h2 class="section-label">您的要求</h2>
            <button type="button" class="text-action" :disabled="saving || conflict" @click="adjustRequest">调整要求</button>
          </div>
          <p>{{ instruction }}</p>
        </div>

        <section aria-labelledby="revision-draft">
          <h2 id="revision-draft" class="section-label">{{ title }} · 改后全文</h2>
          <div class="manuscript" data-testid="revision-preview">
            <template v-for="(part, index) in manuscript" :key="index">
              <BiographyIllustration v-if="part.mediaId" :media-id="part.mediaId" :photos="photos" />
              <template v-else>{{ part.text }}</template>
            </template>
          </div>
        </section>

        <p v-if="saveError" role="alert">{{ saveError }}</p>
        <div class="confirm-actions">
          <button type="button" class="action" :disabled="saving" @click="emit('back')">保留原文</button>
          <button type="button" class="action primary" :disabled="saving || conflict" @click="emit('save', revisedText)">
            {{ saving ? '正在保存…' : '确认保存' }}
          </button>
        </div>
      </template>
    </div>
  </article>
</template>

<style scoped>
.revision {
  --revision-accent: #75452d;
  --revision-serif: "Songti SC", "STSong", "Noto Serif SC", "SimSun", serif;
  width: min(100%, 680px);
  margin: 0 auto;
  color: var(--prototype-ink);
  overflow-wrap: anywhere;
}
.revision-bar, .request-heading, .confirm-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.revision-bar {
  min-height: 64px;
  border-bottom: 1px solid var(--prototype-rule);
  color: var(--revision-accent);
  font-size: calc(15px * var(--manji-text-scale, 1));
}
.revision-body { display: grid; gap: 22px; padding: 24px 0; }
.revision h1 {
  margin: 0;
  font: 600 calc(32px * var(--manji-text-scale, 1))/1.4 var(--revision-serif);
}
.revision h2, .revision p { margin: 0; }
.revision .section-label {
  margin-bottom: 9px;
  color: var(--prototype-muted);
  font-size: calc(15px * var(--manji-text-scale, 1));
  font-weight: 500;
}
.manuscript {
  font: 400 calc(19px * var(--manji-text-scale, 1))/1.85 var(--revision-serif);
  white-space: pre-wrap;
}
.advice {
  padding: 16px 19px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--prototype-action) 65%, var(--prototype-paper));
}
.advice h2 {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 6px;
  color: var(--revision-accent);
  font-size: calc(17px * var(--manji-text-scale, 1));
}
.advice h2 svg { flex: none; width: 19px; height: 19px; }
.revision p { font-size: calc(16px * var(--manji-text-scale, 1)); line-height: 1.75; white-space: pre-wrap; }
.revision [role="alert"] { color: #8b3628; }
.composer { display: grid; gap: 8px; }
.request { border-left: 2px solid var(--revision-accent); padding-left: 14px; }
.request-heading .section-label { margin: 0; }
.text-action, .action {
  min-height: 44px;
  font: inherit;
  cursor: pointer;
}
.text-action { padding: 0 2px; background: none; border: 0; color: var(--revision-accent); }
.confirm-actions { flex-wrap: wrap; justify-content: flex-end; }
.action {
  padding: 9px 16px;
  border: 1px solid var(--prototype-rule);
  border-radius: 9px;
  background: var(--prototype-paper);
  color: var(--prototype-ink);
}
.action.primary { background: var(--revision-accent); color: #fffaf2; border-color: transparent; }
button:disabled { opacity: .55; cursor: default; }
@media (max-width: 540px) {
  .revision-bar { min-height: 54px; }
  .revision-body { gap: 18px; padding: 18px 0; }
  .revision h1 { font-size: calc(28px * var(--manji-text-scale, 1)); }
  .manuscript { font-size: calc(18px * var(--manji-text-scale, 1)); }
  .advice { padding: 13px 15px; }
}
</style>

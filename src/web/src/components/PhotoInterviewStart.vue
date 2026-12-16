<script setup>
import { nextTick, ref } from 'vue';
import PageBack from './PageBack.vue';
import InterviewChoice from './InterviewChoice.vue';
import PhotoProgress from './PhotoProgress.vue';

defineProps({ previewUrl: String, disabled: Boolean, progress: String });
const draft = defineModel({ type: String, default: '' });
const emit = defineEmits(['choose', 'cancel', 'start', 'write']);
const writing = ref(false), enlarged = ref(false), editor = ref(null), failedUrl = ref('');

async function write() {
  emit('write');
  writing.value = true;
  await nextTick();
  editor.value?.focus();
}
function back() {
  if (enlarged.value) enlarged.value = false;
  else if (writing.value) writing.value = false;
  else emit('cancel');
}
</script>

<template>
  <section class="photo-start" :class="{ enlarged }" aria-label="照片讲述" @keydown.esc="!disabled && back()">
    <header class="prototype-interview-header">
      <PageBack v-show="!progress" as="button" type="button" :disabled="disabled" @click="back">{{ enlarged ? '收起' : '返回' }}</PageBack>
      <h1>{{ enlarged ? '查看照片' : '照片讲述' }}</h1>
      <button v-if="!enlarged && !progress" type="button" class="photo-link" :disabled="disabled" @click="emit('choose')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="3" width="15" height="15" rx="2"/><circle cx="11" cy="8" r="1.5"/><path d="m8 18 8-8 5 5M2 7v12a3 3 0 0 0 3 3h12"/></svg>
        换一张
      </button>
    </header>
    <div :class="{ 'connected-text-composer': writing && !enlarged }">
      <p v-if="!previewUrl || failedUrl === previewUrl" role="status">当前浏览器无法预览这张照片，仍可发送。</p>
      <button v-else type="button" class="photo-preview" :disabled="disabled" :aria-label="enlarged ? '收起照片' : '放大照片'" @click="enlarged = !enlarged">
        <img :key="previewUrl" :src="previewUrl" alt="待讲述的照片" @error="failedUrl = $event.target.getAttribute('src')">
        <svg v-if="!enlarged && !writing && !progress" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M15 4h5v5M20 4l-6 6M9 20H4v-5m0 5 6-6"/></svg>
      </button>
      <p v-if="writing && progress" class="photo-caption">{{ draft.trim() }}</p>
      <template v-else-if="writing && !enlarged">
        <textarea ref="editor" v-model="draft" aria-label="讲讲这张照片" rows="4" placeholder="这张照片让您想起了什么？" :disabled="disabled"></textarea>
        <button type="button" class="connected-text-send" data-testid="send-first-photo"
          :disabled="disabled || !draft.trim()" @click="emit('start', 'text')">
          发送照片和文字<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7"/></svg>
        </button>
      </template>
    </div>
    <PhotoProgress v-if="progress">{{ progress }}</PhotoProgress>
    <div v-if="!enlarged && !writing" v-show="!progress">
      <h2>讲讲这张照片吧</h2>
      <div class="connected-interview-entry-actions">
        <InterviewChoice mode="voice" hint="小暖先问，您接着讲" data-testid="photo-voice" :disabled="disabled" @click="emit('start', 'voice')">开口说</InterviewChoice>
        <InterviewChoice mode="text" :hint="draft.trim() ? '接着上次写' : '慢慢写，写好再发'" data-testid="photo-text" :disabled="disabled" @click="write">打字讲</InterviewChoice>
      </div>
    </div>
  </section>
</template>

<style scoped>
.photo-start h1 { grid-column:2; }
.photo-caption {
  margin:10px 6px 2px; font-size:calc(18px * var(--manji-text-scale,1)); line-height:1.55;
  display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; white-space:pre-wrap; overflow-wrap:anywhere;
}
.photo-start h2 { font-size:calc(19px * var(--manji-text-scale,1)); font-weight:500; margin:22px 0 12px; }
.photo-preview { display:block; position:relative; width:100%; border:0; padding:0; border-radius:16px; overflow:hidden; background:#eae1d3; }
.photo-preview img { display:block; width:100%; max-height:min(38dvh,300px); object-fit:contain; }
.connected-text-composer img { max-height:min(34dvh,253px); }
.connected-text-composer textarea { margin-top:10px; }
.connected-text-send { margin-top:14px; width:100%; }
.enlarged img { max-height:none; }
@media (max-width:759px) {
  .enlarged .photo-preview { width:100vw; margin-left:calc(50% - 50vw); border-radius:0; }
}
.photo-preview svg { position:absolute; right:11px; bottom:11px; width:37px; height:37px; padding:9px; background:#fffdf8; border-radius:50%; color:var(--prototype-ink); }
</style>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { getAuthToken } from '../lib/api.js';
import { getInterviewPhoto } from '../lib/workflow-api.js';

const props = defineProps({
  sessionId: { type: [String, Number], required: true },
  mediaId: { type: [String, Number], required: true },
  index: { type: Number, default: 0 },
  inRing: Boolean,
  zoomable: Boolean,
});
const url = ref(''), loading = ref(false), failed = ref(false), accountChanged = ref(false);
const viewer = ref(null);
let alive = true, generation = 0;

function clear() {
  generation++;
  if (url.value) URL.revokeObjectURL(url.value);
  url.value = '';
  loading.value = false;
  failed.value = false;
}
async function load() {
  if (!alive || loading.value || url.value || accountChanged.value) return;
  const owner = getAuthToken();
  if (!owner) { accountChanged.value = true; return; }
  const epoch = ++generation, session = props.sessionId, media = props.mediaId;
  const current = () => alive && epoch === generation && owner === getAuthToken()
    && !accountChanged.value && session === props.sessionId && media === props.mediaId;
  loading.value = true; failed.value = false;
  try {
    const blob = await getInterviewPhoto(session, media);
    if (current()) url.value = URL.createObjectURL(blob);
  } catch (_) {
    if (current()) failed.value = true;
  } finally {
    if (current()) loading.value = false;
  }
}
function imageFailed(event) {
  if (event.target.getAttribute('src') !== url.value) return;
  clear(); failed.value = true;
}
function identityChanged() { clear(); accountChanged.value = true; }
watch(() => [props.sessionId, props.mediaId], () => {
  clear(); accountChanged.value = false; void load();
});
onMounted(() => {
  window.addEventListener('manji:auth-changed', identityChanged);
  void load();
});
onBeforeUnmount(() => {
  alive = false; clear();
  window.removeEventListener('manji:auth-changed', identityChanged);
});
</script>

<template>
  <figure class="connected-interview-photo" :class="{ 'in-ring': inRing }" :aria-busy="loading" data-testid="interview-photo">
    <template v-if="url && (inRing || zoomable)">
      <button type="button" class="photo-thumb" aria-haspopup="dialog" :aria-label="`放大回忆照片 ${index + 1}`" @click="viewer.showModal()">
        <img :src="url" :alt="`回忆照片 ${index + 1}`" loading="lazy" @error="imageFailed">
        <svg v-if="inRing" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M15 4h5v5M20 4l-6 6M9 20H4v-5m0 5 6-6"/>
        </svg>
      </button>
      <dialog ref="viewer" class="photo-viewer" aria-label="查看照片" @click="viewer.close()">
        <button type="button" autofocus>收起照片</button>
        <img :src="url" :alt="`回忆照片 ${index + 1}`" loading="lazy">
      </dialog>
    </template>
    <img v-else-if="url" :src="url" :alt="`回忆照片 ${index + 1}`" loading="lazy" @error="imageFailed">
    <span v-else-if="accountChanged">照片已隐藏，请重新打开讲述。</span>
    <button v-else-if="failed" type="button" @click="load">{{ inRing ? '点击重试' : '图片未加载，点击重试' }}</button>
    <span v-else role="status">{{ inRing ? '读取中…' : '正在读取图片…' }}</span>
  </figure>
</template>

<style scoped>
.connected-interview-photo { width:fit-content; max-width:min(100%,240px); margin:8px 0; }
.connected-interview-photo > img { display:block; width:auto; max-width:100%; max-height:200px; object-fit:contain; border-radius:10px; }
.connected-interview-photo span { display:block; font-size:calc(16px * var(--manji-text-scale,1)); line-height:1.6; }
.connected-interview-photo button { min-height:44px; max-width:100%; padding:0; border:0; background:transparent; color:inherit; font:inherit; font-size:calc(16px * var(--manji-text-scale,1)); line-height:1.5; }
.connected-interview-photo > button:not(.photo-thumb) { padding:8px 12px; border:1px solid currentColor; border-radius:8px; }
.photo-thumb, .photo-thumb img { display:block; width:100%; }
.in-ring { position:absolute; inset:31%; display:flex; align-items:center; justify-content:center; width:auto; margin:0; color:var(--prototype-ink); background:#fffdf6; border-radius:50%; }
.in-ring .photo-thumb, .in-ring .photo-thumb img { height:100%; border-radius:50%; object-fit:cover; }
.connected-interview-photo.in-ring .photo-thumb svg { position:absolute; right:0; bottom:0; width:34px; height:34px; padding:8px; background:#fffdf8; border-radius:50%; box-shadow:0 2px 10px #4a331a14; }
.photo-viewer { max-width:90vw; padding:0 0 12px; border:0; border-radius:16px; background:var(--prototype-paper); color:var(--prototype-ink); }
.photo-viewer::backdrop { background:#2f271fb3; }
.photo-viewer button { display:block; margin:4px 16px; }
.photo-viewer img { display:block; max-width:90vw; max-height:calc(90dvh - 64px); margin:auto; object-fit:contain; }
</style>

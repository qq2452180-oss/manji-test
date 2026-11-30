<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { getAuthToken } from '../lib/api.js';
import { getInterviewPhoto } from '../lib/workflow-api.js';

const props = defineProps({
  sessionId: { type: [String, Number], required: true },
  mediaId: { type: [String, Number], required: true },
  index: { type: Number, default: 0 },
});
const url = ref(''), loading = ref(false), failed = ref(false), accountChanged = ref(false);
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
  <figure class="connected-interview-photo" :aria-busy="loading" data-testid="interview-photo">
    <img v-if="url" :src="url" :alt="`回忆照片 ${index + 1}`" loading="lazy" @error="imageFailed">
    <span v-else-if="accountChanged">照片已隐藏，请重新打开讲述。</span>
    <button v-else-if="failed" type="button" @click="load">图片未加载，点击重试</button>
    <span v-else role="status">正在读取图片…</span>
  </figure>
</template>

<style scoped>
.connected-interview-photo { width:fit-content; max-width:min(100%,240px); margin:8px 0; }
.connected-interview-photo img { display:block; width:auto; max-width:100%; max-height:200px; object-fit:contain; border-radius:10px; }
.connected-interview-photo span { display:block; font-size:calc(16px * var(--manji-text-scale,1)); line-height:1.6; }
.connected-interview-photo button { min-height:44px; max-width:100%; padding:8px 12px; border:1px solid currentColor; border-radius:8px; background:transparent; color:inherit; font:inherit; font-size:calc(16px * var(--manji-text-scale,1)); line-height:1.5; }
</style>

<script setup>
import { ref } from 'vue';

defineProps({
  file: { type: File, required: true },
  previewUrl: { type: String, required: true },
  disabled: Boolean,
});
defineEmits(['remove']);
const failedPreviewUrl = ref(null);
</script>

<template>
  <div class="connected-text-attachment" data-testid="selected-photo">
    <img v-if="previewUrl && previewUrl !== failedPreviewUrl" :key="previewUrl" :src="previewUrl"
      class="connected-text-attachment-preview" alt="待发送的图片" @error="failedPreviewUrl = $event.currentTarget.getAttribute('src')">
    <span>{{ file.name }}<span v-if="!previewUrl || previewUrl === failedPreviewUrl" class="preview-notice" role="status">无法预览，仍可发送</span></span>
    <slot />
    <button type="button" :disabled="disabled" aria-label="移除待发送图片" @click="$emit('remove')">
      <svg v-if="$slots.default" width="22" height="22" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
      <template v-else>移除</template>
    </button>
  </div>
</template>

<style scoped>
.connected-text-attachment {
  display:flex;
  align-items:center;
  flex-wrap:wrap;
  gap:10px;
  min-width:0;
  margin:12px 0;
  padding:10px;
  border:1px solid var(--prototype-rule);
  border-radius:12px;
  background:#f8f3ea;
  font-size:calc(15px * var(--manji-text-scale,1));
  line-height:1.5;
}
.connected-text-attachment-preview {
  flex:none;
  width:76px;
  height:68px;
  border-radius:6px;
  object-fit:contain;
}
.connected-text-attachment > span { flex:1; min-width:0; overflow-wrap:anywhere; }
.preview-notice { display:block; }
.connected-text-attachment button, :slotted(.photo-replace) {
  flex:none;
  min-height:44px;
  padding:8px 10px;
  border:0;
  border-radius:8px;
  background:transparent;
  color:#b84007;
  font-size:calc(16px * var(--manji-text-scale,1));
}
.connected-text-attachment button:disabled { color:#665d54; }
.is-text-screen .connected-text-attachment { margin:0 0 8px; padding:0; background:none; border:0; gap:4px; }
.is-text-screen .connected-text-attachment-preview { width:min(34%,96px); height:75px; object-fit:cover; border-radius:11px; }
.is-text-screen .connected-text-attachment-preview + span { display:none; }
.is-text-screen .connected-text-attachment button { display:grid; place-items:center; min-width:44px; color:var(--prototype-muted); }
:slotted(.photo-replace) { margin-left:auto; }
</style>

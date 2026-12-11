<script setup>
import { computed } from 'vue';
import ConnectedInterviewPhoto from './ConnectedInterviewPhoto.vue';

const props = defineProps({
  photos: { type: Array, default: () => [] },
  mediaId: { type: String, required: true },
});
const index = computed(() => props.photos.findIndex(photo => String(photo.media_id) === props.mediaId));
</script>

<template>
  <ConnectedInterviewPhoto v-if="index >= 0" class="illustration" :session-id="photos[index].session_id"
    :media-id="mediaId" :index="index" />
  <p v-else class="prototype-row-meta">这张照片暂时无法显示。</p>
</template>

<style scoped>
.illustration { width: fit-content; max-width: 100%; margin: 1.2em auto; }
.illustration :deep(img) { max-height: min(70vh, 560px); border-radius: 4px; }
</style>

<script setup>
import { computed, ref, watch } from 'vue';

const props = defineProps({
  src: { type: String, required: true },
  initial: Object,
});
const emit = defineEmits(['preview', 'ready', 'error']);
const ratio = 1.755;
const image = ref(null);
const frame = ref(null);
let drag = null;

watch(() => props.src, () => {
  frame.value = null;
  drag = null;
  emit('ready', false);
}, { immediate: true });

// 取景框用原图的相对坐标表示，书封预览和导出共用同一块区域。
function setFrame({ x, y, zoom }) {
  const aspect = image.value.naturalWidth / image.value.naturalHeight;
  const width = Math.min(1, ratio / aspect) * 100 / zoom;
  const height = Math.min(1, aspect / ratio) * 100 / zoom;
  const left = Math.min(1 - width, Math.max(0, x - width / 2));
  const top = Math.min(1 - height, Math.max(0, y - height / 2));
  frame.value = {
    left, top, width, height, zoom,
    x: left + width / 2, y: top + height / 2,
  };
  emit('preview', preview.value);
}

const preview = computed(() => {
  if (!frame.value) return;
  const { left, top, width, height } = frame.value;
  return {
    width: 100 / width + '%', height: 100 / height + '%',
    left: -100 * left / width + '%', top: -100 * top / height + '%',
  };
});

function loaded() {
  setFrame(props.initial ?? { x: 0.5, y: 0.5, zoom: 100 });
  emit('ready', true);
}

function move(dx, dy, from = frame.value) {
  setFrame({ x: from.x - dx * from.width, y: from.y - dy * from.height, zoom: from.zoom });
}

function startDrag(event) {
  if (!frame.value || drag || event.button !== 0) return;
  event.currentTarget.setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, start: frame.value, x: event.clientX, y: event.clientY };
}

function dragPhoto(event) {
  if (drag?.id !== event.pointerId) return;
  const { clientWidth, clientHeight } = event.currentTarget;
  move((event.clientX - drag.x) / clientWidth, (event.clientY - drag.y) / clientHeight, drag.start);
}

async function crop() {
  const { naturalWidth, naturalHeight } = image.value;
  const { left, top, width, height, x, y, zoom } = frame.value;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.min(1404, Math.round(width * naturalWidth)));
  canvas.height = Math.max(1, Math.round(canvas.width / ratio));
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image.value, left * naturalWidth, top * naturalHeight,
    width * naturalWidth, height * naturalHeight, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  if (!blob) throw new Error('照片裁剪失败，请重新选择照片。');
  return { blob, position: { x, y, zoom } };
}

defineExpose({ crop });
</script>

<template>
  <div class="cover-cropper">
    <div class="crop-frame" @pointerdown="startDrag" @pointermove="dragPhoto" @lostpointercapture="drag = null">
      <img :key="src" ref="image" :src="src" :style="preview" alt="照片取景" draggable="false"
        @load="loaded" @error="emit('error', '这张照片无法打开，请试试 JPG 或 PNG 图片。')" />
    </div>
    <template v-if="frame">
      <p>拖动照片，调整画面</p>
      <label>
        <span>缩放 <output>{{ frame.zoom }}%</output></span>
        <input type="range" min="100" max="300" :value="frame.zoom" aria-label="照片缩放比例"
          @input="setFrame({ ...frame, zoom: $event.target.valueAsNumber })" />
      </label>
      <div class="crop-controls" role="group" aria-label="微调照片">
        <button type="button" aria-label="向左移动" :disabled="frame.left + frame.width >= 1" @click="move(-0.04, 0)">←</button>
        <button type="button" aria-label="向右移动" :disabled="frame.left <= 0" @click="move(0.04, 0)">→</button>
        <button type="button" aria-label="向上移动" :disabled="frame.top + frame.height >= 1" @click="move(0, -0.04)">↑</button>
        <button type="button" aria-label="向下移动" :disabled="frame.top <= 0" @click="move(0, 0.04)">↓</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.cover-cropper { display:grid; gap:14px; width:100%; min-width:0; font-size:16px; }
.crop-frame {
  position:relative; overflow:hidden; width:100%; aspect-ratio:1.755; border-radius:5px;
  background:var(--prototype-action); cursor:grab; touch-action:none; user-select:none;
}
.crop-frame:active { cursor:grabbing; }
.crop-frame img { position:absolute; max-width:none; max-height:none; pointer-events:none; }
.crop-frame::after {
  content:""; position:absolute; inset:0; pointer-events:none;
  background:linear-gradient(to right, transparent calc(100% - 1px), #ffffff80 0),
             linear-gradient(to bottom, transparent calc(100% - 1px), #ffffff80 0);
  background-size:calc(100% / 3) calc(100% / 3);
}
.cover-cropper p { margin:0; color:var(--prototype-muted); font-size:14px; text-align:center; }
.cover-cropper label span { display:flex; justify-content:space-between; }
.cover-cropper output { font-variant-numeric:tabular-nums; color:var(--prototype-muted); }
.cover-cropper input { display:block; width:100%; height:32px; margin:0; accent-color:#914623; }
.crop-controls { display:flex; gap:10px; justify-content:center; }
.crop-controls button {
  width:44px; height:44px; border:1px solid #d9ccb9; border-radius:9px;
  color:var(--prototype-ink); background:transparent; font-size:20px;
}
.crop-controls button:disabled { opacity:.38; }
.crop-controls button:enabled:active { background:var(--prototype-action); }
</style>

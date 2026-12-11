<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { transcribeSpeech } from '../lib/api.js';
import { startWavRecording } from '../lib/wav-recording.js';

const props = defineProps({
  modelValue: { type: String, default: '' },
  rewriting: Boolean,
});
const emit = defineEmits(['update:modelValue', 'submit']);
const step = ref(props.modelValue ? 'typing' : 'choose');
const field = ref(null), voiceButton = ref(null), previewButton = ref(null);
const notice = ref('');
let session = null;
let recorder = null;

function focus() {
  (field.value || voiceButton.value)?.focus();
}
defineExpose({ focus });

async function startTyping() {
  step.value = 'typing';
  await nextTick();
  focus();
}

function releaseRecording() {
  session?.abort();
  recorder?.cancel();
  session = null;
  recorder = null;
}

function recordingError(message) {
  releaseRecording();
  step.value = 'retry';
  notice.value = message;
}

async function startRecording() {
  if (session || props.rewriting) return;
  const current = new AbortController();
  session = current;
  step.value = 'opening';
  notice.value = '';
  if (props.modelValue) emit('update:modelValue', '');
  try {
    const capture = await startWavRecording({
      signal: current.signal,
      onInterrupted(message) {
        if (!current.signal.aborted) notice.value = message;
      },
    });
    if (current.signal.aborted) {
      capture.cancel();
      return;
    }
    recorder = capture;
    step.value = 'listening';
  } catch (error) {
    if (!current.signal.aborted) recordingError(error.message || '麦克风未能开启，请重试。');
  }
}

async function finishRecording() {
  if (step.value !== 'listening') return;
  const current = session;
  step.value = 'transcribing';
  notice.value = '';
  try {
    const wav = await recorder.stop();
    if (current.signal.aborted) return;
    const result = await transcribeSpeech(wav, 'audio/wav', '', { signal: current.signal });
    if (current.signal.aborted) return;
    const text = result.text?.trim();
    if (!text) throw new Error('没有听清，请再说一次。');
    releaseRecording();
    emit('update:modelValue', text);
    step.value = 'transcript';
    await nextTick();
    previewButton.value?.focus();
  } catch (error) {
    if (!current.signal.aborted) recordingError(error.message || '这次语音没能转成文字，请重新录音。');
  }
}

function leavePage() {
  if (session) recordingError('录音已结束，请重新录音。');
}
onMounted(() => window.addEventListener('pagehide', leavePage));
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', leavePage);
  releaseRecording();
});
</script>

<template>
  <div class="revision-input" role="group" aria-label="提出修改要求">
    <div class="input-heading">
      <label v-if="step === 'typing' || step === 'transcript'" for="chapter-revision-instruction">
        {{ step === 'transcript' ? '您刚才说的是（可编辑）' : '想怎么改？' }}
      </label>
      <h2 v-else>想怎么改？</h2>
      <button v-if="step === 'transcript'" ref="voiceButton" type="button" class="record-again"
        :disabled="rewriting" @click="startRecording">重新录音</button>
    </div>

    <div v-if="step === 'choose'" class="input-tools">
      <button ref="voiceButton" type="button" class="primary-action" :disabled="rewriting" @click="startRecording">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>
        语音输入
      </button>
      <button type="button" class="keyboard-button" :disabled="rewriting" @click="startTyping">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h.2m3.6 0h.2m3.6 0h.2m3.6 0h.2M6 12h.2m3.6 0h.2m3.6 0h.2m3.6 0h.2M8 15h8"/></svg>
        打字
      </button>
    </div>

    <textarea v-if="step === 'typing' || step === 'transcript'" id="chapter-revision-instruction" ref="field" class="instruction-box"
      :value="modelValue" rows="3" :disabled="rewriting" placeholder="写下您想改的地方。"
      @input="emit('update:modelValue', $event.target.value)"></textarea>
    <button v-if="step === 'typing' || step === 'transcript'" ref="previewButton" type="button" class="primary-action"
      :aria-busy="rewriting" :disabled="rewriting || !modelValue.trim()" @click="emit('submit')">
      <svg v-if="rewriting" class="writing-pencil" viewBox="0 0 28 24" aria-hidden="true">
        <path class="pencil-stroke" d="M2 21h9" pathLength="1"/>
        <g class="pencil-tip"><path d="m11 16-.8 4.5 4.5-.8L25 9.4l-3.7-3.7zM19 8l3.7 3.7"/></g>
      </svg>
      {{ rewriting ? '小暖在改稿' : '看改稿' }}
    </button>

    <template v-if="['opening', 'listening', 'transcribing', 'retry'].includes(step)">
      <div class="instruction-box" role="status">
        <template v-if="notice">{{ notice }}</template>
        <template v-else-if="step === 'opening'">正在开启麦克风…</template>
        <template v-else-if="step === 'listening'">正在录音，您慢慢说。</template>
        <template v-else>正在转成文字…</template>
      </div>
      <button v-if="step === 'retry'" ref="voiceButton" type="button" class="primary-action"
        :disabled="rewriting" @click="startRecording">重新录音</button>
      <button v-else type="button" class="primary-action" :disabled="step !== 'listening'" @click="finishRecording">
        {{ step === 'transcribing' ? '正在转文字…' : '说好了，转成文字' }}
      </button>
    </template>
  </div>
</template>

<style scoped>
.revision-input { display: grid; gap: 10px; min-width: 0; }
.input-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.input-heading h2, .input-heading label {
  margin: 0; font-size: calc(18px * var(--manji-text-scale, 1)); font-weight: 600; color: var(--prototype-ink);
}
.input-tools { display: grid; grid-template-columns: minmax(0, 3fr) minmax(max-content, 1fr); gap: 10px; }
.revision-input button {
  display: inline-flex; align-items: center; justify-content: center; gap: 9px;
  min-height: 48px; padding: 9px 16px; border: 1px solid transparent; border-radius: 10px;
  font: inherit; font-size: calc(17px * var(--manji-text-scale, 1)); font-weight: 550; cursor: pointer;
}
.revision-input button:focus-visible, textarea:focus-visible { outline: 2px solid var(--revision-accent); outline-offset: 2px; }
.revision-input svg { flex: none; width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.primary-action { background: var(--revision-accent); color: #fffaf2; }
.revision-input .keyboard-button { background: var(--prototype-paper); border-color: #c9b9a5; color: var(--revision-accent); }
.revision-input .record-again { background: transparent; color: var(--revision-accent); padding-inline: 4px; font-size: calc(15px * var(--manji-text-scale, 1)); }
.instruction-box {
  box-sizing: border-box; width: 100%; min-width: 0; min-height: 5em; margin: 0; padding: 12px 15px;
  border: 1px solid #c9b9a5; border-radius: 10px; background: color-mix(in srgb, var(--prototype-paper) 40%, #fff);
  color: var(--prototype-ink); font: inherit; font-size: calc(18px * var(--manji-text-scale, 1)); line-height: 1.65;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
textarea.instruction-box { border-color: var(--revision-accent); resize: vertical; }
textarea::placeholder { color: #756b60; }
.revision-input button:disabled { cursor: default; }
.primary-action:disabled { background: var(--prototype-action); color: #6a5d50; }
.primary-action[aria-busy="true"] { background: var(--revision-accent); color: #fffaf2; opacity: 1; }
@media (prefers-reduced-motion: no-preference) {
  .writing-pencil .pencil-tip { animation: write-with-pencil .78s ease-out both; }
  .writing-pencil .pencil-stroke { stroke-dasharray: 1; animation: draw-pencil-stroke .78s ease-out both; }
}
@keyframes write-with-pencil {
  from { transform: translate(-8px, -1px); }
  to { transform: translate(0, 0); }
}
@keyframes draw-pencil-stroke {
  from { stroke-dashoffset: 1; }
  to { stroke-dashoffset: 0; }
}
@media (hover: hover) {
  .primary-action:enabled:hover:not([aria-busy]) { background: #643a25; }
  .keyboard-button:enabled:hover { border-color: var(--revision-accent); }
  .record-again:enabled:hover { text-decoration: underline; }
}
</style>

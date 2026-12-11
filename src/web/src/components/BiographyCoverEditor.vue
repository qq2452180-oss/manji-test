<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue';
import BiographyCover, { coverColors } from './BiographyCover.vue';
import CoverPhotoCropper from './CoverPhotoCropper.vue';
import { saveBiographyCover } from '../lib/workflow-api.js';
import hometown from '../assets/prototype-memories/hometown.webp';
import boats from '../assets/prototype-memories/paper-boats.webp';
import family from '../assets/prototype-memories/family-table.webp';

const props = defineProps({ cover: Object, photoUrl: String });
const emit = defineEmits(['cancel', 'saved']);
const fields = [
  { key: 'title', label: '书名', limit: 16, hint: '给传记起个名字' },
  { key: 'subtitle', label: '副标题', limit: 28, hint: '选填，写一句想留在封面上的话' },
  { key: 'author_name', label: '作者姓名', limit: 12, hint: '选填，可用本名或笔名' },
];
const presets = [
  { src: hometown, label: '故乡小巷' }, { src: boats, label: '纸船' }, { src: family, label: '团圆饭' },
];
const draft = reactive({
  title: props.cover.title, subtitle: props.cover.subtitle || '',
  author_name: props.cover.author_name || '', color: props.cover.color,
});
const dialog = ref(null), upload = ref(null), cropper = ref(null);
const tab = ref('文字'), enlarged = ref(false), busy = ref(false), error = ref('');
const local = shallowRef(props.cover.photo_url ? { src: props.photoUrl, label: '我的照片' } : null);
const choices = computed(() => local.value?.src ? [local.value, ...presets] : presets);
const selected = shallowRef(local.value);
const cropping = shallowRef(null), cropStyle = ref(null), cropReady = ref(false);
const heading = computed(() => cropping.value ? '调整照片' : enlarged.value ? '封面预览' : '编辑封面');
const urls = [];
function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  urls.push(url);
  return url;
}

onMounted(() => dialog.value.showModal());
onBeforeUnmount(() => {
  dialog.value.close();
  urls.forEach(url => URL.revokeObjectURL(url));
});

function startCrop(photo) {
  error.value = '';
  cropStyle.value = null;
  cropReady.value = false;
  cropping.value = photo;
}

function chooseFile(event) {
  const file = event.target.files[0];
  if (file) startCrop({ src: objectUrl(file), label: '我的照片' });
  event.target.value = '';
}

function back() {
  if (busy.value) return;
  error.value = '';
  if (cropping.value) cropping.value = null;
  else if (enlarged.value) enlarged.value = false;
  else emit('cancel');
}

async function confirm() {
  busy.value = true;
  error.value = '';
  try {
    if (cropping.value) {
      const { blob, position } = await cropper.value.crop();
      local.value = { src: cropping.value.src, label: '我的照片', preview: objectUrl(blob), blob, position };
      selected.value = local.value;
      cropping.value = null;
      return;
    }
    const choice = selected.value;
    let photo = choice?.blob;
    if (presets.includes(choice)) {
      const response = await fetch(choice.src);
      if (!response.ok) throw new Error('照片加载失败，请重新选择。');
      photo = await response.blob();
    }
    const saved = await saveBiographyCover({ ...draft, photo, remove_photo: !!props.cover.photo_url && !choice });
    emit('saved', saved, photo);
  } catch (cause) {
    error.value = cause.message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <dialog ref="dialog" class="cover-dialog" aria-labelledby="cover-heading" @cancel.self.prevent="back">
    <header>
      <h2 id="cover-heading">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/></svg>
        {{ heading }}
      </h2>
      <button type="button" :disabled="busy" @click="back">{{ enlarged ? '继续编辑' : '取消' }}</button>
      <button type="button" class="save" :disabled="busy || (cropping ? !cropReady : !draft.title.trim())" @click="confirm">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4.5 4.5L20 6"/></svg>
        {{ cropping ? '完成' : busy ? '保存中…' : '保存封面' }}
      </button>
    </header>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="workspace" :class="{ enlarged, cropping }">
      <div class="stage">
        <div class="stage-book">
          <BiographyCover :cover="draft" :photo-url="cropping?.src || selected?.preview || selected?.src"
            :photo-style="cropping ? cropStyle : null" />
        </div>
        <button v-if="!cropping && !enlarged" type="button" :disabled="busy" @click="enlarged = true">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4"/></svg>
          放大预览
        </button>
      </div>
      <fieldset v-if="!enlarged" :disabled="busy">
        <CoverPhotoCropper v-if="cropping" ref="cropper" :src="cropping.src" :initial="cropping.position"
          @preview="cropStyle = $event" @ready="cropReady = $event" @error="error = $event" />
        <template v-else>
          <div class="tabs" role="group" aria-label="编辑内容">
            <button v-for="name in ['文字', '照片', '颜色']" :key="name" type="button"
              :aria-pressed="tab === name" @click="tab = name">{{ name }}</button>
          </div>
          <div class="fields" :class="{ current: tab === '文字' }">
            <label v-for="field in fields" :key="field.key">
              <span class="line">{{ field.label }}<small>{{ draft[field.key].length }} / {{ field.limit }}</small></span>
              <input v-model="draft[field.key]" :name="field.key" :maxlength="field.limit" :aria-label="field.label"
                :placeholder="field.hint" :required="field.key === 'title'" autocomplete="off">
            </label>
          </div>
          <div class="block" :class="{ current: tab === '照片' }">
            <div class="line">
              封面照片
              <button v-if="selected?.src" type="button" class="adjust" @click="startCrop(selected)">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 2v16h16M2 6h16v16"/></svg>
                调整位置
              </button>
            </div>
            <input ref="upload" type="file" accept="image/*" hidden @change="chooseFile">
            <div class="photos" role="group" aria-label="选择照片">
              <button type="button" class="upload" aria-label="从设备上传照片" @click="upload.click()">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 4v16M4 12h16"/></svg>上传
              </button>
              <button v-for="photo in choices" :key="photo.src" type="button"
                :aria-pressed="selected === photo" :aria-label="photo.label" @click="selected = photo">
                <img :src="photo.preview || photo.src" alt="">
              </button>
              <button type="button" :aria-pressed="!selected" @click="selected = null">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 3l18 18M8 4h12v12M4 8v12h13M4 16l5-5"/></svg>无图
              </button>
            </div>
          </div>
          <div class="block" :class="{ current: tab === '颜色' }">
            <div class="line">封面颜色<small>{{ coverColors[draft.color].name }}</small></div>
            <div class="swatches" role="group" aria-label="选择颜色">
              <button v-for="(color, key) in coverColors" :key="key" type="button"
                :aria-pressed="draft.color === key" :aria-label="color.name" :title="color.name" @click="draft.color = key">
                <span :style="{ background: color.cloth, color: color.foil }">
                  <svg v-if="draft.color === key" aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4.5 4.5L20 6"/></svg>
                </span>
              </button>
            </div>
          </div>
        </template>
      </fieldset>
    </div>
  </dialog>
</template>

<style scoped>
:global(html:has(.cover-dialog[open])) { overflow:hidden; }
.cover-dialog {
  --accent:#934c29; --rule:#ded3c3;
  width:min(780px, 94vw); max-width:none; max-height:94dvh; padding:0; margin:auto;
  border:none; border-radius:17px; background:#fbf8f1; color:#4c3e32;
  box-shadow:0 25px 80px #2d200e40; overscroll-behavior:contain;
}
.cover-dialog::backdrop { background:#30231666; backdrop-filter:blur(3px); }
header, h2, button, .line, .swatches { display:flex; align-items:center; }
button { justify-content:center; gap:6px; padding:0; border-radius:8px; background:transparent; }
button:disabled { opacity:.5; }
svg { width:19px; height:19px; fill:none; stroke:currentColor; stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round; }
header {
  position:sticky; top:0; z-index:1; padding:13px 22px; background:inherit; border-bottom:1px solid var(--rule);
  gap:10px; font-size:15px;
}
header h2 { margin-right:auto; gap:10px; font-size:20px; }
header h2 svg { width:23px; height:23px; color:var(--accent); }
header button { min-height:42px; padding:0 14px; }
.save { background:var(--accent); color:#fffaf2; font-weight:500; }
.save:enabled:hover { background:#803e20; }
[role=alert] { color:#983915; padding:8px 22px; font-size:14px; background:#f9e5d8; }
.workspace { display:grid; grid-template-columns:46% 54%; }
.stage {
  position:relative; display:flex; flex-direction:column; align-items:center; justify-content:center;
  gap:26px; padding:32px 0 20px; background:radial-gradient(ellipse at 25% 20%, #f4ebdc, #e6d7c1 85%);
}
.stage-book { width:min(73%, 263px); }
.stage button { min-height:40px; padding:0 12px; font-size:14px; }
.stage button:hover { background:#ffffff4d; }
.enlarged { display:block; }
.enlarged .stage { padding:36px 0 48px; }
.enlarged .stage-book { width:min(78%, 440px, 54dvh); }
fieldset {
  display:grid; align-content:center; gap:18px; min-width:0; margin:0; padding:24px 28px 26px;
  border:none; font-size:15px;
}
.tabs { display:none; }
.fields, .block, label { display:grid; gap:7px; min-width:0; }
.fields { gap:13px; }
.line { justify-content:space-between; line-height:22px; font-weight:500; }
small { font-size:13px; font-weight:400; color:var(--prototype-muted); font-variant-numeric:tabular-nums; }
label input {
  width:100%; height:43px; min-width:0; padding:8px 12px; border:1px solid var(--rule);
  border-radius:9px; font-size:16px; background:#fffdf9; color:inherit;
}
label input:focus { outline:0; border-color:var(--accent); box-shadow:0 0 0 3px #934c2917; }
label input::placeholder { color:var(--prototype-muted); font-size:14px; }
.adjust { min-height:34px; margin-block:-6px; color:var(--accent); font-size:14px; }
.adjust svg { width:16px; }
.photos { display:grid; grid-auto-flow:column; grid-auto-columns:minmax(0,1fr); gap:10px; }
.photos button {
  position:relative; flex-direction:column; gap:2px; width:100%; min-height:50px; aspect-ratio:1.1;
  background:#fffdf9; color:var(--prototype-muted); font-size:12px; line-height:1.3; box-shadow:inset 0 0 0 1px var(--rule);
}
.photos .upload { border:1px dashed #b98868; color:var(--accent); box-shadow:none; }
.photos img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; border-radius:inherit; }
.photos button:hover { filter:brightness(.95); }
.swatches { gap:14px; margin-left:-4px; }
.swatches button { width:44px; height:44px; border-radius:50%; }
.swatches span {
  display:grid; place-items:center; width:34px; height:34px; border-radius:50%; box-shadow:inset 0 0 0 1px #3a190d26;
}
.photos [aria-pressed=true], .swatches [aria-pressed=true] span { outline:2px solid var(--accent); outline-offset:3px; }
@media (max-width: 680px) {
  .cover-dialog { width:100%; height:100dvh; max-height:100dvh; border-radius:0; }
  header { padding:calc(9px + env(safe-area-inset-top)) 16px 9px; gap:4px; }
  header h2 { font-size:18px; gap:7px; }
  header button { padding-inline:10px; }
  .workspace { display:block; }
  .stage { padding:22px 0 32px; }
  .stage-book { width:min(50vw, 26dvh, 210px); }
  .stage button { position:absolute; bottom:5px; right:5px; gap:3px; padding:0 8px; font-size:13px; }
  .stage button svg { width:16px; }
  .enlarged .stage { min-height:calc(100dvh - 62px - env(safe-area-inset-top)); }
  .enlarged .stage-book { width:min(82vw, 57dvh); }
  .cropping .stage { padding:15px 0 22px; }
  .cropping .stage-book { width:min(43vw, 21dvh); }
  fieldset { width:min(100%, 460px); margin:auto; gap:16px; padding:0 20px calc(22px + env(safe-area-inset-bottom)); }
  .cropping fieldset { padding-top:18px; }
  .tabs { display:flex; border-bottom:1px solid var(--rule); }
  .tabs button { flex:1; min-height:48px; border-radius:0; color:var(--prototype-muted); }
  .tabs [aria-pressed=true] { box-shadow:inset 0 -2px var(--accent); color:var(--accent); font-weight:600; }
  .fields:not(.current), .block:not(.current) { display:none; }
  .fields { gap:10px; }
  label { gap:4px; }
  .swatches { justify-content:space-between; margin:6px 0; gap:0; }
  .photos { margin-top:6px; gap:8px; }
  .photos:has(> :nth-child(6)) { grid-auto-flow:row; grid-template-columns:repeat(3,1fr); gap:12px; }
  .photos:has(> :nth-child(6)) button { aspect-ratio:1.65; }
}
@media (max-width: 365px) {
  header { padding-inline:12px; }
  header svg { display:none; }
  fieldset { padding-inline:14px; }
}
</style>

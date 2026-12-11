<script setup>
import { computed, nextTick, ref } from 'vue';
import ProfileIcon from './ProfileIcon.vue';
import { genders, occupations } from '../lib/basic-info.js';
import { getBirthDecades, updateBasicInfo } from '../lib/workflow-api.js';
import { loginUrl } from '../lib/workflow-navigation.js';

const props = defineProps({ profile: { type: Object, required: true } });
const emit = defineEmits(['saved']);
const rows = computed(() => [
  { key: 'real_name', label: '姓名', value: props.profile.real_name },
  { key: 'birth_decade', label: '出生年代', value: `${props.profile.birth_decade} 后` },
  { key: 'gender', label: '性别', value: genders.find(item => item.value === props.profile.gender)?.label },
  { key: 'occupation', label: '主要职业', value: props.profile.occupation },
]);
const dialog = ref(null), draft = ref(null);
const saving = ref(false), error = ref(null), saved = ref(false);
const birthDecades = ref([]), loadingDecades = ref(false), decadeError = ref(false);
const changes = computed(() => {
  if (!draft.value) return {};
  const values = { ...draft.value, real_name: draft.value.real_name.trim() || null };
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== (props.profile[key] ?? null)));
});
const canSave = computed(() => draft.value?.birth_decade && draft.value.gender && draft.value.occupation
  && draft.value.occupation.length <= 50 && Object.keys(changes.value).length > 0 && !saving.value);

async function loadBirthDecades() {
  if (loadingDecades.value || birthDecades.value.length) return;
  loadingDecades.value = true;
  decadeError.value = false;
  try {
    birthDecades.value = await getBirthDecades();
  } catch {
    decadeError.value = true;
  } finally {
    loadingDecades.value = false;
  }
}
async function edit(key) {
  const { real_name, birth_decade, gender, occupation } = props.profile;
  draft.value = { real_name: real_name || '', birth_decade, gender: gender || '', occupation: occupation || '' };
  error.value = null;
  saved.value = false;
  void loadBirthDecades();
  await nextTick();
  const field = dialog.value.querySelector(`[name="${key}"]`);
  field.autofocus = true;
  dialog.value.showModal();
  field.focus();
}
function cancel() {
  if (saving.value) return;
  dialog.value.close();
  draft.value = null;
}
async function save() {
  if (!canSave.value) return;
  saving.value = true;
  error.value = null;
  try {
    const profile = await updateBasicInfo(changes.value);
    emit('saved', profile);
    saved.value = true;
    dialog.value?.close();
    draft.value = null;
  } catch (cause) {
    error.value = cause;
    await nextTick();
    dialog.value?.querySelector('[role="alert"]')?.scrollIntoView?.({ block: 'nearest' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="connected-profile-facts profile-edit-list">
    <button v-for="row in rows" :key="row.key" type="button" :data-testid="`edit-${row.key}`"
      aria-haspopup="dialog" @click="edit(row.key)">
      <span>{{ row.label }}</span>
      <span :class="{ 'is-empty': !row.value }">{{ row.value || '未填写' }}</span>
      <ProfileIcon name="next" />
    </button>
  </div>
  <p v-if="saved" role="status" class="profile-saved"><ProfileIcon name="check" />个人信息已保存</p>
  <p v-else-if="!profile.gender || !profile.occupation" class="connected-profile-caption">请补齐性别和主要职业后保存。</p>
  <p v-else class="connected-profile-caption">点击上方任意一项即可修改。</p>

  <dialog v-if="draft" ref="dialog" class="connected-profile-dialog profile-editor" aria-labelledby="edit-profile-title"
    @cancel.prevent="cancel">
    <h2 id="edit-profile-title">编辑主人公资料</h2>
    <form @submit.prevent="save" @input="error = null">
      <div class="profile-edit-fields">
        <label>姓名（选填）
          <input v-model="draft.real_name" name="real_name" maxlength="50" placeholder="请输入姓名" :disabled="saving" />
        </label>
        <label>出生年代
          <select v-model="draft.birth_decade" name="birth_decade" required :disabled="saving">
            <option v-if="!birthDecades.includes(profile.birth_decade)" :value="profile.birth_decade">{{ profile.birth_decade }} 后</option>
            <option v-for="decade in birthDecades" :key="decade" :value="decade">{{ decade }} 后</option>
          </select>
        </label>
        <p v-if="loadingDecades" role="status" class="connected-profile-caption">正在读取出生年代…</p>
        <p v-else-if="decadeError" role="alert" class="connected-error">暂时无法读取出生年代。
          <button type="button" class="connected-retry" @click="loadBirthDecades">重试</button>
        </p>
        <label>性别
          <select v-model="draft.gender" name="gender" required :disabled="saving">
            <option disabled value="">请选择性别</option>
            <option v-for="item in genders" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
        </label>
        <label>主要职业
          <select v-model="draft.occupation" name="occupation" required :disabled="saving">
            <option disabled value="">请选择主要职业</option>
            <option v-if="profile.occupation && !occupations.includes(profile.occupation)" :value="profile.occupation">{{ profile.occupation }}</option>
            <option v-for="job in occupations" :key="job" :value="job">{{ job }}</option>
          </select>
        </label>
        <p v-if="error" class="connected-error" role="alert">{{ error.message || '未能保存资料，请重试。' }}
          <a v-if="error.status === 401" :href="loginUrl()">重新登录</a>
        </p>
        <p v-else-if="!draft.gender || !draft.occupation" class="connected-profile-caption">请补齐性别和主要职业后保存。</p>
        <p v-else-if="draft.occupation.length > 50" role="alert" class="connected-error">请重新选择主要职业。</p>
        <p v-else class="connected-profile-caption">原有目录和故事保持不变。</p>
      </div>
      <div class="profile-edit-actions">
        <button class="connected-profile-outline" type="button" :disabled="saving" @click="cancel">取消</button>
        <button class="connected-profile-primary" type="submit" :disabled="!canSave">{{ saving ? '保存中…' : '保存' }}</button>
      </div>
    </form>
  </dialog>
</template>

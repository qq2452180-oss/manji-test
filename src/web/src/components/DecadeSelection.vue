<script setup>
import { computed, ref } from 'vue';
import { genders, occupations } from '../lib/basic-info.js';

defineProps({ birthDecades: { type: Array, required: true }, busy: Boolean, error: String });
const emit = defineEmits(['confirm']);
const draft = ref(null), gender = ref(null), occupation = ref('');
const ready = computed(() => Boolean(draft.value && gender.value && occupation.value));
</script>

<template>
  <form class="decade-form" @submit.prevent="ready && !busy && emit('confirm', { birthDecade: draft, gender, occupation })">
    <fieldset :disabled="busy">
      <legend>出生年代</legend>
      <div class="decade-options">
        <label v-for="decade in birthDecades" :key="decade" class="decade-option" :class="{ chosen: draft === decade }">
          <input v-model="draft" type="radio" name="birth-decade" :value="decade" required />
          <span class="decade-option-copy"><strong>{{ decade }} 后</strong><span>{{ 1900 + decade }}—{{ 1909 + decade }}</span></span>
        </label>
      </div>
      <fieldset class="gender-field">
        <legend>性别</legend>
        <div class="gender-options">
          <label v-for="item in genders" :key="item.value" class="gender-option" :class="{ chosen: gender === item.value }">
            <input v-model="gender" type="radio" name="gender" :value="item.value" required />
            <span>{{ item.label }}</span>
          </label>
        </div>
      </fieldset>
      <div class="occupation-field">
        <label for="occupation">主要职业</label>
        <div class="occupation-select">
          <select id="occupation" v-model="occupation" name="occupation" required>
            <option value="" disabled>请选择主要职业</option>
            <option v-for="item in occupations" :key="item" :value="item">{{ item }}</option>
          </select>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>
        </div>
      </div>
    </fieldset>
    <p v-if="error" role="alert" class="connected-error">{{ error }}</p>
    <div class="decade-actions">
      <button class="decade-confirm" type="submit" :disabled="!ready || busy">{{ busy ? '正在保存…' : '确认并进入访谈' }}</button>
    </div>
  </form>
</template>

<script setup>
defineProps({ as: { type: String, default: 'a' } });
</script>

<template>
  <component :is="as" class="page-back">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 4-8 8 8 8"/></svg>
    <span><slot /></span>
  </component>
</template>

<style scoped>
.page-back {
  display:inline-flex;
  align-items:center;
  gap:4px;
  min-height:48px;
  max-width:100%;
  padding:4px 4px 4px 0;
  border:0;
  background:transparent;
  color:var(--prototype-ink, #62564b);
  font-family:inherit;
  font-size:calc(20px * var(--manji-text-scale, 1));
  font-weight:500;
  line-height:1.4;
  text-align:start;
  text-decoration:none;
}
.page-back svg { flex:none; width:1.2em; height:1.2em; }
</style>

<script setup>
defineProps({ mode: String, hint: String });
</script>

<template>
  <button type="button" class="interview-choice">
    <svg :class="mode" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <template v-if="mode === 'voice'">
        <rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4"/>
      </template>
      <path v-else-if="mode === 'text'" d="m15 5 4 4M4 16 17 3a2.83 2.83 0 0 1 4 4L8 20l-5 1ZM13 21h8"/>
      <template v-else>
        <path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8M16 5h6m-3-3v6M5 21l9-9a2 2 0 0 1 3 0l4 4"/>
        <circle cx="8.5" cy="8.5" r="1.5"/>
      </template>
    </svg>
    <span><slot /><small v-if="hint">{{ hint }}</small></span>
  </button>
</template>

<style scoped>
.interview-choice {
  display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:15px;
  width:100%; padding:17px 19px; position:relative; border:0; background:none; color:var(--prototype-ink);
  font-size:calc(20px * var(--manji-text-scale,1)); font-weight:600; line-height:1.4; text-align:left;
}
.interview-choice + .interview-choice::before { content:''; position:absolute; top:0; left:86px; right:18px; height:1px; background:#e8dfd3; }
.interview-choice::after { content:''; width:8px; height:8px; border:solid #938571; border-width:2px 2px 0 0; transform:rotate(45deg); }
.interview-choice svg { width:52px; height:52px; padding:12px; border-radius:17px; background:#eae1d3; }
.interview-choice .voice { background:#fae7d6; color:#b84007; }
.interview-choice .photo { background:#f8ebd1; color:#9c641e; }
.interview-choice small { display:block; margin-top:4px; color:#756858; font-size:calc(16px * var(--manji-text-scale,1)); font-weight:400; text-wrap:balance; }
.interview-choice:disabled { opacity:.5; }
.interview-choice:focus-visible { outline-offset:-3px; }
.interview-choice:hover:enabled { background:#f6eee2; }
@media (max-width:380px) {
  .interview-choice { gap:10px; padding:15px 13px; }
  .interview-choice svg { width:45px; height:45px; padding:10px; border-radius:14px; }
  .interview-choice + .interview-choice::before { left:68px; }
}

.is-button-stack .interview-choice {
  display:flex; justify-content:center; gap:11px; min-height:62px; padding:12px 10px;
  border:1.7px solid #b84007; border-radius:34px; background:#fffdf8; color:#b84007;
  box-shadow:0 3px 0 #85411d1a; font-size:calc(19px * var(--manji-text-scale,1));
  line-height:1.35; letter-spacing:.035em; text-align:center; outline-offset:3px;
  transition:transform .12s,background-color .15s,box-shadow .15s;
}
.is-button-stack .interview-choice::before,
.is-button-stack .interview-choice::after { content:none; }
.is-button-stack .interview-choice svg {
  flex:none; width:1.3em; height:1.3em; padding:0; border-radius:0; background:none; color:inherit;
}
.is-button-stack .interview-choice:has(> .voice) {
  background:#c74708; color:#fffdf8; border-color:transparent;
  box-shadow:0 3px 0 #c1764f,0 7px 14px #85411d1a;
}
@media (hover:hover) {
  .is-button-stack .interview-choice:hover:enabled { transform:translateY(-1px); background:#f3e7d8; }
  .is-button-stack .interview-choice:has(> .voice):hover:enabled { background:#b84007; }
}
.is-button-stack .interview-choice:active:enabled {
  transform:translateY(2px) scale(.985); background:#f3e7d8; box-shadow:none;
}
.is-button-stack .interview-choice:has(> .voice):active:enabled { background:#a73806; }
</style>

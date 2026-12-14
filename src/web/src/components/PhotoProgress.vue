<template>
  <div class="photo-progress" role="status" aria-atomic="true">
    <span class="year-ring" aria-hidden="true"></span>
    <slot />
  </div>
</template>

<style scoped>
.photo-progress {
  display:flex; align-items:center; justify-content:center; gap:14px;
  padding:16px 0; color:var(--prototype-ink); text-align:center; text-wrap:balance;
  font-size:calc(17px * var(--manji-text-scale,1)); line-height:1.6;
}
.year-ring {
  position:relative; flex:none; width:9px; height:9px; border-radius:50%;
  background:#b88b45; box-shadow:0 0 0 4px #f2e5ce;
}
.year-ring::before, .year-ring::after {
  content:''; position:absolute; inset:-5px; border-radius:50%; border:1px solid #c49a59;
}
.year-ring::after { inset:-9px; opacity:.45; }
.photo-start .photo-progress {
  flex-direction:column; gap:46px; padding:60px 0 32px;
  font-size:calc(18px * var(--manji-text-scale,1)); letter-spacing:.04em;
}
.photo-start .year-ring {
  width:18px; height:18px; background:#c18b40;
  box-shadow:0 0 0 10px #f3e6d1,0 0 0 11px #dcbf90;
}
.photo-start .year-ring::before { inset:-20px; opacity:.62; }
.photo-start .year-ring::after { inset:-29px; }
@media (prefers-reduced-motion:no-preference) {
  .year-ring::after { animation:share-breathe 2.6s ease-in-out infinite; }
  .year-ring::before { animation:share-breathe 2.6s ease-in-out -.4s infinite; }
}
@keyframes share-breathe {
  0%,100% { transform:scale(.93); opacity:.28; }
  50% { transform:scale(1.09); opacity:.72; }
}
</style>

<script>
export const coverColors = {
  pine: { name: '松石青', cloth: '#264e48', foil: '#f4d798' },
  sand: { name: '亚麻米', cloth: '#dfcbaa', foil: '#543821' },
  wine: { name: '枣红', cloth: '#813f3c', foil: '#f8dba4' },
  blue: { name: '藏蓝', cloth: '#32455d', foil: '#f1d7a7' },
  clay: { name: '栗棕', cloth: '#895a3f', foil: '#ffdfae' },
};
</script>

<script setup>
import { computed } from 'vue';

const props = defineProps({ cover: Object, photoUrl: String, photoStyle: Object });
const palette = computed(() => coverColors[props.cover.color]);

// 用书宽作单位，长书名和副标题各留两行。
function typeSize(text, max, width) {
  const length = Array.from(text.trim()).length;
  const columns = length > 7 ? Math.ceil(length / 2) : length;
  return Math.min(length > 7 ? max * .7 : max, width / columns) + 'cqw';
}
</script>

<template>
  <span class="volume" :style="{ '--cloth': palette.cloth, '--foil': palette.foil }">
    <span class="pages"></span>
    <span class="front">
      <span class="imprint">慢记 · 个人传记</span>
      <strong :class="{ centered: !cover.subtitle }" :style="{ fontSize: typeSize(cover.title, 14, 75) }">{{ cover.title }}</strong>
      <span v-if="cover.subtitle" class="subtitle">{{ cover.subtitle }}</span>
      <span v-if="photoUrl" class="print">
        <img :src="photoUrl" alt="封面照片" draggable="false" :style="photoStyle">
      </span>
      <span v-else class="rings" aria-hidden="true"></span>
      <span v-if="cover.author_name" class="byline" :style="{ fontSize: Math.min(5.5, 51 / (cover.author_name.length + 1.5)) + 'cqw' }">
        {{ cover.author_name }} 著
      </span>
    </span>
  </span>
</template>

<style scoped>
.volume {
  display:block; position:relative; width:100%; aspect-ratio:11/15; container-type:inline-size;
  border-radius:4px 9px 9px 4px; text-align:center; isolation:isolate;
  font-family:"Songti SC","Noto Serif SC","STSong","SimSun",serif; color:var(--foil);
  box-shadow:1px 3px 1px #432c1e70, 3px 8px 9px #44260639, 8px 20px 22px #4b2e133d, 17px 29px 42px #57371324;
}
.pages {
  position:absolute; inset:2% 0 -1.6% 1%; border-radius:2% 3% 3% 2%;
  background:repeating-linear-gradient(0deg,#b69e7b 0,#eee5cc 1px,#f8f0d9 2px);
  border-bottom:3px solid var(--cloth); box-shadow:inset 8px 0 5px #3a210e5c, inset -2px 0 2px #83572940;
}
.front {
  position:absolute; inset:0; overflow:hidden; border-radius:1.8% 3% 3% 1.8%;
  background:linear-gradient(114deg,#ffffff0d,transparent 45%,#00000013),var(--cloth);
  box-shadow:inset 0 1px 1px #ffffff90,inset -1px -1px 2px #120d0a65,0 2px 2px #2417055c;
  text-shadow:0 1px 1px #1c130d35;
}
.front::before {
  content:""; position:absolute; inset:0; mix-blend-mode:overlay; opacity:.4;
  background:repeating-linear-gradient(0deg,#ffffff20 0,transparent 1px,#0e0c0930 1.5px,transparent 2.4px),
    repeating-linear-gradient(90deg,#0e0c0928 0,transparent 1px,#ffffff20 1.5px,transparent 2.4px);
}
.front::after {
  content:""; position:absolute; inset:0;
  background:linear-gradient(90deg,#0c090645,#fff2d62e 1.5%,#fff2d608 3.6%,#08070530 5.1%,#08070550 5.8%,#fff7db32 6.6%,transparent 8.1%,transparent 98%,#ffffff17 99.4%,#0c09063a);
}
.imprint, strong, .subtitle, .byline {
  position:absolute; display:flex; align-items:center; justify-content:center; left:10%; width:84%;
  line-height:1.3; overflow-wrap:anywhere; text-wrap:balance;
}
.imprint { top:7.5%; height:5%; font-size:4cqw; letter-spacing:.23em; opacity:.87; }
strong { top:14.3%; height:19.7%; letter-spacing:.095em; font-weight:600; padding-left:.095em; }
strong.centered { top:19%; }
.subtitle { top:34%; height:10%; font-size:5cqw; letter-spacing:.1em; }
.byline { top:83.2%; height:10%; gap:4.4cqw; letter-spacing:.13em; }
.byline::before, .byline::after { content:""; flex:0 0 8cqw; height:1px; background:currentColor; opacity:.56; }
.print {
  overflow:hidden; position:absolute; top:47.5%; left:13%; width:78%; aspect-ratio:1.755;
  box-shadow:0 0 0 2px var(--cloth),0 0 0 3px color-mix(in srgb,var(--foil) 68%,transparent),0 2px 5px #27180d44;
}
.print img { position:absolute; left:0; top:0; width:100%; height:100%; max-width:none; object-fit:cover; }
.print::after { content:""; position:absolute; inset:0; box-shadow:inset 0 0 4px #1c140d73; }
.rings, .rings::before, .rings::after { border-radius:50%; border:1px solid currentColor; position:absolute; }
.rings { top:51%; left:35%; width:34%; aspect-ratio:1; opacity:.62; }
.rings::before, .rings::after { content:""; inset:15%; }
.rings::after { inset:31%; }
</style>

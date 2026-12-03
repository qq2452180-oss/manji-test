<script setup>
import { nextTick, ref } from 'vue';

const props = defineProps({ chapters: { type: Array, required: true } });
const emit = defineEmits(['jump']);
const dialog = ref(null);
const currentId = ref('');
const expandedId = ref('');

function chapterIsCurrent(chapter) {
  return chapter.id === currentId.value || (
    expandedId.value !== chapter.id && chapter.sections.some(section => section.id === currentId.value)
  );
}

async function openContents() {
  // The current location is only displayed in the sheet, so measure it on open.
  const headings = props.chapters.flatMap(chapter => [chapter, ...chapter.sections]);
  if (!headings.length) return;
  const firstHeading = document.getElementById(headings[0].id);
  if (!firstHeading) {
    currentId.value = headings[0].id;
    dialog.value.showModal();
    return;
  }
  const readingLine = parseFloat(getComputedStyle(firstHeading).scrollMarginTop) + 1;
  const current = headings.findLast(heading => document.getElementById(heading.id).getBoundingClientRect().top <= readingLine);
  currentId.value = (current || headings[0]).id;
  expandedId.value = '';
  dialog.value.showModal();
  await nextTick();
  dialog.value?.querySelector('[aria-current="location"]')?.scrollIntoView({ block: 'nearest' });
}

function jumpTo(id) {
  dialog.value.close();
  emit('jump', id);
}
</script>

<template>
  <button type="button" class="biography-contents-trigger" aria-haspopup="dialog" aria-controls="biography-contents" @click="openContents">
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
      <path d="M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1" />
    </svg>目录
  </button>
  <dialog id="biography-contents" ref="dialog" class="biography-contents-dialog" aria-labelledby="biography-contents-title" @click.self="dialog.close()">
    <div class="biography-contents-panel">
      <header class="biography-contents-header">
        <h2 id="biography-contents-title">本书目录</h2>
        <button type="button" class="biography-contents-close" aria-label="关闭目录" autofocus @click="dialog.close()">关闭</button>
      </header>
      <nav class="biography-contents-list" aria-label="传记章节">
        <div v-for="chapter in chapters" :key="chapter.id" class="biography-contents-group">
          <div class="biography-contents-row">
            <button type="button" class="biography-contents-link" :aria-current="chapterIsCurrent(chapter) ? 'location' : undefined" @click="jumpTo(chapter.id)">
              <span class="biography-contents-label">{{ chapter.text }}</span>
              <span v-if="chapterIsCurrent(chapter)" class="biography-contents-mark">正在读</span>
            </button>
            <button v-if="chapter.sections.length" type="button" class="biography-contents-expand"
              :aria-expanded="expandedId === chapter.id" :aria-controls="`toc-${chapter.id}`"
              :aria-label="`${expandedId === chapter.id ? '收起' : '展开'}${chapter.text}的小节`"
              @click="expandedId = expandedId === chapter.id ? '' : chapter.id">
              <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5">
                <path :d="expandedId === chapter.id ? 'm5 12.5 5-5 5 5' : 'm5 7.5 5 5 5-5'" />
              </svg>
            </button>
          </div>
          <div v-if="chapter.sections.length" v-show="expandedId === chapter.id" :id="`toc-${chapter.id}`" class="biography-contents-sections">
            <button v-for="section in chapter.sections" :key="section.id" type="button" class="biography-contents-link"
              :aria-current="expandedId === chapter.id && currentId === section.id ? 'location' : undefined" @click="jumpTo(section.id)">
              <span class="biography-contents-label">{{ section.text }}</span>
              <span v-if="currentId === section.id" class="biography-contents-mark">正在读</span>
            </button>
          </div>
        </div>
      </nav>
    </div>
  </dialog>
</template>

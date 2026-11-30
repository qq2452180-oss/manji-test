<script setup>
import { computed, ref, useId, watch } from 'vue';
import '../styles/chapter-topics.css';

const props = defineProps({
  chapters: { type: Array, required: true },
  initialChapterId: { type: String, default: '' },
  toldTopics: { type: Array, default: () => [] },
  toldLabel: { type: String, default: '讲过' },
  topicsDisabled: { type: Boolean, default: false },
});
const emit = defineEmits(['select', 'chapter-change']);
const instanceId = useId();
const firstSelection = value => props.chapters.find(chapter => chapter.id === value)?.id || props.chapters[0]?.id || '';
const selectedId = ref(firstSelection(props.initialChapterId));
const selectedChapter = computed(() => props.chapters.find(chapter => chapter.id === selectedId.value));
const sections = computed(() => {
  const groups = new Map();
  for (const content of selectedChapter.value?.core_contents || []) {
    const title = content.section_title || '';
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push(content);
  }
  return Array.from(groups, ([title, contents]) => ({ title, contents }));
});
const panelId = chapterId => `chapter-topics-panel-${instanceId}-${chapterId}`;
const tabId = chapterId => `chapter-topics-tab-${instanceId}-${chapterId}`;
const number = value => String(value + 1).padStart(2, '0');
const hasStory = (chapterId, contentId) => props.toldTopics.some(topic => topic.chapterId === chapterId && topic.contentId === contentId);

function selectChapter(chapterId) {
  selectedId.value = chapterId;
  emit('chapter-change', chapterId);
}
function onTabKeydown(event, index) {
  let nextIndex;
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % props.chapters.length;
  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + props.chapters.length) % props.chapters.length;
  else if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = props.chapters.length - 1;
  else return;
  event.preventDefault();
  const id = props.chapters[nextIndex].id;
  selectChapter(id);
  document.getElementById(tabId(id))?.focus();
}

watch(() => props.initialChapterId, value => { selectedId.value = firstSelection(value); });
watch(() => props.chapters, chapters => {
  if (!chapters.some(chapter => chapter.id === selectedId.value)) selectedId.value = firstSelection(props.initialChapterId);
});

function chooseTopic(chapterId, contentId) {
  if (props.topicsDisabled) return;
  const chapter = props.chapters.find(item => item.id === chapterId);
  if (!chapter?.core_contents?.some(content => content.id === contentId)) return;
  emit('select', { chapterId, contentId });
}
</script>

<template>
  <section class="chapter-topics" aria-label="人生章节">
    <template v-if="chapters.length">
      <div class="chapter-stage-heading">
        <h2 :id="`chapter-choice-${instanceId}`">想从哪里聊起？</h2>
      </div>
      <div class="chapter-stage-grid" role="tablist" :aria-labelledby="`chapter-choice-${instanceId}`">
        <button
          v-for="(chapter, index) in chapters"
          :id="tabId(chapter.id)"
          :key="chapter.id"
          class="chapter-topic-choice"
          type="button"
          role="tab"
          :aria-selected="selectedId === chapter.id"
          :aria-controls="panelId(chapter.id)"
          :tabindex="selectedId === chapter.id ? 0 : -1"
          :data-testid="`chapter-${chapter.id}`"
          @click="selectChapter(chapter.id)"
          @keydown="onTabKeydown($event, index)"
        >
          <span class="chapter-topic-name">{{ chapter.title }}</span>
          <span v-if="chapter.decade_title && chapter.decade_title !== chapter.title" class="chapter-topic-decade">{{ chapter.decade_title }}</span>
        </button>
      </div>
      <section
        v-for="chapter in chapters"
        :id="panelId(chapter.id)"
        :key="chapter.id"
        class="chapter-topic-panel"
        :hidden="selectedId !== chapter.id"
        role="tabpanel"
        :aria-labelledby="tabId(chapter.id)"
        :tabindex="selectedId === chapter.id ? 0 : -1"
      >
        <template v-if="selectedId === chapter.id">
          <header class="chapter-topic-panel-heading">
            <h2>{{ chapter.title }}的话题</h2>
          </header>
          <component :is="section.title ? 'details' : 'div'" v-for="(section, sectionIndex) in sections"
            :key="section.title" :class="{ 'chapter-section': section.title }" :open="section.title && sectionIndex === 0">
            <summary v-if="section.title">{{ section.title }}</summary>
            <div class="chapter-topic-list">
              <article
                v-for="(content, contentIndex) in section.contents"
                :key="content.id"
                class="chapter-topic-card"
              >
                <button
                  class="chapter-topic-row"
                  type="button"
                  :data-testid="`topic-${content.id}`"
                  :disabled="topicsDisabled"
                  @click="chooseTopic(chapter.id, content.id)"
                >
                  <span class="chapter-topic-row-number" aria-hidden="true">{{ number(contentIndex) }}</span>
                  <span class="chapter-topic-row-copy">
                    <span class="chapter-topic-row-title">{{ content.title }}</span>
                    <span v-if="content.description || content.prompt" class="chapter-topic-prompt">{{ content.description || content.prompt }}</span>
                  </span>
                  <span v-if="hasStory(chapter.id, content.id)" class="chapter-topic-status">{{ toldLabel }}</span>
                  <svg class="chapter-topic-row-arrow" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5" /></svg>
                </button>
              </article>
            </div>
          </component>
        </template>
      </section>
    </template>
    <p v-else class="chapter-topic-footnote" role="status">章节正在准备中。</p>
  </section>
</template>

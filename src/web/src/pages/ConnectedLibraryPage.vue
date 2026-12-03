<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import BiographyContents from '../components/BiographyContents.vue';
import PageBack from '../components/PageBack.vue';
import WorkflowNav from '../components/WorkflowNav.vue';
import { applyBiographyChapterDraft, getBiographyChapterDraft, parseBiography } from '../lib/biography-outline.js';
import { getBiography, getChapter, normalizeId, saveBiography } from '../lib/workflow-api.js';
import { biographyUrl, homeUrl, loginUrl, storyUrl } from '../lib/workflow-navigation.js';
import { useWorkflowRead } from '../composables/workflow-read.js';
import '../styles/prototype-library.css';
import '../styles/biography-contents.css';
import '../styles/biography-book.css';

const params = new URLSearchParams(location.search);
const chapterPage = location.pathname.endsWith('/chapter.html');
let chapterId = null, linkError = '';
if (chapterPage) {
  try {
    if (params.getAll('chapter_id').length !== 1) throw new Error();
    chapterId = normalizeId(params.get('chapter_id'));
  } catch (_) { linkError = '章节链接无效，请重新选择。'; }
}
const { data: library, loading, error, anonymous, authRequired, refresh } = useWorkflowRead(async () => {
  if (linkError) throw new Error(linkError);
  if (chapterPage) {
    return { chapters: [await getChapter(chapterId)], body: null };
  }
  const { body, updated_time } = await getBiography();
  return { chapters: [], body: typeof body === 'string' ? body : null, updated_time };
}, () => ({ chapters: [], body: null }));
const chapters = computed(() => library.value.chapters);
const biographyBody = computed(() => library.value.body);
const outline = computed(() => parseBiography(biographyBody.value));
const hasContents = computed(() => outline.value.chapters.length > 0);
const sectionCount = computed(() => outline.value.chapters.reduce((count, chapter) => count + chapter.sections.length, 0));
const readingKey = computed(() => `manji.biography.reading.${library.value.updated_time || 'draft'}`);
const progress = ref(0);
const resumeId = ref('');
const reading = ref(false);
const readingBarHidden = ref(false);
const currentChapterId = ref('');
const pageTurning = ref(false);
const chapterPrefix = /^([一二三四五六七八九十百千万零〇]+)、\s*/;
const chapterTitle = text => String(text || '').replace(chapterPrefix, '');
const chapterNumber = text => String(text || '').match(chapterPrefix)?.[1] || '';
const currentChapter = computed(() => outline.value.chapters.find(chapter => chapter.id === currentChapterId.value));
const currentChapterLabel = computed(() => currentChapter.value
  ? `第${chapterNumber(currentChapter.value.text)}章 · ${chapterTitle(currentChapter.value.text)}` : '');
const paragraphs = body => String(body || '').split(/\n\s*\n/).filter(part => part.trim());
const editor = ref(null), savedKey = ref('');
const visiblePassages = computed(() => editor.value
  ? outline.value.passages.filter(passage => !editor.value.sections.has(passage.heading?.id))
  : outline.value.passages);
const dirty = computed(() => editor.value && (
  editor.value.title !== editor.value.original.title || editor.value.body !== editor.value.original.body
));
const canSave = computed(() => {
  const draft = editor.value;
  return dirty.value && !draft.saving && !draft.conflict
    && (!draft.original.prefix || draft.title.trim()) && (!draft.original.body || draft.body.trim());
});
watch(library, () => { editor.value = null; savedKey.value = ''; syncResume(); }, { flush: 'sync' });
watch(dirty, (changed, _, onCleanup) => {
  if (!changed) return;
  const warn = event => { event.preventDefault(); event.returnValue = ''; };
  window.addEventListener('beforeunload', warn);
  onCleanup(() => window.removeEventListener('beforeunload', warn));
});

function startEdit(id) {
  const original = getBiographyChapterDraft(biographyBody.value, id);
  const chapter = outline.value.chapters.find(item => item.id === id);
  editor.value = { key: id || 'intro', original, title: original.title, body: original.body,
    sections: new Set(chapter?.sections.map(section => section.id)), saving: false, error: '', conflict: false };
  savedKey.value = '';
  nextTick(() => document.getElementById('biography-edit-body')?.focus({ preventScroll: true }));
}

function finishEdit(key) {
  editor.value = null;
  nextTick(() => document.getElementById(`edit-${key}`)?.focus());
}

function cancelEdit() {
  if (dirty.value && !window.confirm('放弃这次修改吗？')) return;
  const { key, conflict } = editor.value;
  finishEdit(key);
  if (conflict) void refresh();
}

async function submitEdit() {
  const draft = editor.value;
  if (!canSave.value) return;
  draft.saving = true;
  draft.error = '';
  try {
    const body = applyBiographyChapterDraft(biographyBody.value, draft.original, draft);
    const saved = await saveBiography(body, library.value.updated_time);
    if (editor.value !== draft) return;
    library.value = { ...library.value, ...saved };
    savedKey.value = draft.key;
    finishEdit(draft.key);
  } catch (cause) {
    draft.conflict = cause.status === 409;
    draft.error = draft.conflict ? '传记已有更新。请复制想保留的文字，点「取消」后可读取最新稿。' : cause.message;
  } finally {
    draft.saving = false;
  }
}

let scrollFrame = 0, pageTurnTimer = 0, barHoldUntil = 0, lastScrollY = 0;

function storedReading() {
  try { return JSON.parse(localStorage.getItem(readingKey.value) || 'null'); } catch (_) { return null; }
}

function syncResume() {
  resumeId.value = storedReading()?.id || '';
}

function focusChapter(id) {
  const target = id && document.getElementById(id);
  target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
}

function turnPage() {
  pageTurning.value = true;
  clearTimeout(pageTurnTimer);
  pageTurnTimer = setTimeout(() => { pageTurning.value = false; }, 380);
}

function openReading(id) {
  const ids = outline.value.chapters.map(chapter => chapter.id);
  const targetId = [id, storedReading()?.id, ids[0]].find(item => item && ids.includes(item));
  if (!targetId) return;
  reading.value = true;
  currentChapterId.value = targetId;
  readingBarHidden.value = false;
  progress.value = 0;
  barHoldUntil = Date.now() + 900;
  lastScrollY = 0;
  nextTick(() => {
    focusChapter(targetId);
    turnPage();
  });
}

function continueReading() {
  openReading(storedReading()?.id || outline.value.chapters[0]?.id);
}

function jumpToChapter(id) {
  if (!reading.value) { openReading(id); return; }
  if (!id) return;
  currentChapterId.value = id;
  readingBarHidden.value = false;
  barHoldUntil = Date.now() + 700;
  nextTick(() => {
    focusChapter(id);
    turnPage();
  });
}

function backToCover() {
  if (editor.value && dirty.value && !window.confirm('放弃这次修改吗？')) return;
  editor.value = null;
  reading.value = false;
  readingBarHidden.value = false;
  currentChapterId.value = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
  syncResume();
}

function onBookScroll() {
  if (chapterPage || !reading.value) return;
  const y = window.scrollY;
  if (y > 140 && y > lastScrollY + 6 && Date.now() > barHoldUntil) readingBarHidden.value = true;
  else if (y < lastScrollY - 6 || y <= 80) readingBarHidden.value = false;
  lastScrollY = y;
  const max = document.documentElement.scrollHeight - window.innerHeight;
  progress.value = max > 0 ? Math.max(0, Math.min(100, Math.round(y / max * 100))) : 100;
  if (scrollFrame) return;
  const schedule = window.requestAnimationFrame || (callback => setTimeout(callback, 80));
  scrollFrame = schedule(() => {
    scrollFrame = 0;
    const chapters = outline.value.chapters;
    if (!chapters.length) return;
    const line = y + 120;
    const current = chapters.reduce((found, chapter) => {
      const el = document.getElementById(chapter.id);
      return el && el.getBoundingClientRect().top + window.scrollY <= line ? chapter : found;
    }, null);
    if (!current) return;
    currentChapterId.value = current.id;
    resumeId.value = current.id;
    try { localStorage.setItem(readingKey.value, JSON.stringify({ id: current.id, at: Date.now() })); } catch (_) {}
  });
}

onMounted(() => {
  document.title = '慢记 · 我的传记';
  syncResume();
  window.addEventListener('scroll', onBookScroll, { passive: true });
});

onBeforeUnmount(() => {
  window.removeEventListener('scroll', onBookScroll);
  if (scrollFrame) (window.cancelAnimationFrame || clearTimeout)(scrollFrame);
  clearTimeout(pageTurnTimer);
});
</script>
<template>
  <main class="prototype-library prototype-biography prototype-library-with-nav" data-testid="connected-library-page">
    <div v-if="!chapterPage && hasContents && reading" class="book-progress" aria-hidden="true"><i :style="{ width: progress + '%' }"></i></div>

    <header v-if="chapterPage" class="prototype-library-back-header">
      <PageBack class="prototype-library-back" :href="biographyUrl()">返回我的传记</PageBack>
    </header>

    <header v-else-if="hasContents && !reading" class="book-cover-header">
      <div><h1>我的传记</h1></div>
    </header>

    <header v-else-if="hasContents && reading" class="book-reader-bar" :class="{ 'is-hidden': readingBarHidden }">
      <button type="button" class="book-bar-back" @click="backToCover">← 封面</button>
      <span class="book-bar-title">我的传记</span>
      <span class="book-bar-progress" aria-hidden="true"><i :style="{ width: progress + '%' }"></i></span>
      <span class="book-bar-percent">{{ progress }}%</span>
      <span class="book-bar-current">{{ currentChapterLabel }}</span>
      <span class="book-bar-spacer"></span>
      <BiographyContents v-if="!editor" :chapters="outline.chapters" @jump="jumpToChapter" />
    </header>

    <header v-else class="prototype-library-header prototype-draft-header">
      <div><h1>我的传记</h1></div>
    </header>

    <button v-if="!chapterPage && hasContents && reading && readingBarHidden" type="button"
      class="book-bar-reveal" aria-label="显示阅读工具栏" @click="readingBarHidden = false">⋯</button>

    <section v-if="!chapterPage && hasContents && !reading" class="book-cover-hero" aria-label="我的传记封面">
            <button type="button" class="book-cover-art" aria-label="打开我的传记" @click="continueReading">
        <span class="book-cover-imprint">慢记 · 个人传记</span>
        <strong>我的传记</strong>
        <span class="book-cover-rings"></span>
        <span class="book-cover-tag">慢慢讲，慢慢成书</span>
      </button>
      <div class="book-cover-copy">
        <p class="book-cover-kicker">A LIFE, IN CHAPTERS</p>
        <h2>把走过的日子，<br>读成一本书。</h2>
        <p class="book-cover-lead">讲过的故事，已经在这里排成了章节。</p>
        <div class="book-cover-actions">
          <button type="button" class="prototype-library-button" @click="continueReading">{{ resumeId ? '继续阅读' : '开始阅读' }}</button>
          <span class="book-cover-stats">{{ outline.chapters.length }} 章 · {{ sectionCount }} 节</span>
        </div>
      </div>
    </section>

    <nav v-if="!chapterPage && hasContents && !reading" class="book-cover-contents" aria-label="章节目录">
      <div class="book-cover-contents-head">
        <h2>目录</h2>
        <span>{{ outline.chapters.length }} 章 · {{ sectionCount }} 节</span>
      </div>
      <button v-for="(chapter, index) in outline.chapters" :key="chapter.id" type="button"
        class="book-toc-row" :class="{ 'is-current': resumeId === chapter.id }" @click="openReading(chapter.id)">
        <span class="book-toc-num">{{ String(index + 1).padStart(2, '0') }}</span>
        <span class="book-toc-copy">
          <span class="book-toc-title">{{ chapterTitle(chapter.text) }}</span>
          <span class="book-toc-meta">{{ chapter.sections.length }} 节</span>
        </span>
        <span class="book-toc-trail">
          <span v-if="resumeId === chapter.id" class="book-toc-mark">正在读</span>
          <span class="book-toc-arrow" aria-hidden="true">→</span>
        </span>
      </button>
    </nav>

    <p v-if="!chapterPage && !hasContents" class="prototype-draft-label">讲下的故事，会在这里慢慢成书。</p>

    <div v-if="linkError" class="connected-notice connected-error" role="alert">{{ linkError }} <a :href="homeUrl()">重新选择章节 →</a></div>
    <p v-else-if="loading" class="connected-notice" role="status">{{ chapterPage ? '正在读取故事…' : '正在读取传记…' }}</p>
    <div v-else-if="error" class="connected-notice connected-error" role="alert">
      {{ authRequired ? '登录状态已失效。' : error }}
      <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a>
      <button v-else class="connected-retry" @click="refresh">重试</button>
    </div>

    <article v-else-if="!chapterPage && outline.passages.length && (!hasContents || reading)"
      class="prototype-biography-draft book-reading-page" :class="{ 'book-turn': pageTurning }"
      aria-label="我的传记" data-testid="biography-manuscript">
      <div v-for="(passage, index) in visiblePassages" :key="passage.heading?.id || 'intro'"
        :class="{ 'biography-last-passage': hasContents && index === visiblePassages.length - 1, 'book-chapter-start': passage.heading?.type === 'chapter' }">
        <h3 v-if="passage.heading?.type === 'section'" class="biography-section-heading" :id="passage.heading.id" tabindex="-1">{{ passage.heading.text }}</h3>
        <div v-else class="biography-chapter-bar">
          <h2 v-if="passage.heading" class="biography-chapter-heading" :id="passage.heading.id" tabindex="-1">{{ passage.heading.text }}</h2>
          <button v-if="library.updated_time && !editor" :id="`edit-${passage.heading?.id || 'intro'}`"
            type="button" class="biography-edit-button" @click="startEdit(passage.heading?.id)">
            <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="m14.5 5.5 4 4M3 21l4.5-1L21 6.5 17.5 3 4 16.5z"/></svg>
            {{ passage.heading ? '修改本章' : '修改正文' }}
          </button>
        </div>
        <form v-if="editor?.key === (passage.heading?.id || 'intro')" class="biography-edit-form" @submit.prevent="submitEdit">
          <label v-if="passage.heading">章标题
            <span class="biography-edit-title"><span>{{ editor.original.prefix }}</span><input v-model="editor.title" required :disabled="editor.saving"></span>
          </label>
          <label>正文<textarea id="biography-edit-body" v-model="editor.body" rows="8" :required="Boolean(editor.original.body)" :disabled="editor.saving"></textarea></label>
          <p v-if="editor.error" class="connected-error" role="alert">{{ editor.error }}</p>
          <div class="biography-edit-actions">
            <button type="button" class="biography-edit-button" :disabled="editor.saving" @click="cancelEdit">取消</button>
            <button type="submit" class="prototype-library-button" :disabled="!canSave">{{ editor.saving ? '保存中…' : '保存修改' }}</button>
          </div>
        </form>
        <template v-else>
          <p v-if="savedKey === (passage.heading?.id || 'intro')" class="prototype-row-meta" role="status">修改已保存</p>
          <p v-for="(paragraph, n) in passage.paragraphs" :key="n" class="prototype-draft-paragraph connected-transcript" :class="{ 'book-dropcap': n === 0 }">{{ paragraph }}</p>
        </template>
      </div>
    </article>
    <article v-else-if="chapterPage && chapters.some(item => item.stories.length)" class="prototype-biography-draft" aria-label="我的故事">
      <section v-for="item in chapters" :key="item.chapter.chapter_id" class="prototype-draft-stage">
        <section v-for="story in item.stories" :key="story.story_id" class="prototype-chapter-story">
          <h3><a :href="storyUrl(story.story_id)">{{ story.title }}</a></h3>
          <p v-for="(paragraph, index) in paragraphs(story.body)" :key="index" class="prototype-draft-paragraph connected-transcript">{{ paragraph }}</p>
          <a class="prototype-library-text-link" :href="storyUrl(story.story_id)">查看故事 →</a>
        </section>
      </section>
    </article>
    <section v-else-if="chapterPage || !outline.passages.length" class="prototype-library-empty prototype-draft-empty">
      <p>{{ chapterPage ? '这里还没有故事，想到什么就聊一点。' : '那些值得记下的日子，会在这里慢慢汇成你的传记。' }}</p>
      <a v-if="chapterPage" class="prototype-library-button" :href="homeUrl(chapterId)">选一个话题</a>
      <a v-if="anonymous" class="prototype-library-text-link" :href="loginUrl()">登录查看已有记录</a>
    </section>
  </main>
  <WorkflowNav active="book" />
</template>

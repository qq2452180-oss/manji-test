<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import BiographyContents from '../components/BiographyContents.vue';
import BiographyCover from '../components/BiographyCover.vue';
import BiographyCoverEditor from '../components/BiographyCoverEditor.vue';
import BiographyIllustration from '../components/BiographyIllustration.vue';
import PageBack from '../components/PageBack.vue';
import WorkflowNav from '../components/WorkflowNav.vue';
import { applyBiographyChapterDraft, getBiographyChapterDraft, parseBiography, splitBiographyPhotos } from '../lib/biography-outline.js';
import { navigate } from '../lib/navigation.js';
import { getBiography, getBiographyCoverPhoto, getChapter, normalizeId, saveBiography } from '../lib/workflow-api.js';
import { biographyAiUrl, biographyUrl, homeUrl, loginUrl, storyUrl } from '../lib/workflow-navigation.js';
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
  const { body, updated_time, cover, photos = [] } = await getBiography();
  // 照片单独加载，网络慢时仍能直接读正文。
  const photo = cover?.photo_url ? getBiographyCoverPhoto().catch(() => null) : null;
  return { chapters: [], body: typeof body === 'string' ? body : null, updated_time, cover, photo, photos };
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
const showingCover = computed(() => !chapterPage && outline.value.passages.length && !reading.value);
const cover = computed(() => library.value.cover || {
  title: '我的传记', subtitle: '慢慢讲，慢慢成书', author_name: '', color: 'sand',
});
const photoUrl = ref(''), photoFailed = ref(false);
const editingCover = ref(false), coverSaved = ref(false);
watch(() => library.value.photo, async (photo, _, onCleanup) => {
  photoUrl.value = '';
  photoFailed.value = false;
  if (!photo) return;
  let current = true;
  onCleanup(() => {
    current = false;
    if (photoUrl.value) URL.revokeObjectURL(photoUrl.value);
  });
  const blob = await photo;
  if (!current) return;
  if (blob) photoUrl.value = URL.createObjectURL(blob);
  else photoFailed.value = true;
});

function applyCover(saved, photo) {
  library.value = { ...library.value, cover: saved, photo: saved.photo_url ? photo || library.value.photo : null };
  coverSaved.value = true;
}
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
const editedBody = computed(() => {
  const draft = editor.value;
  if (!draft) return '';
  if (draft.parts.every(part => part.mediaId || part.text === part.initialText)) return draft.original.body;
  return draft.parts.map(part => part.mediaId ? `[[photo:${part.mediaId}]]` : part.text.trim())
    .filter(Boolean).join('\n\n');
});
const dirty = computed(() => editor.value && (
  editor.value.title !== editor.value.original.title || editedBody.value !== editor.value.original.body
));
const canSave = computed(() => {
  const draft = editor.value;
  return dirty.value && !draft.saving && !draft.conflict
    && (!draft.original.prefix || draft.title.trim())
    && (!draft.parts.some(part => part.initialText) || draft.parts.some(part => part.text?.trim()));
});
watch(library, () => {
  editor.value = null;
  savedKey.value = '';
  editingCover.value = coverSaved.value = false;
  syncResume();
  if (!chapterPage && library.value.body && !reading.value) {
    const anchor = location.hash.slice(1);
    if (anchor === 'biography-text') {
      reading.value = true;
      nextTick(() => focusChapter(anchor));
    } else if (outline.value.chapters.some(chapter => chapter.id === anchor)) {
      openReading(anchor);
    }
  }
}, { flush: 'sync' });
watch(dirty, (changed, _, onCleanup) => {
  if (!changed) return;
  const warn = event => { event.preventDefault(); event.returnValue = ''; };
  window.addEventListener('beforeunload', warn);
  onCleanup(() => window.removeEventListener('beforeunload', warn));
});

function startAiEdit(id) {
  history.replaceState(history.state, '', biographyUrl(id || 'biography-text'));
  navigate(biographyAiUrl(id));
}

function startEdit(id) {
  const original = getBiographyChapterDraft(biographyBody.value, id);
  const chapter = outline.value.chapters.find(item => item.id === id);
  const parts = splitBiographyPhotos(original.body).map(part =>
    part.mediaId ? part : { text: part.text.trim(), initialText: part.text.trim() });
  editor.value = { key: id || 'intro', original, title: original.title, parts,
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
    const body = applyBiographyChapterDraft(biographyBody.value, draft.original, { title: draft.title, body: editedBody.value });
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
  coverSaved.value = false;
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
  if (!hasContents.value) return focusChapter('biography-text');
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
  if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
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

    <header v-else-if="showingCover" class="book-cover-header">
      <div><h1>我的传记</h1></div>
      <span v-if="coverSaved" class="prototype-row-meta" role="status">封面已保存</span>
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

    <section v-if="showingCover" class="book-cover-hero" aria-label="我的传记封面">
      <button type="button" class="book-cover-art" :aria-label="'打开《' + cover.title + '》'" @click="continueReading">
        <BiographyCover :cover="cover" :photo-url="photoUrl" />
      </button>
      <div class="book-cover-copy">
        <p class="book-cover-kicker">A LIFE, IN CHAPTERS</p>
        <h2>把走过的日子，<br>读成一本书。</h2>
        <p class="book-cover-lead">{{ hasContents ? '讲过的故事，已经在这里排成了章节。' : '讲过的故事，已经在这里慢慢成书。' }}</p>
        <div class="book-cover-actions">
          <button type="button" class="prototype-library-button" @click="continueReading">
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/></svg>
            {{ resumeId ? '继续阅读' : '开始阅读' }}
          </button>
          <button type="button" class="prototype-library-button edit-cover" :disabled="!!editor || (!!library.photo && !photoUrl && !photoFailed)"
            @click="editingCover = true; coverSaved = false">
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m14.5 5.5 4 4M3 21l4.5-1L21 6.5 17.5 3 4 16.5z"/></svg>
            编辑封面
          </button>
        </div>
        <p v-if="photoFailed" class="prototype-row-meta" role="alert">
          封面照片加载失败 <button class="connected-retry" :disabled="!!editor" @click="refresh">重试</button>
        </p>
      </div>
    </section>
    <BiographyCoverEditor v-if="editingCover" :cover="cover" :photo-url="photoUrl"
      @cancel="editingCover = false" @saved="applyCover" />

    <nav v-if="!chapterPage && hasContents && !reading" class="book-cover-contents" aria-label="章节目录">
      <div class="book-cover-contents-head">
        <h2>目录</h2>
        <span class="book-cover-stats">{{ outline.chapters.length }} 章<template v-if="sectionCount"> · {{ sectionCount }} 节</template></span>
      </div>
      <button v-for="(chapter, index) in outline.chapters" :key="chapter.id" type="button"
        class="book-toc-row" :class="{ 'is-current': resumeId === chapter.id }" @click="openReading(chapter.id)">
        <span class="book-toc-num">{{ String(index + 1).padStart(2, '0') }}</span>
        <span class="book-toc-copy">
          <span class="book-toc-title">{{ chapterTitle(chapter.text) }}</span>
          <span v-if="chapter.sections.length" class="book-toc-meta">{{ chapter.sections.length }} 节</span>
        </span>
        <span class="book-toc-trail">
          <span v-if="resumeId === chapter.id" class="book-toc-mark">正在读</span>
          <span class="book-toc-arrow" aria-hidden="true">→</span>
        </span>
      </button>
    </nav>

    <p v-if="!chapterPage && !outline.passages.length" class="prototype-draft-label">讲下的故事，会在这里慢慢成书。</p>

    <div v-if="linkError" class="connected-notice connected-error" role="alert">{{ linkError }} <a :href="homeUrl()">重新选择章节 →</a></div>
    <p v-else-if="loading" class="connected-notice" role="status">{{ chapterPage ? '正在读取故事…' : '正在读取传记…' }}</p>
    <div v-else-if="error" class="connected-notice connected-error" role="alert">
      {{ authRequired ? '登录状态已失效。' : error }}
      <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a>
      <button v-else class="connected-retry" @click="refresh">重试</button>
    </div>

    <article v-else-if="!chapterPage && outline.passages.length && (!hasContents || reading)"
      class="prototype-biography-draft book-reading-page" :class="{ 'book-turn': pageTurning }"
      id="biography-text" aria-label="我的传记" data-testid="biography-manuscript">
      <div v-for="(passage, index) in visiblePassages" :key="passage.heading?.id || 'intro'"
        :class="{ 'biography-last-passage': hasContents && index === visiblePassages.length - 1, 'book-chapter-start': passage.heading?.type === 'chapter' }">
        <h3 v-if="passage.heading?.type === 'section'" class="biography-section-heading" :id="passage.heading.id" tabindex="-1">{{ passage.heading.text }}</h3>
        <div v-else class="biography-chapter-bar">
          <h2 v-if="passage.heading" class="biography-chapter-heading" :id="passage.heading.id" tabindex="-1">{{ passage.heading.text }}</h2>
          <div v-if="library.updated_time && !editor" class="biography-chapter-actions">
            <button :id="`edit-${passage.heading?.id || 'intro'}`" type="button" class="biography-edit-button"
              @click="startEdit(passage.heading?.id)">
              <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="m14.5 5.5 4 4M3 21l4.5-1L21 6.5 17.5 3 4 16.5z"/></svg>
              自己修改
            </button>
            <button type="button" class="biography-edit-button biography-ai-button"
              :disabled="!passage.paragraphs.length && visiblePassages[index + 1]?.heading?.type !== 'section'"
              @click="startAiEdit(passage.heading?.id)">小暖修改</button>
          </div>
        </div>
        <form v-if="editor?.key === (passage.heading?.id || 'intro')" class="biography-edit-form" @submit.prevent="submitEdit">
          <label v-if="passage.heading">章标题
            <span class="biography-edit-title"><span>{{ editor.original.prefix }}</span><input v-model="editor.title" required :disabled="editor.saving"></span>
          </label>
          <template v-for="(part, n) in editor.parts" :key="n">
            <BiographyIllustration v-if="part.mediaId" :media-id="part.mediaId" :photos="library.photos" />
            <label v-else>{{ n ? '照片后文字' : '正文' }}
              <textarea :id="n ? undefined : 'biography-edit-body'" v-model="part.text"
                :rows="editor.parts.length > 1 ? 4 : 8" :disabled="editor.saving"></textarea>
            </label>
          </template>
          <p v-if="editor.error" class="connected-error" role="alert">{{ editor.error }}</p>
          <div class="biography-edit-actions">
            <button type="button" class="biography-edit-button" :disabled="editor.saving" @click="cancelEdit">取消</button>
            <button type="submit" class="prototype-library-button" :disabled="!canSave">{{ editor.saving ? '保存中…' : '保存修改' }}</button>
          </div>
        </form>
        <template v-else>
          <p v-if="savedKey === (passage.heading?.id || 'intro')" class="prototype-row-meta" role="status">修改已保存</p>
          <template v-for="(paragraph, n) in passage.paragraphs" :key="n">
            <BiographyIllustration v-if="paragraph.mediaId" :media-id="paragraph.mediaId" :photos="library.photos" />
            <p v-else class="prototype-draft-paragraph connected-transcript" :class="{ 'book-dropcap': n === 0 }">{{ paragraph }}</p>
          </template>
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

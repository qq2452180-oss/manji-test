<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import DecadeSelection from '../components/DecadeSelection.vue';
import ChapterTopics from '../components/ChapterTopics.vue';
import WorkflowNav from '../components/WorkflowNav.vue';
import { useBackgroundFinishing } from '../composables/background-finishing.js';
import { getAuthToken } from '../lib/api.js';
import { formatBasicInfo } from '../lib/basic-info.js';
import { isArchivedInterview } from '../lib/interview-archive.js';
import { getBasicInfo, getBirthDecades, getCatalog, getHome, normalizeId, saveBirthDecade } from '../lib/workflow-api.js';
import { biographyUrl, historyUrl, homeUrl, interviewUrl, loginUrl, storyUrl } from '../lib/workflow-navigation.js';
import { navigate } from '../lib/navigation.js';
import '../styles/prototype-home.css';

const params = new URLSearchParams(location.search);
let chapterId = '';
try { if (params.getAll('chapter_id').length === 1) chapterId = normalizeId(params.get('chapter_id')); }
catch (_) { /* An invalid optional filter falls back to the first available chapter. */ }
const chapters = ref([]), initialChapterId = ref(chapterId);
// 目录保留初次选择，修改主人公资料只更新首页展示。
const selection = ref(null), saving = ref(false), saveError = ref('');
const birthDecades = ref([]);
const profileSummary = ref(''), profileError = ref(false);
const occupationError = ref(''), occupationStatus = ref('');
const homeHeading = ref(null);
const loading = ref(true), error = ref(''), privateError = ref(''), authRequired = ref(false);
const showingProfile = computed(() => !loading.value && !error.value && !selection.value);
const progress = ref([]), progressLoading = ref(false);
const archivedIds = ref(new Set());
const toldTopics = computed(() => progress.value.filter(item => item.story_id).map(item => ({
  chapterId: String(item.chapter_id), contentId: String(item.topic_id),
})));
let alive = true, version = 0, progressRequest = 0, occupationPoll;
const finishSessionId = params.getAll('finish_session_id').length === 1 ? params.get('finish_session_id') : '';
const finishing = useBackgroundFinishing({ sessionId: finishSessionId, onCompleted: () => loadProgress(version) });
const { completedGlobal } = finishing;
const finishNotices = computed(() => {
  // 等首页核对完归档记录再展示任务，避免迟到的失败提示盖过已归档的结果。
  if (loading.value || progressLoading.value) return [];
  return finishing.notices.value.filter(job => !isArchivedInterview(job) && !archivedIds.value.has(job.session_id));
});
function stopOccupationPoll() { window.clearTimeout(occupationPoll); }
function scheduleOccupationPoll() {
  stopOccupationPoll();
  if (!alive || occupationStatus.value !== 'generating') return;
  const epoch = version;
  occupationPoll = window.setTimeout(async () => {
    if (!alive || epoch !== version) return;
    try {
      const catalog = await getCatalog();
      if (alive && epoch === version) showCatalog(catalog);
    } catch (cause) {
      if (alive && epoch === version) {
        occupationStatus.value = 'failed';
        occupationError.value = cause.message;
      }
    }
  }, 3000);
}
function showCatalog(catalog) {
  selection.value = catalog.birth_decade ? {
    birthDecade: catalog.birth_decade, gender: catalog.gender || null, occupation: catalog.occupation || null,
  } : null;
  occupationError.value = catalog.occupation_error || '';
  occupationStatus.value = catalog.occupation_status || '';
  chapters.value = catalog.chapters.map(chapter => ({ ...chapter, id: String(chapter.id), core_contents: chapter.topics.map(topic => ({ ...topic, id: String(topic.id) })) }));
  scheduleOccupationPoll();
}
async function loadProfile(epoch = version) {
  profileError.value = false;
  try {
    const profile = await getBasicInfo();
    if (alive && epoch === version) profileSummary.value = formatBasicInfo(profile);
  } catch {
    if (alive && epoch === version) profileError.value = true;
  }
}
async function load() {
  const epoch = ++version;
  stopOccupationPoll();
  saving.value = false; saveError.value = ''; selection.value = null; chapters.value = [];
  profileSummary.value = ''; profileError.value = false;
  occupationError.value = ''; occupationStatus.value = '';
  loading.value = true; error.value = ''; privateError.value = ''; authRequired.value = false; progress.value = [];
  progressLoading.value = false; archivedIds.value = new Set();
  try {
    const catalog = await getCatalog();
    if (!alive || epoch !== version) return;
    if (!catalog.birth_decade && !birthDecades.value.length) {
      const decades = await getBirthDecades();
      if (!alive || epoch !== version) return;
      birthDecades.value = decades;
    }
    showCatalog(catalog);
  } catch (cause) { if (alive && epoch === version) error.value = cause.message; }
  finally { if (alive && epoch === version) loading.value = false; }
  if (alive && epoch === version && selection.value) {
    void loadProfile(epoch);
    await loadProgress(epoch);
  }
}
async function loadProgress(epoch) {
  if (!getAuthToken()) return;
  const request = ++progressRequest;
  progressLoading.value = true;
  try {
    const home = await getHome();
    if (alive && epoch === version && request === progressRequest) {
      if (!Array.isArray(home.topic_progress)) throw new Error('话题进度暂时无法读取，请重试。');
      progress.value = home.topic_progress;
      archivedIds.value = new Set((home.archived_interviews || []).map(item => String(item.session_id)));
      privateError.value = ''; authRequired.value = false;
      finishing.observeHome(home);
    }
  } catch (cause) {
    if (alive && epoch === version && request === progressRequest) { privateError.value = cause.message; authRequired.value = cause.status === 401; }
  } finally {
    if (alive && epoch === version && request === progressRequest) progressLoading.value = false;
  }
}
async function confirmDecade({ birthDecade: decade, occupation: selectedOccupation, gender: selectedGender = null }) {
  if (saving.value) return;
  const epoch = ++version;
  stopOccupationPoll();
  saving.value = true; saveError.value = '';
  try {
    const catalog = await saveBirthDecade(decade, selectedOccupation, selectedGender);
    if (!alive || epoch !== version) return;
    if (!selection.value) {
      initialChapterId.value = '';
      history.replaceState(null, '', homeUrl());
    }
    showCatalog(catalog);
    void loadProfile(epoch);
    progress.value = []; privateError.value = ''; authRequired.value = false;
    void loadProgress(epoch);
    await nextTick();
    homeHeading.value?.focus();
  } catch (cause) {
    if (alive && epoch === version) {
      if (cause.status === 409) await load();
      else saveError.value = cause.message;
    }
  } finally {
    if (alive && epoch === version) { saving.value = false; scheduleOccupationPoll(); }
  }
}
function selectChapter(id) { initialChapterId.value = id; history.replaceState(null, '', homeUrl(id)); }
function selectTopic({ chapterId, contentId }) {
  if (progressLoading.value || privateError.value) return;
  const item = progress.value.find(value => String(value.topic_id) === contentId);
  if (item?.story_id) return navigate(storyUrl(item.story_id));
  if (item?.session_id && finishing.isFinishing(item.session_id)) return;
  if (item?.status === 'organizing' && item.session_id) { finishing.track(item.session_id); return; }
  if (item?.status === 'in_progress' && item.session_id) return navigate(interviewUrl({ chapterId, topicId: contentId, sessionId: item.session_id }));
  if (item && item.status !== 'not_started') { privateError.value = '话题进度暂时无法确认，请重试。'; return; }
  navigate(interviewUrl({ chapterId, topicId: contentId }));
}
function authChanged() { void load(); }
onMounted(() => { document.title = '慢记 · 访谈'; void load(); window.addEventListener('pageshow', load); window.addEventListener('manji:auth-changed', authChanged); });
onBeforeUnmount(() => { alive = false; ++version; stopOccupationPoll(); window.removeEventListener('pageshow', load); window.removeEventListener('manji:auth-changed', authChanged); });
</script>
<template>
  <main class="prototype-home connected-home" :class="{ 'is-choosing-profile': showingProfile }" data-testid="connected-home-page">
    <header class="prototype-home-header">
      <a class="prototype-brand" :href="homeUrl()"><svg class="prototype-time-mark" viewBox="0 0 28 28" fill="none" aria-hidden="true"><circle cx="14" cy="14" r="10"/><path d="M14 8v6l4 3" /></svg>慢记</a>
      <!-- 自由访谈可以早于年代选择，尚未填写资料时也要能找到归档记录。 -->
      <a v-if="archivedIds.size || showingProfile" class="prototype-home-section" :href="historyUrl()">历史记录</a>
    </header>
    <section class="prototype-home-intro"><h1 ref="homeHeading" tabindex="-1">{{ showingProfile ? '主人公资料' : '人生访谈' }}</h1></section>
    <div v-for="job in finishNotices" :key="job.session_id" class="connected-notice" :class="{ 'connected-error': !['running', 'idle'].includes(job.status) }" :role="job.status === 'running' ? 'status' : 'alert'" data-testid="background-finish-notice">
      <template v-if="job.status === 'running'">讲述已保存，正在整理。</template>
      <template v-else>
        {{ job.selected_topic?.title ? `《${job.selected_topic.title}》：` : '' }}{{ job.error || '讲述已保留，可以继续整理。' }}
        <a v-if="job.authRequired" :href="loginUrl()">重新登录后继续</a>
        <button v-else type="button" class="connected-retry" :disabled="job.busy" data-testid="retry-background-finish" @click="finishing.retry(job)">{{ job.busy ? '正在提交…' : job.status === 'conflict' ? '按最新故事重新整理' : job.status === 'unavailable' ? '重新查看状态' : '继续整理' }}</button>
      </template>
    </div>
    <p v-if="completedGlobal" class="connected-notice" role="status">故事已保存，<a :href="biographyUrl()">到传记中查看</a>。</p>
    <p v-if="loading" class="connected-notice" role="status">正在读取您的年代选择…</p>
    <div v-else-if="error" class="connected-notice connected-error" role="alert">{{ error }} <button class="connected-retry" @click="load">重试</button></div>
    <template v-else>
      <DecadeSelection v-if="!selection" :birth-decades="birthDecades" :busy="saving" :error="saveError" @confirm="confirmDecade" />
      <section v-else aria-label="我的年代话题">
        <p v-if="profileError" class="connected-notice" role="status">
          主人公资料暂时无法读取。<button type="button" class="connected-retry" @click="loadProfile()">重试</button>
        </p>
        <div v-else-if="profileSummary" class="decade-current"><span>主人公：<strong>{{ profileSummary }}</strong></span></div>
        <p v-if="occupationStatus === 'generating'" class="connected-notice" role="status" data-testid="occupation-generating">正在补充职业话题，您可以先讲已有话题。</p>
        <p v-if="occupationError || occupationStatus === 'idle'" class="connected-notice" :class="{ 'connected-error': occupationError }" :role="occupationError ? 'alert' : 'status'">{{ occupationError || '职业话题尚未补充，您可以先讲已有话题。' }} <button type="button" class="connected-retry" :disabled="saving" @click="confirmDecade(selection)">{{ saving ? '正在保存…' : occupationError ? '重试补充' : '补充职业话题' }}</button></p>
        <p v-if="saveError" class="connected-error" role="alert">{{ saveError }}</p>
        <ChapterTopics :chapters="chapters" :initial-chapter-id="initialChapterId" :told-topics="toldTopics" told-label="已讲述" :topics-disabled="progressLoading || !!privateError" @select="selectTopic" @chapter-change="selectChapter" />
        <p v-if="progressLoading" class="connected-notice" role="status">正在读取话题进度…</p>
        <p v-if="privateError" class="connected-notice connected-error" role="alert">{{ authRequired ? '登录状态已失效。' : privateError }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a><button v-else class="connected-retry" @click="load">重试</button></p>
      </section>
    </template>
  </main>
  <WorkflowNav active="map" />
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as workflow from '../lib/workflow-api.js';
import { getAuthToken } from '../lib/api.js';
import { ARCHIVED_WITHOUT_STORY, isArchivedInterview } from '../lib/interview-archive.js';
import { validateInterviewPhoto } from '../lib/interview-photo.js';
import { finishingHomeUrl, historyUrl, homeUrl, interviewUrl, loginUrl, organizingUrl, storyUrl } from '../lib/workflow-navigation.js';
import { navigate } from '../lib/navigation.js';
import { useConnectedVoice } from '../composables/connected-voice.js';
import VoiceRing from '../components/VoiceRing.vue';
import PageBack from '../components/PageBack.vue';
import ConnectedInterviewPhoto from '../components/ConnectedInterviewPhoto.vue';
import SelectedInterviewPhoto from '../components/SelectedInterviewPhoto.vue';
import PhotoInterviewStart from '../components/PhotoInterviewStart.vue';
import PhotoProgress from '../components/PhotoProgress.vue';
import InterviewChoice from '../components/InterviewChoice.vue';
import '../styles/prototype-interview.css';
import '../styles/connected-call.css';
import '../styles/connected-text.css';

const params = new URLSearchParams(location.search);
let interaction = ['text', 'voice'].includes(params.get('interaction')) ? params.get('interaction') : null;
const textMode = ref(interaction === 'text'), voiceStarted = ref(false);
const connectingCall = ref(false);
const entryChosen = ref(false);
const entryModes = [
  { mode: 'voice', label: '语音讲述', interviewLabel: '语音访谈' },
  { mode: 'text', label: '文字讲述', interviewLabel: '文字访谈' },
];
const identifier = name => params.getAll(name).length === 1 && /^[1-9]\d*$/.test(params.get(name) || '')
  && Number.isSafeInteger(Number(params.get(name))) ? params.get(name) : '';
const sessionId = ref(identifier('session_id'));
const topicId = ref(identifier('topic_id'));
const chapterId = identifier('chapter_id');
const targetStoryId = ref(identifier('story_id')), targetStoryTitle = ref('');
const openedFromStory = Boolean(targetStoryId.value);
const openedFromChapter = Boolean(chapterId && topicId.value && !openedFromStory);
const topic = ref(null), chapterTitle = ref(''), messages = ref([]), status = ref('');
const sessionLoaded = ref(false), nextNode = ref(null);
const draft = ref(''), error = ref(''), loading = ref(true), busy = ref(false), paused = ref(true);
const photoInput = ref(null), selectedPhoto = ref(null), photoPreview = ref('');
const checkingPhoto = ref(false), photoError = ref('');
const photoProgress = ref('');
const textMessages = ref(null), followLatest = ref(true), textViewportHeight = ref(0);
let photoPickerContext = null, photoSelection = 0, textResizeObserver;
const callSummary = ref(null), endCallButton = ref(null), endingCall = ref(false), callSummaryError = ref('');
const generatingBiography = ref(false);
const needsRefresh = ref(false), savePending = ref(false), authChanged = ref(false), authRequired = ref(false), pageVisible = ref(!document.hidden);
const invalid = ref(['session_id', 'topic_id', 'chapter_id', 'story_id'].some(name => params.has(name) && !identifier(name)));
const interviewScope = ref(!sessionId.value && !topicId.value && !chapterId && !targetStoryId.value ? 'global' : null);
const isGlobal = computed(() => interviewScope.value === 'global');
const entryPreview = computed(() => !sessionId.value && !topicId.value && !targetStoryId.value && Boolean(chapterId));
const title = computed(() => topic.value?.title || (isGlobal.value ? '和小暖聊聊'
  : entryPreview.value ? chapterTitle.value || '章节访谈' : '讲述'));
const entryDescription = computed(() => topic.value?.description?.trim() || '和小暖聊聊这段回忆，也可以用文字慢慢写下。');
const home = computed(() => homeUrl(topic.value?.chapter_id || chapterId || undefined));
const back = computed(() => targetStoryId.value ? storyUrl(targetStoryId.value) : home.value);
const backLabel = computed(() => targetStoryId.value ? '返回故事' : '返回访谈首页');
const archived = computed(() => status.value === ARCHIVED_WITHOUT_STORY);
const finished = computed(() => archived.value || ['completed', 'writing_pending', 'revision_conflict'].includes(status.value));
const pendingReply = computed(() => status.value === 'reply_pending');
const legacyReadOnly = computed(() => sessionLoaded.value && sessionId.value && !topic.value && !isGlobal.value
  && !archived.value && status.value !== 'completed'
  && !(status.value === 'writing_pending' && ['memory_update', 'summary'].includes(nextNode.value)));
const hasNarration = computed(() => messages.value.some(message => message.role === 'user'));
const hasWrittenNarration = computed(() => messages.value.some(message => message.role === 'user'
  && typeof message.content === 'string' && message.content.trim()));
const canFinish = computed(() => sessionId.value && !busy.value && !loading.value && !pendingReply.value
  && !finished.value && !legacyReadOnly.value && !needsRefresh.value && !savePending.value && !authChanged.value && !draft.value.trim()
  && !voiceSettling.value
  && !checkingPhoto.value && !selectedPhoto.value && hasWrittenNarration.value);
let alive = true, generation = 0, owner = getAuthToken(), pendingInput = null;
let callSave = Promise.resolve(true);
let completedStoryId = '', resumeKind = sessionId.value ? 'home_return' : null, resumeRequestId = null;
let acceptedFinish = null;
const current = version => alive && pageVisible.value && generation === version && !authChanged.value && (!owner || owner === getAuthToken());
const draftKey = () => sessionId.value ? `manji.connected.draft.${sessionId.value}` : '';
const voice = useConnectedVoice({
  onSessionChange: async () => {
    if (alive && pageVisible.value && !authChanged.value && sessionId.value) await sync(generation);
  },
  onError: cause => {
    if (alive && pageVisible.value && !authChanged.value) {
      paused.value = true;
      if (cause.code === 'INTERVIEW_SAVE_PENDING') savePending.value = true;
      error.value = cause.message || '语音暂时没有接通，请重试。';
      authRequired.value = cause.status === 401;
    }
  },
});
const { phase: voicePhase, agentState, caption: voiceCaption, level: voiceLevel, settling: voiceSettling } = voice;
const showVoice = computed(() => !textMode.value && voiceStarted.value && !legacyReadOnly.value && !finished.value);
const showEntryChoice = computed(() => !entryChosen.value && paused.value && !showVoice.value
  && (openedFromStory || (!isGlobal.value && !targetStoryId.value && (topicId.value || chapterId || sessionId.value)))
  && !legacyReadOnly.value && !finished.value && !pendingReply.value && !savePending.value && !needsRefresh.value);
const showTextChat = computed(() => textMode.value && entryChosen.value && !entryPreview.value
  && !legacyReadOnly.value && !finished.value && !invalid.value && !authChanged.value);
const pausedCall = computed(() => showVoice.value && sessionId.value && paused.value && voicePhase.value === 'paused'
  && !connectingCall.value && !endingCall.value);
const pausedPhotoId = computed(() => pausedCall.value && !savePending.value && status.value === 'voice_photo_saved'
  ? messages.value.at(-1)?.image_ids?.[0] : null);
const inputReady = computed(() => sessionId.value && !busy.value && !loading.value && !authChanged.value && !invalid.value
  && !finished.value && !legacyReadOnly.value && !pendingReply.value && !savePending.value && !needsRefresh.value);
const canAppendChapterPhoto = computed(() => topic.value && !targetStoryId.value
  && ['awaiting_first_input', 'interview_replied', 'interview_interrupted'].includes(status.value));
const photoEntry = computed(() => !entryChosen.value && !entryPreview.value
  && (!sessionId.value || status.value === 'awaiting_photo' || canAppendChapterPhoto.value));
const availableEntryModes = computed(() => {
  if (photoEntry.value) return [...entryModes, { mode: 'photo', label: '上传照片讲述' }];
  if (!entryChosen.value) return entryModes;
  return entryModes.filter(entry => entry.mode === (textMode.value ? 'text' : 'voice'));
});
const previewingPhoto = computed(() => !finished.value && !entryChosen.value && !!selectedPhoto.value);
const photoBusy = computed(() => loading.value || busy.value || checkingPhoto.value || voiceSettling.value);
const canChoosePhoto = computed(() => inputReady.value && ((showTextChat.value && !paused.value)
  || (pausedCall.value && !voiceSettling.value && !pausedPhotoId.value)));
// 从照片入口续讲时，保留本次选的照片；普通通话暂停加图仍沿用原来的显示方式。
const photoCall = ref(false);
const callPhotoId = computed(() => {
  const first = messages.value[0];
  if (!photoCall.value && !(first?.role === 'user' && first.image_ids?.length)) return pausedPhotoId.value;
  return messages.value.findLast(message => message.image_ids?.length)?.image_ids[0];
});
const canSend = computed(() => !checkingPhoto.value && (showVoice.value ? canChoosePhoto.value && !!selectedPhoto.value
  : inputReady.value && !paused.value && (draft.value.trim() || selectedPhoto.value)));
const needsCallRecovery = computed(() => pendingReply.value || savePending.value || needsRefresh.value);
const callRetryLabel = computed(() => {
  if (needsRefresh.value) return '重新读取记录';
  if (savePending.value) return '重试保存';
  if (pendingReply.value) return '重试回复';
  return '重新读取记录';
});
const showCallRetry = computed(() => needsCallRecovery.value || (error.value && !pausedCall.value));
const canEndCall = computed(() => !voiceSettling.value && !endingCall.value && !checkingPhoto.value && !selectedPhoto.value && (!busy.value || connectingCall.value));
const canGenerateSummary = computed(() => Boolean(sessionId.value) && !finished.value && !legacyReadOnly.value
  && !authChanged.value && !draft.value.trim() && !checkingPhoto.value && !selectedPhoto.value
  && (hasWrittenNarration.value || endingCall.value) && !generatingBiography.value && !callSummaryError.value);
const pausedPhotoReply = computed(() => {
  const latest = messages.value.at(-1);
  return pausedCall.value && latest?.role === 'assistant' && messages.value.at(-2)?.image_ids?.length ? latest.content : '';
});
const ringState = computed(() => voicePhase.value === 'connected'
  ? agentState.value === 3 ? 'speaking' : agentState.value === 2 ? 'thinking' : 'listening'
  : connectingCall.value || voicePhase.value === 'connecting' ? 'connecting' : 'paused');
const callStatus = computed(() => {
  if (voiceSettling.value) return '保存中';
  if (voicePhase.value === 'connected') {
    if (agentState.value === 3) return '正在说话';
    if (agentState.value === 1) return '在听您讲';
    return '通话中';
  }
  return connectingCall.value || voicePhase.value === 'connecting' ? '连接中' : '已暂停';
});
let readVersion = 0;

function clearPhoto() {
  photoSelection++; checkingPhoto.value = false; photoError.value = '';
  if (photoPreview.value) URL.revokeObjectURL(photoPreview.value);
  photoPreview.value = ''; selectedPhoto.value = null;
}
function choosePhoto() {
  if (!photoEntry.value && !canChoosePhoto.value) return;
  photoPickerContext = { owner, sessionId: sessionId.value };
  photoInput.value?.click();
}
async function selectPhoto(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  const context = photoPickerContext;
  photoPickerContext = null;
  if (!file || !context) return;
  const selection = ++photoSelection;
  const stillSelected = () => selection === photoSelection && alive && !authChanged.value
    && context.owner === owner && owner === getAuthToken() && context.sessionId === sessionId.value
    && (photoEntry.value || showTextChat.value || (pausedCall.value && !pausedPhotoId.value));
  checkingPhoto.value = true; photoError.value = '';
  try {
    const type = await validateInterviewPhoto(file);
    if (!stillSelected()) return;
    const url = URL.createObjectURL(file.type === type ? file : file.slice(0, file.size, type));
    clearPhoto();
    selectedPhoto.value = file; photoPreview.value = url;
    error.value = '';
  } catch (cause) {
    if (stillSelected()) photoError.value = cause.message || '无法读取这张照片，请重新选择。';
  } finally {
    if (selection === photoSelection) checkingPhoto.value = false;
  }
}
function removePhoto() {
  if (busy.value || needsRefresh.value || savePending.value || pendingReply.value) return;
  clearPhoto();
  if (pendingInput?.photo) { pendingInput = null; saveDraft(); }
}
function cancelPhotoStart() {
  removePhoto();
  if (!canAppendChapterPhoto.value) draft.value = '';
  error.value = '';
}
function updateTextViewport() {
  const viewport = window.visualViewport;
  textViewportHeight.value = Math.round(viewport && viewport.scale === 1 ? viewport.height : window.innerHeight);
}
function trackTextScroll() {
  const area = textMessages.value;
  if (area) followLatest.value = area.scrollHeight - area.scrollTop - area.clientHeight < 64;
}
async function scrollTextToLatest(force = false) {
  if (force) followLatest.value = true;
  await nextTick();
  if (showTextChat.value && followLatest.value && textMessages.value) textMessages.value.scrollTop = textMessages.value.scrollHeight;
}
watch([messages, showTextChat, textViewportHeight, selectedPhoto, busy, error], () => { void scrollTextToLatest(); }, { flush: 'post' });
watch(textMessages, area => {
  textResizeObserver?.disconnect();
  if (area && typeof ResizeObserver !== 'undefined') {
    textResizeObserver = new ResizeObserver(() => { void scrollTextToLatest(); });
    textResizeObserver.observe(area);
  }
});

function saveDraft() {
  if (!alive || authChanged.value || !owner || owner !== getAuthToken() || !draftKey()) return;
  // Connection errors are transient; only an uncertain input needs its warning after reload.
  try { sessionStorage.setItem(draftKey(), JSON.stringify({ owner, text: draft.value, error: pendingInput ? error.value : '', pendingInput })); }
  catch (_) { /* A blocked browser store must not discard the text on screen. */ }
}
function restoreDraft() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftKey()) || 'null');
    if (saved?.owner === owner) {
      draft.value = typeof saved.text === 'string' ? saved.text : '';
      pendingInput = typeof saved.pendingInput?.text === 'string' && (saved.pendingInput.text || saved.pendingInput.photo === true)
        && Array.isArray(saved.pendingInput.ids) ? saved.pendingInput : null;
      error.value = pendingInput && typeof saved.error === 'string' ? saved.error : '';
    }
  } catch (_) { /* Server messages remain the source of truth. */ }
}
watch([draft, error], saveDraft);
watch(voicePhase, value => { if (['paused', 'error'].includes(value)) paused.value = true; });

async function identify() {
  await workflow.ensureIdentity();
  owner ||= getAuthToken();
}
function rememberSession(id) {
  if (!/^[1-9]\d*$/.test(String(id || ''))) throw new Error('会话编号暂时无法读取，请返回首页重新打开。');
  sessionId.value = String(id);
  const url = new URL(interviewUrl({ sessionId: sessionId.value,
    topicId: topicId.value || undefined, chapterId: topic.value?.chapter_id || chapterId || undefined,
    storyId: targetStoryId.value || undefined }), location.href);
  if (interaction) url.searchParams.set('interaction', interaction);
  history.replaceState(history.state, '', url);
}
function acceptSession(value) {
  if (String(value?.session_id) !== sessionId.value || !Array.isArray(value.messages)) throw new Error('讲述记录暂时无法读取，请重试。');
  const target = value.target_story_id ? String(value.target_story_id) : '';
  if (targetStoryId.value && targetStoryId.value !== target) {
    invalid.value = true;
    throw new Error('这段讲述与要补充的故事不一致，请返回故事重新打开。');
  }
  targetStoryId.value = target;
  messages.value = value.messages;
  status.value = isArchivedInterview(value) ? ARCHIVED_WITHOUT_STORY : value.status;
  nextNode.value = value.next_node || null;
  sessionLoaded.value = true;
  completedStoryId = value.story_id ? String(value.story_id) : '';
  interviewScope.value = value.interview_scope || null;
  topic.value = value.selected_topic || null;
  topicId.value = value.selected_topic?.id ? String(value.selected_topic.id) : '';
  needsRefresh.value = false;
  savePending.value = value.save_pending === true;
  if (pendingInput) {
    const saved = value.messages.some(message => message.role === 'user'
      && !pendingInput.ids.includes(String(message.id)) && message.content === pendingInput.text
      && (!pendingInput.photo || message.image_ids?.length));
    if (saved && (!pendingInput.photo || !savePending.value)) {
      // 以保存后的会话为准，上传回执丢失时也能恢复同一轮讲述。
      if (pendingInput.firstMode) {
        selectInteraction(pendingInput.firstMode);
        entryChosen.value = true;
        photoCall.value = !textMode.value;
        voiceStarted.value = !textMode.value;
        paused.value = !textMode.value;
      }
      if (draft.value.trim() === pendingInput.text) draft.value = '';
      if (pendingInput.photo) {
        clearPhoto();
        if (status.value === 'voice_photo_saved') error.value = '';
      }
      pendingInput = null;
    }
  }
  document.title = `慢记 · ${title.value}`;
  saveDraft();
}
async function sync(version) {
  const reading = ++readVersion;
  const value = await workflow.getInterview(sessionId.value);
  if (current(version) && reading === readVersion) acceptSession(value);
  return value;
}
async function loadTargetStory(version) {
  const story = await workflow.getStory(targetStoryId.value);
  if (!current(version)) return null;
  targetStoryTitle.value = story.title || '';
  if (!sessionId.value) {
    if (!story.selected_topic?.id || (topicId.value && String(story.selected_topic.id) !== topicId.value)) {
      invalid.value = true;
      throw new Error('这篇故事的所属话题暂时无法确认，原故事仍然保留。');
    }
    topic.value = story.selected_topic;
    topicId.value = String(story.selected_topic.id);
    document.title = `慢记 · 补充${targetStoryTitle.value || title.value}`;
  }
  return story;
}
async function exclusive(action) {
  if (!alive || busy.value || !pageVisible.value || authChanged.value || invalid.value) return;
  if (owner && owner !== getAuthToken()) { changedIdentity(); return; }
  busy.value = true; authRequired.value = false;
  const version = generation;
  try { return await action(version); }
  catch (cause) {
    if (current(version)) {
      if (cause.code === 'INTERVIEW_SAVE_PENDING') savePending.value = true;
      error.value = cause.message || '暂时无法完成，请重试。';
      authRequired.value = cause.status === 401;
    }
  }
  finally {
    if (alive) {
      busy.value = false; loading.value = false; photoProgress.value = '';
      if (!current(version) && pageVisible.value && !authChanged.value) {
        if (sessionId.value) needsRefresh.value = true;
        else void load();
      }
      saveDraft();
    }
  }
}
async function load() {
  return exclusive(async version => {
    loading.value = true;
    error.value = '';
    if (sessionId.value) {
      await identify();
      if (!current(version)) return;
      restoreDraft();
      await sync(version);
      if (current(version) && targetStoryId.value && !archived.value) await loadTargetStory(version);
      return;
    }
    if (targetStoryId.value) {
      await identify();
      if (!current(version)) return;
      const story = await loadTargetStory(version);
      if (!current(version)) return;
      if (story?.pending_processing?.session_id) {
        navigate(organizingUrl(story.pending_processing.session_id, { storyId: targetStoryId.value }));
        return;
      }
      if (story?.active_supplement?.session_id) {
        rememberSession(story.active_supplement.session_id);
        resumeKind = 'home_return';
        restoreDraft();
        await sync(version);
      }
      return;
    }
    if (!topicId.value && !chapterId) {
      document.title = `慢记 · ${title.value}`;
      return;
    }
    const catalog = await workflow.getCatalog();
    if (!current(version)) return;
    if (catalog.birth_decade === null) {
      navigate(homeUrl(), { replace: true });
      return;
    }
    if (topicId.value) {
      const chapter = catalog.chapters?.find(item => item.topics?.some(candidate => String(candidate.id) === topicId.value));
      topic.value = chapter?.topics.find(candidate => String(candidate.id) === topicId.value) || null;
      chapterTitle.value = chapter?.title || '';
      if (!topic.value) invalid.value = true;
    } else {
      const chapter = catalog.chapters.find(item => String(item.id) === chapterId);
      chapterTitle.value = chapter?.title || '';
      if (!chapter) invalid.value = true;
    }
    document.title = `慢记 · ${title.value}`;
  });
}
function selectInteraction(mode) {
  textMode.value = mode === 'text';
  interaction = mode;
  const url = new URL(location.href);
  url.searchParams.set('interaction', interaction);
  history.replaceState(history.state, '', url);
}
function begin(mode) {
  if (legacyReadOnly.value || entryPreview.value || voiceSettling.value || (showVoice.value && (selectedPhoto.value || checkingPhoto.value))) return;
  if (entryChosen.value && ['text', 'voice'].includes(mode) && mode !== (textMode.value ? 'text' : 'voice')) return;
  return exclusive(async version => {
    error.value = '';
    const fromPhoto = previewingPhoto.value;
    const appendPhoto = fromPhoto && canAppendChapterPhoto.value;
    if (!fromPhoto && mode) { entryChosen.value = true; selectInteraction(mode); }
    const speaking = fromPhoto ? mode === 'voice' : !textMode.value;
    if (!sessionId.value && !isGlobal.value && (!topicId.value || !topic.value)) {
      error.value = '请先到「访谈」选择一个话题。';
      return;
    }
    if (fromPhoto) photoProgress.value = speaking ? '正在准备通话' : '正在与小暖分享这段回忆';
    try {
      if (speaking) {
        connectingCall.value = true;
        voiceStarted.value = !fromPhoto;
        // Request permission in the click handler, before identity/model requests.
        await voice.prepareMicrophone();
        if (!current(version)) return;
      }
      await identify();
      if (!current(version)) return;
      const resumeMode = speaking ? 'voice' : 'text';
      const resuming = !!sessionId.value;
      const result = resuming ? await sync(version) : await workflow.startInterview(topicId.value || undefined, {
        resumeMode,
        ...(fromPhoto ? { entrySource: 'photo' } : {}),
        ...(targetStoryId.value ? { targetStoryId: targetStoryId.value } : {}),
      });
      if (!resuming) {
        // 即使切到后台也要记住会话编号，回来后继续使用同一个会话。
        if (!alive || authChanged.value || owner !== getAuthToken()) return;
        rememberSession(result.session_id);
        needsRefresh.value = true;
        if (!current(version)) return;
        if (fromPhoto && result.status === 'awaiting_photo') {
          status.value = result.status;
          needsRefresh.value = false;
        } else await sync(version);
      }
      if (!current(version) || needsCallRecovery.value || legacyReadOnly.value || finished.value) return;
      // 仅从已有话题进入时允许追加。首图已经保存时，不能把重试当成新照片。
      if (fromPhoto && !selectedPhoto.value) return;
      if (fromPhoto && (appendPhoto ? !canAppendChapterPhoto.value : status.value !== 'awaiting_photo')) {
        clearPhoto();
        error.value = '这段讲述已经开始，请继续原来的讲述。';
        return;
      }
      if (resuming && ((!fromPhoto && speaking) || result.resume_mode !== resumeMode)) {
        await workflow.updateInterviewMode(sessionId.value, resumeMode);
        if (!current(version)) return;
      }
      if (fromPhoto) {
        await submitInput(version, speaking ? '' : draft.value.trim(), mode);
        // 先确认图片已保存，再接通 Seed。文字回复已经由上传接口生成。
        if (!speaking || !current(version) || status.value !== 'voice_photo_saved' || pendingInput || needsRefresh.value) return;
      }
      if (fromPhoto || !speaking) { resumeKind = null; resumeRequestId = null; }
      paused.value = speaking ? !(await connectVoice()) : false;
    } catch (cause) {
      if (alive && !authChanged.value && owner === getAuthToken() && cause.sessionId) {
        rememberSession(cause.sessionId);
        if (!fromPhoto) status.value = 'reply_pending';
        needsRefresh.value = fromPhoto;
      }
      throw cause;
    } finally {
      if (speaking && voicePhase.value !== 'connected') await voice.stop();
      connectingCall.value = false;
    }
  });
}
async function connectVoice() {
  const latest = messages.value.at(-1);
  let options = {};
  if (resumeKind === 'home_return') {
    // Reuse this ID after a failed connection so the saved recap is not generated twice.
    resumeRequestId ||= crypto.randomUUID();
    options = { resume_kind: 'home_return', resume_request_id: resumeRequestId };
  } else if (resumeKind && latest?.role === 'assistant' && latest.id != null) {
    options = { resume_kind: resumeKind, resume_message_id: String(latest.id) };
  }
  const connected = await voice.start(sessionId.value, options);
  if (connected) { resumeKind = null; resumeRequestId = null; }
  return connected;
}
function pause({ unload = false, refreshSession = true } = {}) {
  if (!textMode.value && voicePhase.value === 'connected') {
    resumeKind = [2, 3].includes(agentState.value) ? 'pause_replay' : 'pause_continue';
  }
  paused.value = true; saveDraft();
  return voice.stop({ unload, refreshSession });
}
function refresh() {
  return exclusive(async version => {
    error.value = '';
    await identify();
    if (current(version)) {
      await sync(version);
      if (current(version) && showTextChat.value && !pendingReply.value && !savePending.value && !needsRefresh.value) paused.value = false;
    }
  });
}
async function retryPending(version) {
  let retryError;
  try { await workflow.retryInterview(sessionId.value); }
  catch (cause) { retryError = cause; }
  if (!current(version)) return;
  needsRefresh.value = true;
  await sync(version);
  if (current(version) && retryError && (pendingReply.value || savePending.value)) throw retryError;
}
function retry() {
  if (legacyReadOnly.value) return;
  return exclusive(async version => {
    error.value = '';
    await identify();
    if (!current(version)) return;
    await retryPending(version);
    if (current(version) && !needsRefresh.value && !savePending.value && !legacyReadOnly.value) paused.value = !textMode.value;
  });
}
function send() {
  if (!canSend.value) return;
  return exclusive(version => submitInput(version, showVoice.value ? '' : draft.value.trim()));
}
async function submitInput(version, text, firstMode) {
  error.value = '';
  const photo = selectedPhoto.value;
  if (photo && firstMode !== 'text') photoProgress.value = showVoice.value ? '正在保存照片' : '正在与小暖分享这张照片';
  photoError.value = '';
  followLatest.value = true;
  pendingInput = { text, ids: messages.value.map(message => String(message.id)), ...(photo ? { photo: true } : {}), firstMode };
  saveDraft();
  let submissionError;
  try {
    if (photo && status.value === 'awaiting_photo') await workflow.uploadInterviewPhoto(sessionId.value, photo, text, { firstTurn: true });
    else if (photo) await workflow.uploadInterviewPhoto(sessionId.value, photo, text);
    else await workflow.submitText(sessionId.value, text);
  }
  catch (cause) { submissionError = cause; authRequired.value = cause.status === 401; }
  if (!current(version)) { if (alive) needsRefresh.value = true; return; }
  // A failed response can still have saved the input. Read before offering
  // another send, and use /retry when the saved turn needs an AI reply.
  needsRefresh.value = true;
  try { await sync(version); }
  catch (cause) {
    if (current(version)) {
      authRequired.value = authRequired.value || cause.status === 401;
      error.value = authRequired.value ? (photo ? '登录状态已失效，请重新登录后核对图片。' : '登录状态已失效，文字已保留。')
        : photo ? '暂时无法确认图片是否已发送，请先重新读取记录。' : '暂时无法确认保存结果，文字已保留，请先重新读取记录。';
    }
    return;
  }
  if (!current(version)) return;
  if (submissionError || pendingInput) {
    error.value = pendingReply.value ? `${photo ? '图片' : '文字'}已收到，回复尚未完成，请重试回复。`
      : pendingInput ? photo ? (submissionError?.message || '尚未确认图片已保存，请核对记录后再发送。') : '尚未确认这段文字已保存，请核对记录后再发送。' : '';
    if (pendingReply.value && !pendingInput && submissionError?.code === 'MODEL_ACCOUNT_UNAVAILABLE') {
      error.value = `${photo ? '图片' : '文字'}已收到并保存。${submissionError.message}`;
    }
  }
  saveDraft();
}
function returnToAcceptedFinish() {
  if (!acceptedFinish || !alive || !pageVisible.value || authChanged.value
      || acceptedFinish.owner !== owner || owner !== getAuthToken()
      || acceptedFinish.sessionId !== sessionId.value) return false;
  if (!acceptedFinish.navigated) {
    acceptedFinish.navigated = true;
    navigate(acceptedFinish.url);
  }
  return true;
}
async function finish({ callSaved = false } = {}) {
  if (!canFinish.value) return;
  endingCall.value = !textMode.value;
  return exclusive(async version => {
    error.value = '';
    if (textMode.value) {
      paused.value = true; saveDraft();
    } else if (!callSaved) {
      if (!(await pause({ refreshSession: false })) || !current(version)) return;
      await sync(version);
    }
    if (!current(version) || pendingReply.value || savePending.value || needsRefresh.value) return;
    const finishingSessionId = sessionId.value;
    const finishingOwner = owner;
    const result = await workflow.startBackgroundFinish(finishingSessionId);
    // A visibility change cannot undo an accepted task. Retain its destination
    // for the same account/session so returning never waits on the graph lock.
    if (!alive || authChanged.value || owner !== finishingOwner || owner !== getAuthToken()
        || sessionId.value !== finishingSessionId) return;
    if (String(result?.session_id) !== finishingSessionId || !['running', 'completed', ARCHIVED_WITHOUT_STORY].includes(result?.status)) {
      throw new Error(result?.error || (result?.status === 'conflict'
        ? '原故事已有更新，讲述已保留，请返回故事查看后重试。'
        : '尚未开始整理，讲述已保留，请重试。'));
    }
    acceptedFinish = { owner: finishingOwner, sessionId: finishingSessionId, navigated: false,
      url: isArchivedInterview(result) ? home.value : finishingHomeUrl(finishingSessionId, {
        chapterId: result.selected_topic?.chapter_id || topic.value?.chapter_id || chapterId || undefined,
        storyId: targetStoryId.value || undefined,
      }) };
    returnToAcceptedFinish();
  }).finally(() => {
    endingCall.value = false;
    if (showTextChat.value && !acceptedFinish && !needsRefresh.value && !savePending.value && !pendingReply.value) paused.value = false;
  });
}
function endCall(retrying = false) {
  if (!canEndCall.value || callSummary.value?.open) return;
  if (connectingCall.value) {
    // Cancelling connection also invalidates late permission/session responses.
    generation++;
    void pause({ unload: true });
    navigate(back.value);
    return;
  }
  endingCall.value = true;
  callSummaryError.value = '';
  callSummary.value?.showModal();
  callSave = exclusive(async version => {
    error.value = '';
    try {
      const stopped = await pause({ refreshSession: false });
      if (!current(version)) return false;
      const stopMessage = error.value;
      needsRefresh.value = true;
      const session = await sync(version);
      if (!current(version)) return false;
      if (session.voice_active) throw new Error('通话正在结束，请稍后重试。');
      if (savePending.value || (retrying && pendingReply.value)) {
        await retryPending(version);
      } else if (!stopped) {
        throw new Error(stopMessage || '语音连接已中断，请重新读取访谈记录。');
      }
      if (!current(version)) return false;
      if (savePending.value) throw new Error('讲述仍在等待保存，请重试。');
      if (pendingReply.value) throw new Error('上一轮回复尚未完成，请重试。');
      error.value = '';
      return true;
    } catch (cause) {
      if (current(version)) {
        callSummaryError.value = cause.message || '讲述记录暂时无法读取，请重试。';
        error.value = callSummaryError.value;
        authRequired.value = cause.status === 401;
      }
      return false;
    }
  }).finally(() => { endingCall.value = false; });
  return callSave;
}
function retryEndCall() {
  callSummaryError.value = '';
  callSummary.value?.close();
  void endCall(true);
}
function closeCallSummary() {
  callSummary.value?.close();
  if (alive && pageVisible.value && !authChanged.value) endCallButton.value?.focus();
}
async function generateBiography() {
  if (!canGenerateSummary.value || !callSummary.value?.open) return;
  const version = generation;
  generatingBiography.value = true;
  try {
    if (!(await callSave) || !current(version) || !callSummary.value?.open || !canFinish.value) return;
    closeCallSummary();
    await finish({ callSaved: true });
  } finally { generatingBiography.value = false; }
}
function addNarration() {
  closeCallSummary();
  return begin('voice');
}
function chatLater() {
  if (!callSummary.value?.open || busy.value || voiceSettling.value || !current(generation)) return;
  saveDraft();
  closeCallSummary();
  navigate(back.value);
}
function resultUrl() {
  return status.value === 'completed' && completedStoryId
    ? storyUrl(completedStoryId, { sessionId: sessionId.value })
    : organizingUrl(sessionId.value, { storyId: targetStoryId.value || undefined });
}
function changedIdentity() {
  clearPhoto(); photoPickerContext = null;
  acceptedFinish = null;
  callSummary.value?.close();
  void voice.stop({ unload: true });
  generation++; authChanged.value = true; authRequired.value = false; paused.value = true;
  messages.value = []; topic.value = null; chapterTitle.value = ''; sessionId.value = '';
  targetStoryId.value = ''; targetStoryTitle.value = '';
  draft.value = ''; pendingInput = null; status.value = ''; completedStoryId = '';
  sessionLoaded.value = false; nextNode.value = null; interviewScope.value = null;
  document.title = '慢记 · 讲述';
  error.value = '登录状态已变化，请返回首页重新打开讲述。';
}
function hide() { callSummary.value?.close(); pageVisible.value = false; generation++; void pause({ unload: true }); if (sessionId.value) needsRefresh.value = true; }
function show() {
  pageVisible.value = true;
  if (returnToAcceptedFinish()) return;
  // Reconcile the stopped call when returning; reopening the microphone needs a click.
  void voice.stop().then(() => {
    if (!alive || !pageVisible.value || busy.value || authChanged.value) return;
    if (returnToAcceptedFinish()) return;
    if (sessionId.value) void refresh();
    else void load();
  });
}
function visibility() { document.hidden ? hide() : show(); }
onMounted(() => {
  updateTextViewport();
  window.addEventListener('resize', updateTextViewport);
  window.visualViewport?.addEventListener('resize', updateTextViewport);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', show);
  window.addEventListener('manji:auth-changed', changedIdentity);
  if (invalid.value) loading.value = false;
  else void load();
});
onBeforeUnmount(() => {
  saveDraft(); alive = false; generation++;
  clearPhoto(); photoPickerContext = null;
  window.removeEventListener('resize', updateTextViewport);
  textResizeObserver?.disconnect();
  window.visualViewport?.removeEventListener('resize', updateTextViewport);
  acceptedFinish = null;
  voice.dispose();
  document.removeEventListener('visibilitychange', visibility);
  window.removeEventListener('pagehide', hide);
  window.removeEventListener('pageshow', show);
  window.removeEventListener('manji:auth-changed', changedIdentity);
});
</script>

<template>
  <main class="prototype-interview" :class="{ 'is-call-screen': showVoice, 'is-text-screen': showTextChat, 'is-text-compact': showTextChat && textViewportHeight < 520 }"
    :style="showTextChat && textViewportHeight ? { '--connected-text-height': `${textViewportHeight}px` } : undefined" data-testid="connected-interview-page">
    <header v-if="!previewingPhoto" class="prototype-interview-header">
      <PageBack class="prototype-interview-back" :href="back" :aria-label="backLabel" @click="pause({ unload: true })">{{ showTextChat ? '返回' : backLabel }}</PageBack>
      <template v-if="showTextChat">
        <h1>{{ title }}</h1>
        <button type="button" class="connected-text-finish" :disabled="!canFinish" data-testid="finish-interview" @click="finish">结束并整理</button>
      </template>
      <span v-else-if="archived" class="prototype-interview-label">访谈记录</span>
      <span v-else-if="!showVoice && !showEntryChoice && !isGlobal" class="prototype-interview-label">{{ targetStoryId ? '补充故事' : entryPreview ? '章节访谈' : textMode ? '文字讲述' : '语音讲述' }}</span>
    </header>
    <section v-if="invalid || authChanged" class="prototype-interview-unavailable">
      <h1>{{ authChanged ? '请重新打开这段讲述' : '这个访谈入口暂时无法打开' }}</h1>
      <p v-if="error" role="alert">{{ error }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a></p><a :href="back">{{ backLabel }}</a>
    </section>
    <template v-else-if="pageVisible">
      <section v-if="previewingPhoto || status === 'awaiting_photo'" class="photo-interview" aria-label="从照片开始讲述">
        <template v-if="!selectedPhoto">
          <p class="prototype-topic-note-hint">这段讲述还没收到照片，请重新选择。</p>
          <div class="connected-interview-entry-actions">
            <InterviewChoice mode="photo" data-testid="start-photo-interview" :disabled="photoBusy || needsCallRecovery" @click="choosePhoto">上传照片讲述</InterviewChoice>
          </div>
        </template>
        <PhotoInterviewStart v-else v-model="draft" :preview-url="photoPreview" :progress="photoProgress" :disabled="photoBusy || needsCallRecovery"
          @choose="choosePhoto" @cancel="cancelPhotoStart" @write="error = ''" @start="begin" />
        <PhotoProgress v-if="checkingPhoto">正在读取照片</PhotoProgress>
        <p v-if="photoError || error" class="prototype-interview-error" role="alert">{{ photoError || error }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a></p>
        <button v-if="needsCallRecovery" type="button" class="prototype-interview-action" :disabled="busy"
          @click="needsRefresh ? refresh() : retry()">{{ callRetryLabel }}</button>
      </section>
      <section v-else-if="showEntryChoice" :class="openedFromChapter ? 'prototype-interview-topic' : 'connected-interview-choice'"
        :aria-label="entryPreview ? '章节访谈暂未开放' : '选择讲述方式'" :aria-busy="loading || busy" data-testid="interview-entry-choice">
        <h1 v-if="openedFromChapter" class="chapter-entry-title">直接和小暖讲述您的经历</h1>
        <div v-else class="connected-interview-choice-copy">
          <template v-if="openedFromStory">
            <h1>{{ targetStoryTitle ? `补充《${targetStoryTitle}》` : '继续补充' }}</h1>
            <p>选一种方式继续讲，整理后会更新这篇故事。</p>
          </template>
          <template v-else>
            <h1>{{ title }}</h1>
            <p v-if="!entryPreview">{{ entryDescription }}</p>
          </template>
        </div>
        <div class="connected-interview-entry-actions">
          <InterviewChoice v-for="entry in availableEntryModes" :key="entry.mode" :mode="entry.mode"
            :disabled="entryPreview || photoBusy || ((openedFromStory || entry.mode === 'photo') && !topic)"
            :data-testid="`start-${entry.mode}-interview`" @click="entry.mode === 'photo' ? choosePhoto() : begin(entry.mode)">
            {{ openedFromStory || openedFromChapter || photoEntry ? entry.label : entry.interviewLabel }}
          </InterviewChoice>
        </div>
        <p v-if="photoError" class="prototype-interview-error" role="alert">{{ photoError }}</p>
        <div v-if="error" class="connected-interview-choice-error">
          <p class="prototype-interview-error" role="alert">{{ error }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a></p>
          <button v-if="openedFromStory || !sessionId" class="prototype-interview-secondary" type="button" :disabled="busy" @click="load">{{ openedFromStory ? '重新读取故事' : topicId ? '重新读取话题' : '重新读取章节' }}</button>
        </div>
      </section>
      <template v-else-if="showTextChat">
        <p v-if="targetStoryId" class="connected-text-target" data-testid="supplement-target">补充《{{ targetStoryTitle || title }}》，整理后会更新这篇故事。</p>
        <section ref="textMessages" class="connected-text-messages" aria-label="与小暖的对话" @scroll="trackTextScroll" @load.capture="scrollTextToLatest()">
          <p v-if="loading" class="connected-text-status" role="status">正在读取讲述…</p>
          <article v-for="message in messages" :key="message.id" class="connected-text-message" :class="message.role === 'user' ? 'is-user' : 'is-assistant'" :aria-label="message.role === 'user' ? '我' : '小暖'" data-testid="message">
            <p v-if="message.role === 'assistant'" class="connected-text-sender">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/></svg>
              小暖
            </p>
            <div class="connected-text-bubble">
              <ConnectedInterviewPhoto v-for="(mediaId, index) in message.image_ids || []" :key="mediaId" :session-id="sessionId" :media-id="mediaId" :index="index" zoomable />
              <p v-if="message.content">{{ message.content }}</p>
            </div>
            <span v-if="message.role === 'user' && savePending" class="connected-text-saved">等待保存确认</span>
          </article>
          <PhotoProgress v-if="photoProgress && selectedPhoto">{{ photoProgress }}</PhotoProgress>
          <p v-else-if="busy && sessionId" class="connected-text-status" role="status">小暖正在回复，请稍候…</p>
        </section>
        <button v-if="!followLatest" type="button" class="connected-text-latest" @click="scrollTextToLatest(true)">回到最新对话</button>
        <footer class="connected-text-composer">
          <p v-if="photoError" class="connected-text-error" role="alert">{{ photoError }}</p>
          <p v-if="checkingPhoto" class="connected-text-status" role="status">正在读取照片…</p>
          <p v-if="error" class="connected-text-error" role="alert">{{ error }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a></p>
          <button v-if="pendingReply || savePending" type="button" class="connected-text-retry" :disabled="busy || loading" data-testid="retry-reply" @click="retry">{{ savePending ? '重试保存' : '重试回复' }}</button>
          <button v-else-if="needsRefresh" type="button" class="connected-text-retry" :disabled="busy || loading" data-testid="refresh-interview" @click="refresh">重新读取记录</button>
          <button v-else-if="paused && !busy && !loading" type="button" class="connected-text-retry" data-testid="start-text-interview" @click="begin('text')">{{ sessionId ? '继续写' : '重新开始文字讲述' }}</button>
          <SelectedInterviewPhoto v-if="selectedPhoto" :file="selectedPhoto" :preview-url="photoPreview"
            :disabled="busy || needsRefresh || savePending || pendingReply" @remove="removePhoto">
            <button type="button" class="photo-replace" :disabled="!canChoosePhoto" data-testid="upload-photo" @click="choosePhoto">换一张</button>
          </SelectedInterviewPhoto>
          <textarea id="connected-answer" v-model="draft" :disabled="busy || loading || paused || pendingReply || savePending || needsRefresh" rows="2" aria-label="写下您的回忆" placeholder="写下您的回忆…"></textarea>
          <div class="connected-text-tools">
            <button v-if="!selectedPhoto" type="button" class="connected-text-upload" :disabled="!canChoosePhoto" data-testid="upload-photo" @click="choosePhoto">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8M16 5h6m-3-3v6M5 21l9-9a2 2 0 0 1 3 0l4 4"/><circle cx="8.5" cy="8.5" r="1.5"/></svg>
              加照片
            </button>
            <button type="button" class="connected-text-send" :disabled="!canSend" data-testid="send-answer" @click="send">
              {{ busy && !photoProgress ? '发送中…' : '发送' }}
              <svg v-if="!busy" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7"/></svg>
            </button>
          </div>
          <p v-if="hasNarration && !hasWrittenNarration && !selectedPhoto && !busy" class="connected-text-status">再补充一段文字回忆，就可以结束并整理。</p>
        </footer>
      </template>
      <template v-else>
        <section v-if="!showVoice" class="prototype-interview-topic">
          <p v-if="chapterTitle && topic" class="prototype-interview-chapter">{{ chapterTitle }}</p>
          <h1>{{ title }}</h1>
          <p v-if="!archived && targetStoryId" class="prototype-interview-description" data-testid="supplement-target">补充《{{ targetStoryTitle || title }}》，整理后会更新这篇故事。</p>
          <p v-else-if="isGlobal && !sessionId" class="prototype-interview-description">想起点什么随时可以从这里开始，不用再回去找讲述的章节。如果有上次没有讲完的经历，我会提醒您具体讲到哪里了。</p>
          <p v-else-if="!sessionId && topic?.description" class="prototype-interview-description">{{ topic.description }}</p>
        </section>
        <section v-if="showVoice" class="prototype-interview-voice connected-voice" aria-label="语音访谈" data-testid="voice-call">
          <div class="connected-call-identity">
            <h1>小暖</h1>
            <p class="connected-call-status" role="status">
              <svg v-if="ringState === 'listening'" viewBox="0 0 24 24" aria-hidden="true">
                <rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4"/>
              </svg>
              <svg v-else-if="ringState === 'speaking'" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M11 4 5.5 9H2v6h3.5l5.5 5zM15.5 8a6 6 0 0 1 0 8M19 5a10 10 0 0 1 0 14"/>
              </svg>
              {{ callStatus }}
            </p>
          </div>
          <VoiceRing live :state="ringState" :level="voiceLevel">
            <ConnectedInterviewPhoto v-if="callPhotoId" :session-id="sessionId" :media-id="callPhotoId" in-ring />
          </VoiceRing>
          <div class="connected-call-caption" aria-live="polite" aria-atomic="true" data-testid="call-subtitle">
            <p v-if="pausedPhotoId">照片已保存，点「继续」接着讲。</p>
            <p v-else-if="voicePhase === 'connecting' && status === 'voice_photo_saved'">小暖正在细看这张照片</p>
            <p v-else-if="pausedPhotoReply || voiceCaption">{{ pausedPhotoReply || voiceCaption }}</p>
          </div>
        </section>
        <div v-else class="prototype-interview-voice is-topic-library">
          <p v-if="loading" role="status">正在读取讲述…</p>
          <div v-for="message in messages" :key="message.id" class="prototype-interview-caption" data-testid="message">
            <span>{{ message.role === 'user' ? '我' : '小暖' }}</span>
            <template v-if="archived">
              <ConnectedInterviewPhoto v-for="(mediaId, index) in message.image_ids || []" :key="mediaId" :session-id="sessionId" :media-id="mediaId" :index="index" zoomable />
            </template>
            <p style="white-space: pre-wrap">{{ message.content }}</p>
          </div>
          <div v-if="sessionId && (!finished || legacyReadOnly)" class="prototype-topic-note">
            <label for="connected-answer">这段回忆</label>
            <textarea id="connected-answer" v-model="draft" :readonly="legacyReadOnly" :disabled="!legacyReadOnly && (busy || paused || pendingReply || savePending || needsRefresh)" rows="5" placeholder="想到哪里，就写到哪里…"></textarea>
            <button v-if="!legacyReadOnly" class="prototype-interview-secondary" type="button" :disabled="!canSend" data-testid="send-answer" @click="send">{{ busy ? '正在保存…' : '发送这段文字' }}</button>
            <p v-if="legacyReadOnly" class="prototype-topic-note-hint">原讲述和草稿已保留，可以阅读和复制。</p>
            <p v-else-if="paused" class="prototype-topic-note-hint">已暂停，记录和草稿会保留。</p>
          </div>
        </div>
        <footer v-if="showVoice" class="prototype-interview-actions connected-call-actions">
          <p v-if="photoError" class="prototype-interview-error" role="alert">{{ photoError }}</p>
          <p v-if="checkingPhoto" role="status">正在读取照片…</p>
          <p v-if="error" class="prototype-interview-error" role="alert">{{ error }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a></p>
          <template v-if="selectedPhoto">
            <SelectedInterviewPhoto :file="selectedPhoto" :preview-url="photoPreview"
              :disabled="busy || needsRefresh || savePending || pendingReply" @remove="removePhoto" />
            <PhotoProgress v-if="photoProgress">{{ photoProgress }}</PhotoProgress>
            <button v-show="!photoProgress" class="prototype-interview-action" type="button" :disabled="!canSend" data-testid="send-answer" @click="send">{{ busy ? '请稍候…' : '发送图片' }}</button>
          </template>
          <div class="connected-call-controls" :class="{ 'has-photo-control': pausedCall }">
            <button class="connected-call-control is-pause" type="button" :disabled="busy || loading || voiceSettling || checkingPhoto || (!!selectedPhoto && !needsCallRecovery)"
              :data-testid="needsRefresh ? 'refresh-interview' : pendingReply || savePending ? 'retry-reply' : paused ? 'start-interview' : 'pause-interview'"
              @click="needsRefresh ? refresh() : pendingReply || savePending ? retry() : paused ? begin() : pause()">
              <span class="connected-call-button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path v-if="showCallRetry" d="M20 7v5h-5M20 12a8 8 0 1 0-2 5"/>
                <path v-else-if="paused && !connectingCall" d="m9 5 10 7-10 7Z"/>
                <path v-else d="M9 5v14M15 5v14"/>
              </svg></span>
              <span>{{ needsCallRecovery ? callRetryLabel : showCallRetry ? '重试' : paused && !connectingCall ? '继续' : '暂停' }}</span>
            </button>
            <button v-if="pausedCall" class="connected-call-control" type="button" :disabled="!canChoosePhoto" data-testid="upload-photo" @click="choosePhoto">
              <span class="connected-call-button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m4 17 5-5 4 4 3-3 5 5"/>
              </svg></span>
              <span>上传图片</span>
            </button>
            <button ref="endCallButton" class="connected-call-control is-end" type="button" :disabled="!canEndCall" data-testid="finish-interview" @click="endCall()">
              <span class="connected-call-button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13c5-5 13-5 18 0v4h-5v-4a12 12 0 0 0-8 0v4H3Z"/></svg></span>
              <span>{{ endingCall ? '保存中' : connectingCall ? '取消' : '结束' }}</span>
            </button>
          </div>
        </footer>
        <footer v-else class="prototype-interview-actions">
          <p v-if="error" class="prototype-interview-error" role="alert">{{ error }} <a v-if="authRequired" :href="loginUrl()">重新登录后继续</a></p>
          <p v-if="photoError" class="prototype-interview-error" role="alert">{{ photoError }}</p>
          <template v-if="entryPreview">
            <div class="connected-interview-entry-actions">
              <InterviewChoice v-for="entry in entryModes" :key="entry.mode" :mode="entry.mode" disabled :data-testid="`start-${entry.mode}-interview`" aria-describedby="interview-entry-status">{{ entry.label }}</InterviewChoice>
            </div>
            <p id="interview-entry-status" class="prototype-topic-note-hint">暂未开放</p>
          </template>
          <template v-else-if="legacyReadOnly">
            <p class="prototype-topic-note-hint">这段旧讲述没有所属话题，原内容仍然保留。</p>
            <a class="prototype-interview-action" :href="home" data-testid="legacy-select-topic">选话题开始新访谈</a>
          </template>
          <a v-else-if="archived" class="prototype-interview-action" :href="historyUrl(sessionId)" data-testid="interview-result">查看访谈记录</a>
          <a v-else-if="finished" class="prototype-interview-action" :href="resultUrl()" data-testid="interview-result">{{ status === 'completed' ? '查看故事' : '继续整理' }}</a>
          <template v-else>
            <button v-if="pendingReply || savePending" class="prototype-interview-action" type="button" :disabled="busy || loading" data-testid="retry-reply" @click="retry">{{ savePending ? '重试保存' : '重试回复' }}</button>
            <button v-else-if="needsRefresh" class="prototype-interview-action" type="button" :disabled="busy || loading" data-testid="refresh-interview" @click="refresh">重新读取记录</button>
            <div v-else-if="paused" class="connected-interview-entry-actions">
              <InterviewChoice v-for="entry in availableEntryModes" :key="entry.mode" :mode="entry.mode" :disabled="photoBusy"
                :data-testid="`start-${entry.mode}-interview`" @click="entry.mode === 'photo' ? choosePhoto() : begin(entry.mode)">{{ entry.label }}</InterviewChoice>
            </div>
            <button v-else class="prototype-interview-action" type="button" :disabled="busy" data-testid="pause-interview" @click="pause">暂停</button>
            <button v-if="sessionId" class="prototype-interview-secondary" type="button" :disabled="!canFinish" data-testid="finish-interview" @click="finish">结束并整理</button>
            <p v-if="draft.trim()" class="prototype-topic-note-hint">发送这段文字后，就可以结束并整理。</p>
            <p v-else-if="sessionId" class="prototype-topic-note-hint">有回忆可写时，小暖会整理成故事并更新传记。也可以先暂停，之后继续聊。</p>
          </template>
          <button v-if="!sessionId && error && !isGlobal" class="prototype-interview-secondary" type="button" :disabled="busy" @click="load">{{ targetStoryId ? '重新读取故事' : topicId ? '重新读取话题' : '重新读取章节' }}</button>
        </footer>
      </template>
    </template>
    <input v-if="!archived" ref="photoInput" type="file" accept="image/*,.heic,.heif" hidden
      aria-label="选择讲述图片" data-testid="photo-input" @change="selectPhoto">
  </main>
  <dialog v-if="showVoice" ref="callSummary" class="connected-call-summary" aria-labelledby="call-summary-title" aria-describedby="call-summary-description"
    data-testid="call-summary" @cancel.prevent="closeCallSummary" @click.self="closeCallSummary">
    <button class="connected-call-summary-close" type="button" aria-label="关闭，留在讲述页" data-testid="close-call-summary" @click="closeCallSummary">×</button>
    <p class="connected-call-summary-status">通话已结束</p>
    <h2 id="call-summary-title">要把这次讲述整理成传记吗？</h2>
    <div id="call-summary-description" :role="callSummaryError ? 'alert' : 'status'">
      <template v-if="callSummaryError">{{ callSummaryError }}</template>
      <template v-else-if="endingCall">正在核对本次讲述…</template>
      <template v-else-if="draft.trim()">还有一段文字草稿未发送，发送后就能生成传记。也可以先保留，下次继续。</template>
      <template v-else-if="!hasNarration">这次还没有保存的讲述。您可以补充一句，再生成传记。</template>
      <template v-else-if="!hasWrittenNarration">图片已保存。再讲几句照片里的回忆，就可以整理成传记。</template>
      <template v-else>讲述已保存，小暖可以帮您整理成故事，写进传记里。也可以先放一放，下次继续聊。</template>
    </div>
    <div class="connected-call-summary-actions">
      <button class="prototype-interview-action" type="button" :disabled="!canGenerateSummary" data-testid="generate-biography" @click="generateBiography">{{ generatingBiography ? '正在准备生成…' : '生成传记' }}</button>
      <button v-if="callSummaryError" class="prototype-interview-secondary" type="button" data-testid="retry-end-call" @click="retryEndCall">{{ callRetryLabel }}</button>
      <button v-else-if="!endingCall && !draft.trim() && !hasWrittenNarration" class="prototype-interview-secondary" type="button" data-testid="add-narration" @click="addNarration">补充一句</button>
      <button class="prototype-interview-secondary" type="button" :disabled="busy" data-testid="chat-later" autofocus @click="chatLater">下次再说</button>
    </div>
  </dialog>
</template>

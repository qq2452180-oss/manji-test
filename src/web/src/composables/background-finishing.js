import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { getAuthToken } from '../lib/api.js';
import { ARCHIVED_WITHOUT_STORY } from '../lib/interview-archive.js';
import { ensureIdentity, getBackgroundFinish, normalizeId, startBackgroundFinish } from '../lib/workflow-api.js';

const finishedStates = new Set(['completed', ARCHIVED_WITHOUT_STORY]);
const states = new Set(['running', 'failed', 'conflict', 'idle', ...finishedStates]);
const storagePrefix = 'manji.background-finishes.v1.';

export function useBackgroundFinishing({ sessionId = '', onCompleted = () => {} } = {}) {
  const jobs = ref([]);
  const notices = computed(() => jobs.value.filter(job => job.status !== 'loading' && job.status !== 'completed'));
  const completedGlobal = computed(() => jobs.value.find(job => job.status === 'completed' && !job.selected_topic && job.story_id));
  let alive = true, version = 0, owner = getAuthToken(), storageKey = '', timer;
  let initialSession = sessionId;
  const flights = new Set();
  const completed = new Set();
  const valid = epoch => alive && epoch === version && owner === getAuthToken();
  const stop = () => window.clearTimeout(timer);
  function stored() {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || '[]');
      return Array.isArray(value) ? value.filter(id => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))) : [];
    } catch (_) { return []; }
  }
  function remember(id, remove = false) {
    if (!storageKey || owner !== getAuthToken()) return;
    try {
      const ids = new Set(stored());
      remove ? ids.delete(id) : ids.add(id);
      if (ids.size) localStorage.setItem(storageKey, JSON.stringify([...ids]));
      else localStorage.removeItem(storageKey);
    } catch (_) { /* Server-side work continues even when browser storage is unavailable. */ }
  }
  function update(id, value) {
    const index = jobs.value.findIndex(job => job.session_id === id);
    if (index < 0) jobs.value.push({ session_id: id, ...value });
    else jobs.value[index] = { ...jobs.value[index], ...value };
  }
  function schedule() {
    stop();
    if (!alive || document.hidden || !jobs.value.some(job => job.status === 'running')) return;
    timer = window.setTimeout(() => {
      for (const job of jobs.value.filter(item => item.status === 'running')) void check(job.session_id);
    }, 3000);
  }
  async function accept(id, value, epoch) {
    if (!value || String(value.session_id) !== id || !states.has(value.status)) throw new Error('暂时无法确认故事状态，请重试查看。');
    if (!valid(epoch)) return;
    update(id, { ...value, session_id: id, busy: false, authRequired: false });
    if (finishedStates.has(value.status)) {
      remember(id, true);
      if (!completed.has(id)) {
        completed.add(id);
        await onCompleted(value);
      }
    }
  }
  async function check(id) {
    if (!alive || document.hidden || flights.has(id) || owner !== getAuthToken()) return;
    const epoch = version;
    flights.add(id);
    try { await accept(id, await getBackgroundFinish(id), epoch); }
    catch (cause) {
      if (valid(epoch)) update(id, { status: 'unavailable', busy: false, error: cause.message || '故事状态暂时无法读取。', authRequired: cause.status === 401 });
    } finally {
      if (valid(epoch)) { flights.delete(id); schedule(); }
    }
  }
  function track(value) {
    let id;
    try { id = normalizeId(value); } catch (_) { return; }
    if (!alive || !owner || owner !== getAuthToken() || jobs.value.some(job => job.session_id === id)) return;
    update(id, { status: 'loading', busy: false });
    remember(id);
    void check(id);
  }
  function observeHome(home) {
    for (const item of home.topic_progress || []) {
      if (item.status === 'organizing' && item.session_id) track(item.session_id);
    }
    if (home.unfinished_interview?.needs_processing) track(home.unfinished_interview.session_id);
  }
  function isFinishing(value) {
    return jobs.value.some(job => job.session_id === String(value) && ['loading', 'running'].includes(job.status));
  }
  async function retry(job) {
    const id = job.session_id;
    if (!alive || document.hidden || job.busy || flights.has(id) || owner !== getAuthToken()) return;
    if (job.status === 'unavailable') { update(id, { busy: true }); return check(id); }
    if (!['failed', 'conflict', 'idle'].includes(job.status)) return;
    const epoch = version;
    flights.add(id); update(id, { busy: true });
    try {
      const value = await startBackgroundFinish(id, job.status === 'conflict' ? { rebase: true } : undefined);
      await accept(id, value, epoch);
    } catch (cause) {
      if (valid(epoch)) update(id, { status: cause.code === 'STORY_VERSION_CONFLICT' ? 'conflict' : 'failed', busy: false,
        error: cause.message || '暂时无法重新整理，讲述仍然保留。', authRequired: cause.status === 401 });
    } finally {
      if (valid(epoch)) { flights.delete(id); schedule(); }
    }
  }
  async function initialize() {
    const epoch = version;
    if (!owner) return;
    try {
      const identity = await ensureIdentity();
      if (!valid(epoch)) return;
      storageKey = storagePrefix + normalizeId(identity.user_id);
      const ids = stored();
      for (const job of jobs.value) remember(job.session_id, finishedStates.has(job.status));
      for (const id of ids) track(id);
    } catch (_) { /* The page's existing identity/read error remains authoritative. */ }
    if (valid(epoch) && initialSession) { track(initialSession); initialSession = ''; }
  }
  function identityChanged() {
    stop(); version++; owner = getAuthToken(); storageKey = ''; initialSession = '';
    jobs.value = []; flights.clear(); completed.clear();
    void initialize();
  }
  function visibility() {
    stop();
    if (document.hidden) return;
    for (const job of jobs.value.filter(item => item.status === 'running' || item.status === 'loading')) void check(job.session_id);
    if (storageKey) for (const id of stored()) track(id);
  }
  function storageChanged(event) { if (event.key === storageKey && storageKey) for (const id of stored()) track(id); }
  onMounted(() => {
    void initialize();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', visibility);
    window.addEventListener('manji:auth-changed', identityChanged);
    window.addEventListener('storage', storageChanged);
  });
  onBeforeUnmount(() => {
    alive = false; version++; stop();
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pageshow', visibility);
    window.removeEventListener('manji:auth-changed', identityChanged);
    window.removeEventListener('storage', storageChanged);
  });
  return { notices, completedGlobal, observeHome, isFinishing, track, retry };
}

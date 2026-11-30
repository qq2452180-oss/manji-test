<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import WorkflowNav from '../components/WorkflowNav.vue';
import ProfileIcon from '../components/ProfileIcon.vue';
import PageBack from '../components/PageBack.vue';
import { getCurrentUser, logout } from '../lib/api.js';
import { getCatalog } from '../lib/workflow-api.js';
import { useWorkflowRead } from '../composables/workflow-read.js';
import { homeUrl, loginUrl } from '../lib/workflow-navigation.js';
import { FONT_SIZE_OPTIONS, getFontSize, setFontSize, subscribeFontSize } from '../lib/font-size.js';
import '../styles/prototype-library.css';
import '../styles/connected-profile.css';

const family = location.pathname.endsWith('/preview.html');
const { data: user, loading, error, anonymous, authRequired, refresh } = useWorkflowRead(() => family ? null : getCurrentUser({ redirectOnUnauthorized: false, preserveAuthOnUnauthorized: true }));
const member = computed(() => user.value?.is_guest === false && !authRequired.value && !anonymous.value);
const titles = { home: '我的', information: '个人信息', help: '使用帮助', about: '关于慢记' };
function locationView() { const key = location.hash.slice(1); return Object.hasOwn(titles, key) ? key : 'home'; }
const view = ref(locationView()), heading = ref(null);
const profile = ref(null), profileLoading = ref(false), profileError = ref(''), profileAuthRequired = ref(false);
const fontSize = ref(getFontSize()), fontStatus = ref(''), fontSaved = ref(true);
const currentFontLabel = computed(() => FONT_SIZE_OPTIONS.find(option => option.value === fontSize.value)?.label || '标准');
const profileSummary = computed(() => {
  if (profileLoading.value) return '正在读取主人公资料…';
  if (profileError.value) return '资料暂时无法读取，点击查看';
  const parts = [profile.value?.birth_decade ? `${profile.value.birth_decade} 后` : '',
    ({ male: '男', female: '女' })[profile.value?.gender] || '', profile.value?.occupation || ''].filter(Boolean);
  return parts.length ? `主人公：${parts.join(' · ')}` : '主人公资料尚未填写';
});
const genderLabel = computed(() => ({ male: '男', female: '女' })[profile.value?.gender] || '未填写');
const signOutDialog = ref(null), signOutTrigger = ref(null), signingOut = ref(false), signOutError = ref('');
let alive = true, profileVersion = 0, signOutVersion = 0, returnTarget = null, unsubscribeFont = () => {};

async function loadProfile() {
  if (!member.value || family) return;
  const version = ++profileVersion;
  profileLoading.value = true; profileError.value = ''; profileAuthRequired.value = false;
  try {
    const result = await getCatalog();
    if (alive && version === profileVersion) profile.value = result;
  } catch (cause) {
    if (alive && version === profileVersion) {
      profile.value = null;
      profileError.value = cause.message || '资料暂时无法读取，请重试。';
      profileAuthRequired.value = cause.status === 401;
    }
  } finally { if (alive && version === profileVersion) profileLoading.value = false; }
}
watch(user, () => {
  ++profileVersion;
  profile.value = null; profileError.value = ''; profileLoading.value = false; profileAuthRequired.value = false;
  if (member.value && !family) void loadProfile();
});

async function showView(next, event) {
  if (!Object.hasOwn(titles, next)) return;
  if (next !== 'home') returnTarget = event?.currentTarget?.dataset.testid || null;
  view.value = next;
  const url = location.pathname + location.search + (next === 'home' ? '' : `#${next}`);
  if (next === 'home' && history.state?.manjiProfileDetail) history.back();
  else if (next === 'home') history.replaceState(null, '', url);
  else history.pushState({ manjiProfileDetail: true }, '', url);
  await nextTick();
  focusView();
}
function focusView() {
  const target = view.value === 'home' && returnTarget
    ? document.querySelector(`.connected-profile [data-testid="${returnTarget}"]`) : null;
  (target || heading.value)?.focus();
}
function restoreView() { view.value = locationView(); void nextTick(focusView); }
function chooseFont(value) {
  fontSaved.value = setFontSize(value);
  fontSize.value = getFontSize();
  fontStatus.value = fontSaved.value ? `已使用${currentFontLabel.value}字号` : '字号已调整，但浏览器未能保存；下次打开时可能需要重新选择。';
}
function openSignOut() { signOutError.value = ''; if (!signOutDialog.value?.open) signOutDialog.value?.showModal(); }
function closeSignOut() { if (!signingOut.value) signOutDialog.value?.close(); }
async function signOut() {
  if (signingOut.value || !member.value) return;
  const version = ++signOutVersion;
  signingOut.value = true; signOutError.value = '';
  try { await logout(); }
  catch (cause) {
    if (alive && version === signOutVersion) signOutError.value = cause.message || '暂时无法退出，请检查网络后重试。';
  } finally { if (alive && version === signOutVersion) signingOut.value = false; }
}
function identityChanged() {
  ++profileVersion; ++signOutVersion;
  profile.value = null; profileLoading.value = false; profileError.value = ''; profileAuthRequired.value = false;
  signingOut.value = false; signOutError.value = ''; signOutDialog.value?.close();
  view.value = 'home'; returnTarget = null;
  if (!family) history.replaceState(null, '', location.pathname + location.search);
}
watch(view, value => { document.title = `慢记 · ${family ? '家人' : titles[value]}`; });
onMounted(() => {
  document.title = `慢记 · ${family ? '家人' : titles[view.value]}`;
  unsubscribeFont = subscribeFontSize(value => { fontSize.value = value; fontStatus.value = ''; fontSaved.value = true; });
  window.addEventListener('popstate', restoreView);
  window.addEventListener('hashchange', restoreView);
  window.addEventListener('manji:auth-changed', identityChanged);
});
onBeforeUnmount(() => {
  alive = false; ++profileVersion; ++signOutVersion;
  unsubscribeFont();
  window.removeEventListener('popstate', restoreView);
  window.removeEventListener('hashchange', restoreView);
  window.removeEventListener('manji:auth-changed', identityChanged);
});
</script>

<template>
  <main class="prototype-library prototype-library-with-nav" :class="{ 'connected-profile': !family }" :data-testid="family ? 'connected-family-page' : 'connected-profile-page'">
    <div :class="{ 'connected-profile-content': !family }">
      <header v-if="family" class="prototype-library-header"><h1>家人</h1></header>
      <header v-else class="connected-profile-header">
        <div class="connected-profile-heading">
          <PageBack v-if="member && view !== 'home'" as="button" type="button" data-testid="profile-back" @click="showView('home')">返回我的</PageBack>
          <h1 ref="heading" tabindex="-1">{{ member ? titles[view] : '我的' }}</h1>
        </div>
        <span class="connected-profile-brand"><ProfileIcon name="clock" />慢记</span>
      </header>
      <p v-if="family" class="prototype-family-empty">家人功能后续开放</p>
      <template v-else>
        <p v-if="loading" class="connected-notice" role="status">正在读取…</p>
        <section v-else-if="authRequired" class="connected-notice connected-error" role="alert">
          <p>登录状态已失效，请登录原来的账号找回记录。</p><a :href="loginUrl()">重新登录 →</a>
        </section>
        <div v-else-if="error" class="connected-notice connected-error" role="alert">{{ error }} <button class="connected-retry" @click="refresh">重试</button></div>
        <section v-else-if="anonymous || user?.is_guest" class="connected-saved">
          <h2>{{ anonymous ? '让故事留在自己的账号里' : '请先注册或登录' }}</h2>
          <p class="connected-notice">登录后，可以找回已经讲下的故事和传记。</p><a :href="loginUrl()">手机号登录 →</a>
          <a v-if="user?.is_guest" :href="loginUrl({ register: true })">注册并保留我的故事 →</a>
        </section>
        <template v-else-if="member">
          <section v-if="view === 'home'" class="connected-profile-home" aria-label="我的设置">
            <button type="button" class="connected-profile-identity" aria-label="查看个人信息" data-testid="profile-information" @click="showView('information', $event)">
              <span class="connected-profile-avatar"><ProfileIcon name="person" /></span>
              <span class="connected-profile-identity-copy"><strong>个人信息</strong><span>{{ profileSummary }}</span></span><ProfileIcon name="next" />
            </button>
            <section class="connected-profile-font" aria-labelledby="profile-font-title">
              <div class="connected-profile-section-heading"><h2 id="profile-font-title">字体大小</h2><span>当前：{{ currentFontLabel }}</span></div>
              <p class="connected-profile-caption">选一个看着舒服的大小</p>
              <div class="connected-profile-font-options" role="group" aria-label="选择字体大小">
                <button v-for="option in FONT_SIZE_OPTIONS" :key="option.value" type="button" class="connected-profile-font-option" :data-font-size="option.value" :aria-pressed="fontSize === option.value" @click="chooseFont(option.value)">
                  <span class="connected-profile-font-example" :class="`font-example-${option.value}`" aria-hidden="true">字</span><span>{{ option.label }}</span><span class="connected-profile-font-check" aria-hidden="true"><ProfileIcon name="check" /></span>
                </button>
              </div>
              <div class="connected-profile-reading-preview"><span>阅读预览</span><p>那时候，日子过得慢。<br>一件小事，也值得好好记下。</p></div>
              <p :class="fontSaved ? 'sr-only' : 'connected-profile-caption'" role="status">{{ fontStatus }}</p>
            </section>
            <nav class="connected-profile-menu" aria-label="帮助与账号">
              <button type="button" data-testid="profile-help" @click="showView('help', $event)"><ProfileIcon name="help" /><span>使用帮助</span><ProfileIcon name="next" /></button>
              <button type="button" data-testid="profile-about" @click="showView('about', $event)"><ProfileIcon name="info" /><span>关于慢记</span><ProfileIcon name="next" /></button>
              <button ref="signOutTrigger" type="button" data-testid="profile-signout" @click="openSignOut"><ProfileIcon name="logout" /><span>退出登录</span><ProfileIcon name="next" /></button>
            </nav>
          </section>
          <section v-else-if="view === 'information'" class="connected-profile-detail" aria-label="个人信息">
            <h2>主人公资料</h2>
            <p v-if="profileLoading" class="connected-notice" role="status">正在读取主人公资料…</p>
            <div v-else-if="profileError" class="connected-notice connected-error" role="alert">
              <p>{{ profileAuthRequired ? '登录状态已失效，请重新登录后查看资料。' : profileError }}</p>
              <a v-if="profileAuthRequired" :href="loginUrl()">重新登录 →</a><button v-else type="button" class="connected-retry" data-testid="retry-profile-information" @click="loadProfile">重新读取资料</button>
            </div>
            <template v-else>
              <dl class="connected-profile-facts"><div><dt>出生年代</dt><dd>{{ profile?.birth_decade ? `${profile.birth_decade} 后` : '未填写' }}</dd></div><div><dt>性别</dt><dd>{{ genderLabel }}</dd></div><div><dt>主要职业</dt><dd>{{ profile?.occupation || '未填写' }}</dd></div></dl>
              <p class="connected-profile-caption">这里记录的是故事主人公的信息。</p>
              <a v-if="!profile?.birth_decade" class="connected-profile-primary" :href="homeUrl()">填写主人公资料</a>
            </template>
            <h2 class="connected-profile-detail-heading">登录账号</h2>
            <dl class="connected-profile-facts"><div><dt>账号状态</dt><dd>已登录</dd></div></dl>
            <button type="button" class="connected-profile-primary" @click="showView('home')">返回我的</button>
          </section>
          <section v-else-if="view === 'help'" class="connected-profile-detail" aria-label="使用帮助">
            <h2>慢慢来，一步一步说</h2>
            <div class="connected-profile-faq">
              <details open><summary>怎么开始讲故事？</summary><p>点底部的「小暖」，选择语音或文字，就可以开始讲述。</p></details>
              <details><summary>讲过的内容在哪里？</summary><p>已经整理好的故事，可以从「人生轨迹」中的对应话题或「传记」中找到。</p></details>
              <details><summary>字太小，看不清怎么办？</summary><p>回到「我的」，选择「大字」或「特大」。页面文字和故事正文会随之变大，当前浏览器会记住您的选择。</p></details>
            </div>
            <button type="button" class="connected-profile-primary" @click="showView('home')">返回我的</button>
          </section>
          <section v-else-if="view === 'about'" class="connected-profile-detail connected-profile-about" aria-label="关于慢记">
            <div class="connected-profile-about-mark" aria-hidden="true">慢</div><h2>慢记</h2><p>把平常的日子，<br>慢慢记成自己的故事。</p>
            <button type="button" class="connected-profile-primary" @click="showView('home')">返回我的</button>
          </section>
        </template>
      </template>
    </div>
  </main>
  <WorkflowNav :active="family ? 'family' : 'profile'" />
  <dialog v-if="member && !family" ref="signOutDialog" class="connected-profile-dialog" aria-labelledby="profile-signout-title" aria-describedby="profile-signout-description" data-testid="profile-signout-dialog" @cancel.prevent="closeSignOut" @click.self="closeSignOut" @close="signOutTrigger?.focus()">
    <ProfileIcon name="logout" /><h2 id="profile-signout-title">退出当前账号？</h2><p id="profile-signout-description">已保存的故事仍会保留。<br>再次登录原账号，就能继续查看。</p>
    <p v-if="signOutError" class="connected-error" role="alert">{{ signOutError }}</p>
    <button type="button" class="connected-profile-primary" :disabled="signingOut" autofocus @click="closeSignOut">继续使用</button>
    <button type="button" class="connected-profile-outline" :disabled="signingOut" data-testid="confirm-signout" @click="signOut">{{ signingOut ? '正在退出…' : '退出登录' }}</button>
  </dialog>
</template>

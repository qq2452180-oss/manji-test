const api = require('../../lib/api');
const { createVoice } = require('../../lib/voice');
const finishing = require('../../lib/finishing');
const { fontSize } = require('../../lib/reading');

const stateText = {
  connecting: '正在连接小暖…', listening: '小暖在听', speaking: '小暖正在说话',
  stopping: '正在保存讲述…', stopped: '语音已暂停', error: '语音已中断',
};

function validId(value) {
  return /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

Page({
  data: {
    title: '和小暖聊聊', introduction: '想到什么，就从哪里讲起。', loading: true, busy: false,
    error: '', invalid: false, sessionId: '', mode: '', messages: [], draft: '', photo: '',
    checkRecord: false, retryLabel: '', closed: false, readOnly: false, storyId: '', archived: false,
    voiceState: 'stopped', voiceLabel: '', caption: '', captionSpeaker: '', voiceActive: false,
    canFinish: false, hasText: false, waitingForPhoto: false, remoteActive: false, size: 0,
  },

  onLoad(query) {
    this._options = query;
    this._visible = false;
    this._generation = 0;
    this._read = 0;
    this._owner = api.getUserId();
    this._topic = query.topic_id;
    this._target = query.story_id;
    this._resume = query.session_id ? 'home_return' : '';
    this._photos = new Map();
    const invalid = ['topic_id', 'chapter_id', 'session_id', 'story_id'].some(key =>
      query[key] !== undefined && !validId(query[key]));
    this.setData({
      invalid, loading: !invalid,
      sessionId: !invalid && query.session_id ? String(query.session_id) : '',
      introduction: query.entry === 'PHOTO' ? '可以在访谈里传一张照片，和小暖聊聊照片里的回忆。' : this.data.introduction,
      error: invalid ? '讲述地址有误，请从首页重新打开。' : '',
    });
  },

  onShow() {
    this._visible = true;
    if (!api.requireLogin()) return;
    if (this._owner !== api.getUserId()) { wx.switchTab({ url: '/pages/home/index' }); return; }
    if (this.data.invalid) return;
    this.setData({ size: fontSize() });
    if (this._acceptedFinish) { this.goHome(); return; }
    if (this._picking) return;
    if (this._operation) { this._refreshOnReturn = true; return; }
    this.refresh();
  },

  onHide() {
    this._visible = false;
    this._generation++;
    if (this._voice) {
      const voice = this._voice;
      this._voice = null;
      this._closeVoice = Promise.resolve(voice.dispose()).catch(() => {});
      this._resume = 'home_return';
      this._requestId = '';
      this.setData({ voiceActive: false, caption: '', voiceState: 'stopped', voiceLabel: stateText.stopped });
    }
  },
  onUnload() { this.onHide(); this._dead = true; },

  current() { return !this._dead && this._owner && this._owner === api.getUserId(); },
  path(suffix = '') { return '/api/interviews/' + this.data.sessionId + suffix; },

  async run(action) {
    if (this._operation || !this.current() || !this._visible || this.data.invalid) return;
    this._operation = true;
    this.setData({ busy: true, error: '' });
    try {
      await action();
    } catch (err) {
      if (this.current()) this.setData({ error: err.message || '操作未完成，请稍后重试。' });
    } finally {
      this._operation = false;
      if (this.current()) {
        this.setData({ busy: false, loading: false });
        if (this._refreshOnReturn) {
          this._refreshOnReturn = false;
          if (this._visible && !this._acceptedFinish) this.refresh();
        }
      }
    }
  },

  refresh() {
    return this.run(async () => {
      if (this._closeVoice) { await this._closeVoice; this._closeVoice = null; }
      if (!this.current()) return;
      if (this.data.sessionId) {
        this.setData({ checkRecord: true });
        this.restoreDraft();
        await this.readSession();
        return;
      }
      const q = this._options;
      if (this._target) {
        const story = await api.request('/api/stories/' + this._target);
        if (!this.current()) return;
        if (!story.selected_topic || !validId(story.selected_topic.id)
          || (this._topic && String(story.selected_topic.id) !== String(this._topic))) {
          this.setData({ invalid: true });
          throw new Error('无法找到原故事的话题，请从故事页重新打开。');
        }
        this._topic = story.selected_topic.id;
        this.setData({ title: '补充《' + story.title + '》', introduction: '聊到新的经历时，小暖会帮您补进原来的故事。' });
        if (story.pending_processing && validId(story.pending_processing.session_id)) {
          finishing.remember(this._owner, story.pending_processing.session_id);
          this._acceptedFinish = true;
          if (this._visible) this.goHome();
          return;
        }
        if (story.active_supplement && validId(story.active_supplement.session_id)) {
          this.setData({ sessionId: String(story.active_supplement.session_id) });
          this._resume = 'home_return';
          this.restoreDraft();
          await this.readSession();
        }
      } else if (this._topic || q.chapter_id) {
        const catalog = await api.request('/api/catalog/mine');
        if (!this.current()) return;
        const chapter = (catalog.chapters || []).find(ch => q.chapter_id
          ? String(ch.id) === String(q.chapter_id) : ch.topics.some(t => String(t.id) === String(this._topic)));
        const topic = chapter && chapter.topics.find(t => String(t.id) === String(this._topic));
        if (!topic) { this.setData({ invalid: true }); throw new Error('请回到首页，选择章节里的具体话题。'); }
        this.setData({ title: topic.title, introduction: topic.description || chapter.title });
      }
      this._loaded = true;
    });
  },

  async readSession() {
    const version = ++this._read;
    const session = await api.request(this.path());
    if (!this.current() || version !== this._read) return;
    if (String(session.session_id) !== this.data.sessionId || !Array.isArray(session.messages)) {
      throw new Error('讲述记录暂时无法读取，请稍后重试。');
    }
    if (this._target && String(session.target_story_id) !== String(this._target)) {
      this.setData({ invalid: true }); throw new Error('这段讲述与原故事不一致，请从故事页重新打开。');
    }
    const topic = session.selected_topic;
    const archived = finishing.isArchived(session);
    const closed = archived || ['completed', 'writing_pending', 'revision_conflict'].includes(session.status);
    if (archived) finishing.forget(this._owner, this.data.sessionId);
    const messages = session.messages.map(message => ({
      id: String(message.id), user: message.role === 'user', text: String(message.content || ''),
      photos: (message.image_ids || []).filter(validId).map(id => ({
        id: String(id), path: this._photos.get(String(id)) || '',
      })),
    }));
    const hasText = messages.some(message => message.user && message.text.trim());
    const retryLabel = closed ? '' : session.save_pending ? '重试保存' : session.status === 'reply_pending' ? '重试小暖的回复' : '';
    const readOnly = archived || (!topic && session.interview_scope !== 'global' && !closed);
    let draft = this.data.draft, photo = this.data.photo;
    if (this._sent && messages.some(message => message.user && !this._sent.ids.includes(message.id)
      && message.text === this._sent.text && (!this._sent.photo || message.photos.length)) && !session.save_pending) {
      if (draft.trim() === this._sent.text) draft = '';
      if (this._sent.photo) photo = '';
      this._sent = null;
    }
    this._loaded = true;
    this._status = session.status;
    this._savedMode = session.resume_mode;
    this.setData({
      title: session.target_story_id ? '补充故事' : topic ? topic.title : '和小暖聊聊',
      messages, draft, photo, hasText, readOnly, closed, retryLabel, checkRecord: false,
      archived,
      remoteActive: !closed && !!session.voice_active && !this._voice,
      storyId: !archived && validId(session.story_id) ? String(session.story_id) : '',
      canFinish: !!(hasText && !retryLabel && !closed && !readOnly && !session.voice_active),
      waitingForPhoto: session.status === 'voice_photo_saved',
      mode: this.data.mode || (session.status === 'voice_photo_saved' ? 'voice' : ''),
    });
    this.saveDraft();
  },

  draftKey() { return api.storageKey('manji.interview.' + this._owner + '.' + this.data.sessionId); },
  saveDraft() {
    if (!this.current() || !this.data.sessionId) return;
    try {
      if (this.data.draft || this._sent) wx.setStorageSync(this.draftKey(), { text: this.data.draft, pending: this._sent || null });
      else wx.removeStorageSync(this.draftKey());
    } catch (_) { /* Keep the on-page draft even if device storage is full. */ }
  },
  restoreDraft() {
    if (this._restored === this.data.sessionId) return;
    this._restored = this.data.sessionId;
    try {
      const saved = wx.getStorageSync(this.draftKey());
      if (saved && typeof saved.text === 'string') {
        this.setData({ draft: saved.text });
        this._sent = saved.pending && Array.isArray(saved.pending.ids) ? saved.pending : null;
      }
    } catch (_) { /* Storage may be unavailable on the device. */ }
  },
  editDraft(e) { this.setData({ draft: e.detail.value }); this.saveDraft(); },

  startText() { return this.begin('text'); },
  startVoice() { return this.begin('voice'); },
  begin(mode) {
    if (!this._loaded || this.data.readOnly || this.data.closed || this.data.remoteActive ||
      this.data.checkRecord || this.data.retryLabel || this._voice || (mode === 'voice' && (this.data.draft.trim() || this.data.photo))) return;
    const activation = this._generation;
    return this.run(async () => {
      if (!this.data.sessionId) {
        const data = { resume_mode: mode };
        if (this._topic) data.topic_id = Number(this._topic);
        if (this._target) data.target_story_id = Number(this._target);
        let session;
        try {
          session = await api.request('/api/interviews', { method: 'POST', data });
        } catch (err) {
          const savedId = err.body && err.body.session_id;
          if (this.current() && validId(savedId)) {
            this.setData({ sessionId: String(savedId), mode, checkRecord: true });
            await this.readSession();
          }
          throw err;
        }
        if (!this.current()) return;
        if (!validId(session.session_id)) throw new Error('未取得讲述编号，请从首页查看最新讲述。');
        this.setData({ sessionId: String(session.session_id), checkRecord: true });
      }
      await this.readSession();
      if (!this.current() || !this._visible || activation !== this._generation ||
        this.data.retryLabel || this.data.closed || this.data.readOnly || this.data.remoteActive) return;
      if (mode !== this._savedMode) {
        await api.request(this.path('/mode'), { method: 'PATCH', data: { resume_mode: mode } });
        if (!this.current() || !this._visible || activation !== this._generation) return;
        this._savedMode = mode;
      }
      this.setData({ mode });
      if (mode === 'voice') await this.connectVoice();
      else { this._resume = ''; this._requestId = ''; }
    });
  },

  async connectVoice() {
    let voice;
    const active = () => this.current() && this._visible && this._voice === voice;
    voice = createVoice({
      interviewId: this.data.sessionId,
      onState: state => {
        if (active()) this.setData({ voiceState: state, voiceLabel: stateText[state] || '', voiceActive: ['connecting','listening','speaking','stopping'].includes(state) });
      },
      onEvent: event => {
        if (!active()) return;
        if (event.type === 'caption') {
          this.setData({ caption: event.text, captionSpeaker: event.role === 'user' ? '我' : '小暖' });
        } else if (event.type === 'recording.ended') {
          wx.showToast({ title: event.message || '本次录音已结束，保存后可继续。', icon: 'none', duration: 3500 });
        } else if (event.type === 'interrupt') this.setData({ caption: '' });
        else if (event.type === 'stopped' && !this._stopping) {
          this._voice = null;
          this.setData({ voiceActive: false, checkRecord: true, voiceState: 'stopped', voiceLabel: stateText.stopped });
          if (!this._operation) this.refresh();
        }
      },
      onError: err => {
        if (!active()) return;
        this._voice = null;
        this.setData({ voiceActive: false, voiceState: 'error', voiceLabel: stateText.error, error: err.message, checkRecord: true });
      },
    });
    this._voice = voice;
    const latest = this.data.messages[this.data.messages.length - 1];
    const options = {};
    if (this._resume === 'home_return') {
      if (!this._requestId) this._requestId = 'mp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
      options.resume_kind = this._resume;
      options.resume_request_id = this._requestId;
    } else if (this._resume && latest && !latest.user && latest.id) {
      options.resume_kind = this._resume;
      options.resume_message_id = latest.id;
    }
    this.setData({ voiceActive: true, voiceState: 'connecting', voiceLabel: stateText.connecting, caption: '' });
    try {
      await voice.start(options);
      if (active()) { this._resume = ''; this._requestId = ''; }
    } catch (err) {
      if (active()) {
        this._voice = null;
        this.setData({ voiceActive: false, voiceState: 'error', voiceLabel: stateText.error, checkRecord: true });
      }
      if (this.current() && this._visible) throw err;
    }
  },

  async stopVoice() {
    const voice = this._voice;
    if (!voice) return;
    this._resume = this.data.voiceState === 'speaking' ? 'pause_replay' : 'pause_continue';
    this._stopping = true;
    this.setData({ checkRecord: true });
    try { await voice.stop(); }
    finally {
      this._stopping = false;
      if (this.current() && this._voice === voice) {
        this._voice = null;
        this.setData({ voiceActive: false, voiceState: 'stopped', voiceLabel: stateText.stopped, caption: '' });
      }
    }
    if (this.current()) await this.readSession();
  },
  pauseVoice() { return this.run(() => this.stopVoice()); },

  choosePhoto() {
    if (this._picking || this.data.busy || this.data.voiceActive || this.data.checkRecord ||
      this.data.retryLabel || this.data.waitingForPhoto || this.data.remoteActive || this.data.closed) return;
    this._picking = true;
    wx.chooseMedia({
      count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], sizeType: ['compressed', 'original'],
      success: result => {
        if (!this.current()) return;
        const file = result.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        if (file.size > 10 * 1024 * 1024) { this.setData({ error: '照片超过 10 MB，请选一张较小的照片。' }); return; }
        this.setData({ photo: file.tempFilePath, error: '' });
      },
      fail: err => { if (this.current() && !/cancel/.test(err.errMsg || '')) this.setData({ error: '无法选取照片，请检查相册或相机权限。' }); },
      complete: () => { this._picking = false; },
    });
  },
  removePhoto() { if (!this.data.busy && !this.data.checkRecord) this.setData({ photo: '' }); },

  send() {
    const text = this.data.mode === 'text' ? this.data.draft.trim() : '';
    const photo = this.data.photo;
    if ((!text && !photo) || !this.data.sessionId || this._voice || this.data.checkRecord || this.data.retryLabel ||
      this.data.readOnly || this.data.closed || this.data.remoteActive || this.data.waitingForPhoto) return;
    return this.run(async () => {
      this._sent = { text, photo: !!photo, ids: this.data.messages.filter(m => m.user).map(m => m.id) };
      this.saveDraft();
      this.setData({ checkRecord: true });
      let error;
      try {
        if (photo) await api.upload(this.path('/photos'), photo, 'photo', { text });
        else await api.request(this.path('/input'), { method: 'POST', data: { text } });
      } catch (err) { error = err; }
      if (!this.current()) return;
      await this.readSession();
      if (this.current() && this._sent) throw error || new Error('请核对讲述记录后再发送。');
      if (this.current() && this.data.retryLabel && error) throw error;
    });
  },
  retryReply() {
    if (!this.data.retryLabel || this.data.remoteActive || this._voice) return;
    return this.run(async () => {
      this.setData({ checkRecord: true });
      try { await api.request(this.path('/retry'), { method: 'POST' }); }
      finally { if (this.current()) await this.readSession(); }
    });
  },

  previewPhoto(e) {
    const id = e.currentTarget.dataset.id;
    if (!validId(id)) return;
    return this.run(async () => {
      const path = this._photos.get(id) || await api.download(this.path('/photos/' + id));
      if (!this.current() || !this._visible) return;
      this._photos.set(id, path);
      wx.previewImage({ urls: [path], current: path });
    });
  },

  finish() {
    if (!this.data.sessionId || this.data.busy || this.data.closed || this.data.readOnly ||
      this.data.checkRecord || this.data.remoteActive || this.data.draft.trim() || this.data.photo) return;
    return this.run(async () => {
      if (this._voice) await this.stopVoice();
      else await this.readSession();
      if (!this.current() || !this._visible || this.data.closed || this.data.readOnly) return;
      const writable = this.data.canFinish;
      if (this.data.mode !== 'voice' || !writable) {
        const answer = await new Promise(resolve => wx.showModal({
          title: writable ? '把讲述整理成故事？' : '讲述已暂停',
          content: writable ? '小暖会整理已保存的问答。'
            : '再讲几句回忆，就可以整理成故事。已保存的问答可以下次接着聊。',
          confirmText: writable ? '开始整理' : '下次再聊', cancelText: writable ? '稍后再说' : '留在这里',
          success: resolve, fail: () => resolve({}),
        }));
        if (!this.current() || !this._visible || !answer.confirm) return;
        if (!writable) { this.goHome(); return; }
      }
      let job, submitError;
      try { job = await api.request(this.path('/finish-background'), { method: 'POST' }); }
      catch (err) {
        // A timeout can arrive after the server enqueued the job. Query it before allowing another submit.
        if (!this.current()) return;
        try { job = await api.request(this.path('/finish-background')); } catch (_) {
          if (this.current() && !err.status) finishing.remember(this._owner, this.data.sessionId);
          throw err;
        }
        submitError = err;
      }
      if (!this.current()) return;
      const archived = finishing.isArchived(job);
      if (String(job.session_id) !== this.data.sessionId || (!archived && !['running', 'completed'].includes(job.status))) {
        throw submitError || new Error(job.error || '整理尚未开始，请稍后重试。');
      }
      this.trackFinish(job);
    });
  },
  trackFinish(job) {
    if (this.data.archived) return;
    if (finishing.isArchived(job)) {
      finishing.notifyArchive(this._owner, job);
      this.setData({ closed: true, readOnly: true, canFinish: false, archived: true });
    } else {
      finishing.remember(this._owner, this.data.sessionId);
    }
    this._acceptedFinish = true;
    if (this._visible) this.goHome();
  },
  goHome() { wx.switchTab({ url: '/pages/home/index' }); },
  viewStory() {
    if (validId(this.data.storyId)) wx.navigateTo({ url: '/pages/story/index?story_id=' + this.data.storyId });
  },
});

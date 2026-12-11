const api = require('../../lib/api');
const reader = require('../../lib/reading');
const finishing = require('../../lib/finishing');

Page({
  data: { detail: false, session: null, stories: [], unfinished: null, loading: true, error: '', nextLabel: '', size: 0 },
  onLoad(query) { this.sessionId = query.session_id; this.setData({ detail: query.session_id !== undefined }); },
  onShow() { if (api.requireLogin()) this.load(); },
  onHide: reader.leavePage,
  onUnload: reader.leavePage,
  async load() {
    const current = reader.startLoad(this);
    this.setData({ loading: true, session: null, unfinished: null, stories: [], error: '', size: reader.fontSize() });
    try {
      if (this.data.detail && !reader.validId(this.sessionId)) throw new Error('讲述记录链接无效，请返回重试。');
      const result = await api.request(this.data.detail ? '/api/interviews/' + this.sessionId : '/api/home');
      if (!current()) return;
      if (!this.data.detail) {
        this.setData({ stories: result.stories, unfinished: result.unfinished_interview });
        return;
      }
      const done = result.status === 'completed';
      const processing = ['writing_pending', 'revision_conflict'].includes(result.status);
      this.setData({ session: result, processing, nextLabel: done ? (result.story_id ? '阅读故事' : '') : (processing ? '继续整理' : '继续讲述') });
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ loading: false }); }
  },
  continueSession() {
    const session = this.data.detail ? this.data.session : this.data.unfinished;
    if (!session) return;
    if (session.status === 'completed' && session.story_id) return reader.openPage('story', { story_id: session.story_id });
    if (session.needs_processing || this.data.processing) return finishing.goHome(api.getUserId(), session.session_id);
    reader.openPage('interview', { session_id: session.session_id });
  },
  openStory(e) { reader.openPage('story', { story_id: e.currentTarget.dataset.id }); }
});

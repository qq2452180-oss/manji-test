const api = require('../../lib/api');
const reader = require('../../lib/reading');
const finishing = require('../../lib/finishing');

function archiveRow(session) {
  const date = new Date(session.update_time);
  const pad = n => String(n).padStart(2, '0');
  const time = session.update_time && !isNaN(date.getTime())
    ? date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    : '';
  const title = (session.selected_topic || {}).title || '自由讲述';
  return { session_id: session.session_id, title: session.target_story_id ? '补充讲述 · ' + title : title, time };
}

Page({
  data: { detail: false, session: null, stories: [], archived: [], originalStoryId: '', unfinished: null, loading: true, error: '', nextLabel: '', size: 0 },
  onLoad(query) { this.sessionId = query.session_id; this.setData({ detail: query.session_id !== undefined }); },
  onShow() { if (api.requireLogin()) this.load(); },
  onHide: reader.leavePage,
  onUnload: reader.leavePage,
  async load() {
    const current = reader.startLoad(this);
    this.setData({ loading: true, session: null, unfinished: null, stories: [], archived: [], originalStoryId: '', error: '', size: reader.fontSize() });
    try {
      if (this.data.detail && !reader.validId(this.sessionId)) throw new Error('讲述记录链接无效，请返回重试。');
      const result = await api.request(this.data.detail ? '/api/interviews/' + this.sessionId : '/api/home');
      if (!current()) return;
      if (!this.data.detail) {
        this.setData({ stories: result.stories, unfinished: finishing.unfinishedInterview(result),
          archived: (result.archived_interviews || []).map(archiveRow) });
        return;
      }
      if (finishing.isArchived(result)) {
        finishing.forget(api.getUserId(), this.sessionId);
        this.setData({ session: result, processing: false, nextLabel: '', originalStoryId: result.target_story_id || '' });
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
    if (!session || finishing.isArchived(session)) return;
    if (session.status === 'completed' && session.story_id) return reader.openPage('story', { story_id: session.story_id });
    if (session.needs_processing || this.data.processing) return finishing.goHome(api.getUserId(), session.session_id);
    reader.openPage('interview', { session_id: session.session_id });
  },
  openArchived(e) { reader.openPage('history', { session_id: e.currentTarget.dataset.id }); },
  openStory(e) { reader.openPage('story', { story_id: e.currentTarget.dataset.id }); },
  async previewPhoto(e) {
    const id = e.currentTarget.dataset.id;
    if (!this.data.session || !reader.validId(id)) return;
    const current = reader.startLoad(this);
    try {
      const path = await api.download('/api/interviews/' + this.sessionId + '/photos/' + id);
      if (current()) wx.previewImage({ urls: [path], current: path });
    } catch (e) {
      if (current()) wx.showToast({ title: e.message, icon: 'none' });
    }
  }
});

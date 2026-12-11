const api = require('../../lib/api');
const reader = require('../../lib/reading');
const finishing = require('../../lib/finishing');

Page({
  data: { loading: true, error: '', story: null, paragraphs: [], sessions: [], size: 0 },
  onLoad(query) { this.storyId = query.story_id; },
  onShow() { if (api.requireLogin()) this.load(); },
  onHide: reader.leavePage,
  onUnload: reader.leavePage,
  async load() {
    const current = reader.startLoad(this);
    this.setData({ loading: true, error: '', story: null, sessions: [], size: reader.fontSize() });
    try {
      if (!reader.validId(this.storyId)) throw new Error('故事链接无效，请从访谈首页重新打开。');
      const story = await api.request('/api/stories/' + this.storyId);
      if (!current()) return;
      const supplement = story.active_supplement;
      const processing = story.pending_processing || (supplement && supplement.status === 'organizing' ? supplement : null);
      const sessions = (story.source_sessions || []).map((session, index) => ({ ...session, label: session.kind === 'original' ? '最初的讲述' : '补充讲述 ' + (index + (story.source_sessions[0].kind === 'original' ? 0 : 1)) }));
      this.setData({ story, processing, sessions, paragraphs: (story.body || '').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).map((text, id) => ({ id, text })) });
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ loading: false }); }
  },
  continueStory() {
    const { story, processing } = this.data;
    if (!story) return;
    if (processing) return finishing.goHome(api.getUserId(), processing.session_id);
    if (!story.selected_topic) return wx.switchTab({ url: '/pages/home/index' });
    reader.openPage('interview', {
      chapter_id: story.selected_topic.chapter_id, topic_id: story.selected_topic.id,
      story_id: story.story_id, session_id: story.active_supplement && story.active_supplement.session_id
    });
  },
  openHistory(e) { reader.openPage('history', { session_id: e.currentTarget.dataset.id }); }
});

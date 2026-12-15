const api = require('../../lib/api');
const reader = require('../../lib/reading');
const finishing = require('../../lib/finishing');

const statusText = { not_started: '', in_progress: '继续讲述', organizing: '整理中', told: '已讲述' };
const retryText = { failed: '继续整理', idle: '继续整理', conflict: '按最新故事重新整理', unavailable: '重新查看状态' };

function groupTopics(topics) {
  const sections = new Map();
  topics.forEach((topic, index) => {
    const title = topic.section_title || '';
    if (!sections.has(title)) sections.set(title, []);
    sections.get(title).push({ ...topic, index });
  });
  return Array.from(sections, ([title, items]) => ({ title, items }));
}

Page({
  data: {
    loading: true, error: '', saving: false, jobs: [], completed: null, unfinished: null, catalog: null,
    chapters: [], topics: [], sections: [], chapterId: '', profile: '', decades: [], genderOptions: reader.genderOptions,
    occupations: reader.occupations, decade: null, gender: '', occupation: '', size: 0
  },
  onShow() {
    if (!api.requireLogin()) return;
    this.active = true;
    const owner = api.getUserId();
    if (this.owner !== owner) {
      this.owner = owner;
      this.completedJobs = new Set();
      this.setData({ catalog: null, chapters: [], topics: [], sections: [], chapterId: '', profile: '', jobs: [], completed: null, unfinished: null,
        decade: null, gender: '', occupation: '', saving: false, error: '' });
    }
    this.setData({ size: reader.fontSize() });
    this.load();
  },
  onHide() {
    this.active = false;
    clearTimeout(this.timer);
    reader.leavePage.call(this);
  },
  onUnload() { this.onHide(); },
  refreshLater() {
    clearTimeout(this.timer);
    if (this.active && ((this.data.catalog || {}).occupation_status === 'generating' || this.data.jobs.some(job => job.status === 'running'))) {
      this.timer = setTimeout(() => this.load(), 3500);
    }
  },
  async load() {
    clearTimeout(this.timer);
    const current = reader.startLoad(this);
    const user = api.getUserId();
    const notice = finishing.takeArchive(user);
    if (notice) {
      this.completedJobs.add(notice.session_id);
      this.setData({ completed: null, jobs: this.data.jobs.filter(job => job.session_id !== notice.session_id) });
    }
    this.setData({ loading: !this.data.catalog, error: '' });
    try {
      const catalog = await api.request('/api/catalog/mine');
      if (!current()) return;
      const [home, profile, options] = await Promise.all([
        api.request('/api/home'), catalog.birth_decade ? api.request('/api/me/basic-info').catch(() => null) : null,
        catalog.birth_decade ? null : api.request('/api/catalog/birth-decades')
      ]);
      if (!current()) return;
      for (const p of home.topic_progress) {
        if (p.status === 'organizing' && !this.completedJobs.has(String(p.session_id))) finishing.remember(user, p.session_id);
      }
      const unfinished = finishing.unfinishedInterview(home);
      if (unfinished && unfinished.needs_processing && !this.completedJobs.has(String(unfinished.session_id))) {
        finishing.remember(user, unfinished.session_id);
      }
      const chapters = (catalog.chapters || []).map(chapter => ({ ...chapter, topics: chapter.topics.map(topic => {
        const progress = home.topic_progress.find(p => String(p.topic_id) === String(topic.id) && String(p.chapter_id) === String(chapter.id)) || {};
        return { ...topic, progress, statusText: statusText[progress.status] || '' };
      }) }));
      const chapter = chapters.find(ch => ch.id === this.data.chapterId) || chapters[0];
      const topics = chapter ? chapter.topics : [];
      this.setData({ catalog, unfinished, decades: options ? options.birth_decades : this.data.decades, profile: reader.profileSummary(profile), chapters, chapterId: chapter ? chapter.id : '', topics, sections: groupTopics(topics) });
      const archives = new Map((home.archived_interviews || []).map(item => [String(item.session_id), item]));
      const jobs = await Promise.all(finishing.list(user).map(async id => {
        if (archives.has(id)) return { ...archives.get(id), session_id: id };
        try {
          const job = await api.request('/api/interviews/' + id + '/finish-background');
          return { ...job, session_id: id, retryText: retryText[job.status] || '' };
        } catch (e) {
          return { session_id: id, status: 'unavailable', error: e.message, retryText: retryText.unavailable };
        }
      }));
      if (!current()) return;
      const done = jobs.filter(job => job.status === 'completed' || finishing.isArchived(job));
      done.forEach(job => {
        this.completedJobs.add(job.session_id);
        finishing.forget(user, job.session_id);
      });
      this.setData({ jobs: jobs.filter(job => !done.includes(job)) });
      if (done.length) {
        const completed = done.find(job => job.story_id && !finishing.isArchived(job));
        this.setData({ completed: completed || null });
        // A job can finish after /home was read. Refresh once to update topic progress.
        if (done.some(job => !archives.has(job.session_id))) this.load();
      }
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) { this.setData({ loading: false, saving: false }); this.refreshLater(); } }
  },
  selectDecade(e) { this.setData({ decade: e.currentTarget.dataset.value }); },
  selectGender(e) { this.setData({ gender: e.currentTarget.dataset.value }); },
  selectOccupation(e) { this.setData({ occupation: this.data.occupations[Number(e.detail.value)] }); },
  async saveCatalog() {
    if (this.data.saving) return;
    const selection = this.data.catalog;
    const data = selection && selection.birth_decade
      ? { birth_decade: selection.birth_decade, gender: selection.gender, occupation: selection.occupation }
      : { birth_decade: this.data.decade, gender: this.data.gender, occupation: this.data.occupation };
    if (!data.birth_decade || !data.occupation) return;
    if ((!selection || !selection.birth_decade) && !data.gender) return;
    const current = reader.startLoad(this);
    clearTimeout(this.timer);
    this.setData({ saving: true, error: '' });
    try {
      await api.request('/api/catalog/mine', { method: 'PUT', data });
      if (current()) this.load();
    } catch (e) {
      if (current() && e.status === 409) this.load();
      else if (current()) this.setData({ error: e.message, saving: false });
    }
  },
  selectChapter(e) {
    const chapter = this.data.chapters[e.currentTarget.dataset.index];
    this.setData({ chapterId: chapter.id, topics: chapter.topics, sections: groupTopics(chapter.topics) });
  },
  openTopic(e) {
    if (this.data.error) return;
    const topic = this.data.topics[e.currentTarget.dataset.index];
    const p = topic.progress;
    if (p.story_id) { reader.openPage('story', { story_id: p.story_id }); return; }
    if (p.status === 'organizing' || this.data.jobs.some(job => job.session_id === String(p.session_id))) {
      wx.pageScrollTo({ scrollTop: 0 }); return;
    }
    reader.openPage('interview', { chapter_id: this.data.chapterId, topic_id: topic.id, session_id: p.session_id });
  },
  resumeInterview() {
    const last = this.data.unfinished;
    if (!last) return;
    if (last.needs_processing) {
      finishing.remember(api.getUserId(), last.session_id);
      this.load();
      return;
    }
    reader.openPage('interview', { session_id: last.session_id });
  },
  openInterview() { reader.openPage('interview', { new: 1 }); },
  openPhoto() { reader.openPage('interview', { new: 1, entry: 'PHOTO' }); },
  openCompleted() { if (this.data.completed) reader.openPage('story', { story_id: this.data.completed.story_id }); },
  async retryJob(e) {
    if (this.data.saving) return;
    const job = this.data.jobs[e.currentTarget.dataset.index];
    if (!job || !job.retryText) return;
    if (job.status === 'unavailable') { this.load(); return; }
    clearTimeout(this.timer);
    const current = reader.startLoad(this);
    this.setData({ saving: true, error: '' });
    try {
      const result = await api.request('/api/interviews/' + job.session_id + '/finish-background', { method: 'POST', data: { rebase: job.status === 'conflict' } });
      if (!current()) return;
      if (finishing.isArchived(result)) finishing.notifyArchive(api.getUserId(), result);
      this.load();
    } catch (e) { if (current()) { this.setData({ saving: false, error: e.message }); this.refreshLater(); } }
  },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); }
});

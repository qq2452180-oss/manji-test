const api = require('../../lib/api');
const reader = require('../../lib/reading');
const { sectionsOf, photoBlocks } = require('../../lib/book');
const paragraphRows = part => part.paragraphs.flatMap(photoBlocks).map((block, id) => ({ ...block, id }));
const blankCover = { title: '我的传记', subtitle: '', author_name: '', color: 'sand' };
const colors = [
  { value: 'sand', label: '米白' }, { value: 'pine', label: '松绿' }, { value: 'wine', label: '酒红' },
  { value: 'blue', label: '靛蓝' }, { value: 'clay', label: '陶土' }
];

Page({
  data: {
    loading: true, error: '', size: 0, mode: 'cover', hasBook: false, cover: blankCover, photo: '',
    chapters: [], sections: [], index: 0, paragraphs: [], editBlocks: [], photoFiles: {}, draft: '', saving: false, conflict: false,
    chapter: null, stories: [], coverDraft: {}, colors, draftPhoto: '', removePhoto: false
  },
  onShow() {
    if (!api.requireLogin()) return;
    if (['editing', 'coverEdit'].includes(this.data.mode) && !this.data.saving && this.owner === api.getUserId()) return;
    this.owner = api.getUserId();
    this.load();
  },
  onHide() { if (!this.choosingPhoto) reader.leavePage.call(this); },
  onUnload() { this.photoRequests = null; reader.leavePage.call(this); },
  async load() {
    const current = reader.startLoad(this);
    this.book = null;
    this.photoRequests = new Set();
    this.setData({ loading: true, error: '', mode: 'cover', hasBook: false, chapters: [], sections: [],
      photo: '', photoFiles: {}, paragraphs: [], editBlocks: [], draft: '', saving: false, conflict: false, size: reader.fontSize() });
    try {
      const book = await api.request('/api/biography');
      if (!current()) return;
      this.book = book;
      this.parts = sectionsOf(book.body || '');
      const stored = wx.getStorageSync(this.bookmarkKey()) || {};
      const index = this.parts.findIndex(part => part.title === stored.title);
      this.setData({ hasBook: Boolean(this.parts.length), cover: book.cover || blankCover, chapters: book.chapters || [],
        sections: this.parts.map((part, id) => ({ id, title: part.title })), index: Math.max(0, index) });
      if (book.cover && book.cover.photo_url) {
        try {
          const path = await api.download('/api/biography/cover/photo');
          if (current()) this.setData({ photo: path });
        } catch (e) { if (current()) this.setData({ error: '封面照片暂时无法显示，仍可阅读正文。' }); }
      }
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ loading: false }); }
  },
  bookmarkKey() { return api.storageKey('manji.bookmark.' + api.getUserId()); },
  read(e) {
    const requested = e.currentTarget.dataset.index;
    const index = requested === undefined ? this.data.index : Number(requested);
    const part = this.parts[index];
    if (!part) return;
    wx.setStorageSync(this.bookmarkKey(), { title: part.title });
    this.showPart(index);
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  showPart(index) {
    const paragraphs = paragraphRows(this.parts[index]);
    this.setData({ mode: 'reading', index, paragraphs, error: '' });
    for (const row of paragraphs) if (row.mediaId) this.fetchPhoto(row.mediaId);
  },
  async fetchPhoto(mediaId) {
    const pending = this.photoRequests;
    if (!pending || pending.has(mediaId) || this.data.photoFiles[mediaId]) return;
    const user = api.getUserId();
    const source = (this.book.photos || []).find(photo => String(photo.media_id) === mediaId);
    pending.add(mediaId);
    let path = '';
    try {
      if (source && source.session_id) {
        path = await api.download('/api/interviews/' + encodeURIComponent(source.session_id) + '/photos/' + mediaId);
      }
    } catch (_) {
      // Keep the surrounding text readable and let the reader retry this photo.
    } finally {
      pending.delete(mediaId);
      if (this.photoRequests === pending && api.getUserId() === user) {
        this.setData({ photoFiles: { ...this.data.photoFiles, [mediaId]: path } });
      }
    }
  },
  retryPhoto(e) { this.fetchPhoto(e.currentTarget.dataset.id); },
  coverView() { this.setData({ mode: 'cover', error: '' }); wx.pageScrollTo({ scrollTop: 0, duration: 0 }); },
  editText() {
    const part = this.parts[this.data.index];
    const draft = this.book.body.slice(part.contentStart, part.end);
    const editBlocks = photoBlocks(draft);
    if (!editBlocks.some(block => !block.mediaId)) editBlocks.unshift({ text: '' });
    this.setData({ mode: 'editing', draft, editBlocks: editBlocks.map((block, id) => ({ ...block, id })), conflict: false, error: '' });
  },
  inputText(e) {
    const index = e.currentTarget ? Number(e.currentTarget.dataset.index) : 0;
    const editBlocks = this.data.editBlocks.map((block, i) => i === index ? { ...block, text: e.detail.value } : block);
    const draft = editBlocks.map(block => block.mediaId ? '[[photo:' + block.mediaId + ']]' : block.text).join('\n\n');
    this.setData({ draft, editBlocks });
  },
  cancelText() {
    if (this.data.conflict) return this.load();
    this.setData({ mode: 'reading', error: '' });
  },
  async saveText() {
    if (this.data.saving || this.data.conflict) return;
    const part = this.parts[this.data.index];
    const draft = this.data.draft.trim();
    if (!this.data.editBlocks.some(block => block.text && block.text.trim())) { this.setData({ error: '请保留这一章的文字。' }); return; }
    const current = reader.startLoad(this);
    const index = this.data.index;
    const book = this.book;
    const body = book.body.slice(0, part.contentStart) + (part.contentStart === part.end && part.contentStart > part.start ? '\n\n' : '') + draft + book.body.slice(part.end);
    this.setData({ saving: true, error: '' });
    try {
      const saved = await api.request('/api/biography', { method: 'PATCH', data: { body, expected_updated_time: book.updated_time } });
      if (!current()) return;
      this.book = { ...book, ...saved };
      this.parts = sectionsOf(this.book.body);
      const next = Math.min(index, this.parts.length - 1);
      this.setData({ sections: this.parts.map((p, id) => ({ id, title: p.title })) });
      this.showPart(next);
    } catch (e) {
      if (current()) this.setData({ conflict: e.status === 409, error: e.status === 409 ? '传记已有更新。请复制要保留的文字，再点取消读取最新稿。' : e.message });
    } finally { if (current()) this.setData({ saving: false }); }
  },
  async openChapter(e) {
    const id = e.currentTarget.dataset.id;
    const current = reader.startLoad(this);
    this.setData({ mode: 'chapter', chapter: null, stories: [], error: '', loading: true });
    try {
      const result = await api.request('/api/chapters/' + id);
      if (current()) this.setData({ chapter: result.chapter, stories: result.stories.filter(story => story.body && story.body.trim()) });
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ loading: false }); }
  },
  openStory(e) { reader.openPage('story', { story_id: e.currentTarget.dataset.id }); },
  editCover() { this.setData({ mode: 'coverEdit', coverDraft: { ...this.data.cover }, draftPhoto: '', removePhoto: false, error: '' }); },
  changeCover(e) {
    const field = e.currentTarget.dataset.field;
    if (['title', 'subtitle', 'author_name'].includes(field)) this.setData({ ['coverDraft.' + field]: e.detail.value });
  },
  changeColor(e) { this.setData({ 'coverDraft.color': e.currentTarget.dataset.color }); },
  choosePhoto() {
    this.choosingPhoto = true;
    wx.chooseMedia({
      count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], sizeType: ['compressed'],
      success: res => {
        if (api.getUserId() === this.owner && res.tempFiles.length) this.setData({ draftPhoto: res.tempFiles[0].tempFilePath, removePhoto: false });
      },
      fail: e => { if (!String(e.errMsg || '').includes('cancel')) this.setData({ error: '选取照片失败，请重试。' }); },
      complete: () => { this.choosingPhoto = false; }
    });
  },
  clearPhoto() { this.setData({ draftPhoto: '', removePhoto: true }); },
  async saveCover() {
    if (this.data.saving) return;
    const form = this.data.coverDraft;
    if (!String(form.title || '').trim()) { this.setData({ error: '请填写书名。' }); return; }
    const fields = { title: form.title.trim(), subtitle: form.subtitle || '', author_name: form.author_name || '', color: form.color };
    if (this.data.removePhoto) fields.remove_photo = 'true';
    const path = '/api/biography/cover';
    const current = reader.startLoad(this);
    this.setData({ saving: true, error: '' });
    try {
      const saved = this.data.draftPhoto ? await api.upload(path, this.data.draftPhoto, 'photo', fields)
        : await api.request(path, { method: 'POST', form: true, data: fields });
      if (!current()) return;
      this.book.cover = saved;
      this.setData({ mode: 'cover', cover: saved, photo: saved.photo_url ? this.data.draftPhoto || this.data.photo : '' });
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ saving: false }); }
  }
});

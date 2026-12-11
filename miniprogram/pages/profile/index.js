const api = require('../../lib/api');
const reader = require('../../lib/reading');

Page({
  data: {
    info: null, draft: {}, decades: [], occupations: reader.occupations, genders: reader.genderOptions,
    sizeLabels: reader.sizeLabels, size: 0, phone: '', editing: false, saving: false, loading: true, error: ''
  },
  onShow() {
    if (!api.requireLogin()) return;
    const owner = api.getUserId();
    if (this.owner === owner && this.data.editing && !this.data.saving) return;
    this.owner = owner;
    this.load();
  },
  onHide: reader.leavePage,
  onUnload: reader.leavePage,
  async load() {
    const current = reader.startLoad(this);
    this.setData({ info: null, draft: {}, phone: '', error: '', editing: false, loading: true, saving: false, size: reader.fontSize() });
    try {
      const [me, info, options] = await Promise.all([api.request('/api/auth/me'), api.request('/api/me/basic-info'), api.request('/api/catalog/birth-decades')]);
      if (!current()) return;
      this.setData({ info, summary: reader.profileSummary(info), decades: options.birth_decades, phone: me.masked_phone || '未绑定' });
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ loading: false }); }
  },
  edit() { this.setData({ draft: { ...this.data.info }, editing: true, error: '' }); },
  cancelEdit() { this.setData({ editing: false, error: '' }); },
  changeName(e) { this.setData({ 'draft.real_name': e.detail.value }); },
  changeDecade(e) { this.setData({ 'draft.birth_decade': this.data.decades[Number(e.detail.value)] }); },
  changeGender(e) { this.setData({ 'draft.gender': this.data.genders[Number(e.detail.value)].value }); },
  changeOccupation(e) { this.setData({ 'draft.occupation': this.data.occupations[Number(e.detail.value)] }); },
  async save() {
    if (this.data.saving) return;
    const draft = { ...this.data.draft, real_name: (this.data.draft.real_name || '').trim() || null };
    if (!draft.birth_decade || !draft.gender || !draft.occupation) {
      this.setData({ error: '请填写出生年代、性别和主要职业。' }); return;
    }
    const changes = {};
    for (const key of Object.keys(draft)) {
      if (draft[key] !== this.data.info[key]) changes[key] = draft[key];
    }
    if (!Object.keys(changes).length) return this.cancelEdit();
    const current = reader.startLoad(this);
    this.setData({ saving: true, error: '' });
    try {
      const info = await api.request('/api/me/basic-info', { method: 'PATCH', data: changes });
      if (current()) this.setData({ info, summary: reader.profileSummary(info), editing: false });
    } catch (e) { if (current()) this.setData({ error: e.message }); }
    finally { if (current()) this.setData({ saving: false }); }
  },
  changeFont(e) {
    const size = Number(e.detail.value);
    wx.setStorageSync('manji.font-size', size);
    this.setData({ size });
  },
  history() { reader.openPage('history'); },
  logout() {
    wx.showModal({
      title: '退出当前账号？', content: '故事和讲述记录会保存在您的账号里。', confirmText: '退出登录',
      success: async ({ confirm }) => {
        if (!confirm) return;
        const current = reader.startLoad(this);
        try { await api.logout(); }
        catch (e) { if (current()) this.setData({ error: e.message }); }
      }
    });
  }
});

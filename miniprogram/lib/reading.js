const api = require('./api');
const genderOptions = [{ label: '男', value: 'male' }, { label: '女', value: 'female' }];
const occupations = ['教师', '医护人员', '工人', '农民', '军人', '机关或事业单位工作人员', '企业职员', '个体经营者', '司机或运输从业者', '餐饮或服务从业者', '技术人员', '文艺工作者', '家庭照护者', '其他'];
const sizeLabels = ['标准', '大字', '特大'];

function fontSize() {
  const size = Number(wx.getStorageSync('manji.font-size'));
  return [0, 1, 2].includes(size) ? size : 0;
}

function startLoad(page) {
  page.version = (page.version || 0) + 1;
  const user = api.getUserId();
  const version = page.version;
  return () => version === page.version && user === api.getUserId();
}

function leavePage() {
  this.version = (this.version || 0) + 1;
}

function openPage(page, params = {}) {
  const query = Object.keys(params)
    .filter(key => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key]))).join('&');
  wx.navigateTo({ url: '/pages/' + page + '/index' + (query ? '?' + query : '') });
}

function profileSummary(profile) {
  if (!profile) return '';
  const gender = genderOptions.find(item => item.value === profile.gender);
  return [profile.real_name, profile.birth_decade ? profile.birth_decade + ' 后' : '', gender && gender.label, profile.occupation].filter(Boolean).join(' · ');
}

function validId(id) { return /^[1-9]\d{0,18}$/.test(String(id)); }

module.exports = { fontSize, startLoad, leavePage, openPage, profileSummary, genderOptions, occupations, sizeLabels, validId };

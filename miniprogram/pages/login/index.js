const api = require('../../lib/api');

Page({
  data: {
    phone: '', code: '', passwordMode: false, username: '', password: '',
    captcha: null, answer: '', seconds: 0, busy: false, error: '', notice: '',
  },
  onLoad() {
    this.alive = true;
    this.cooldowns = {};
    if (api.getToken()) wx.switchTab({ url: '/pages/home/index' });
  },
  onShow() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() { clearInterval(this.timer); },
  onUnload() { this.alive = false; clearInterval(this.timer); },
  tick() {
    const until = this.cooldowns[this.data.phone] || 0;
    const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    if (seconds !== this.data.seconds) this.setData({ seconds });
  },
  input(e) {
    this.setData({ [e.currentTarget.dataset.field]: e.detail.value, error: '', notice: '' });
  },
  phoneInput(e) {
    this.setData({ phone: e.detail.value, code: '', captcha: null, answer: '', error: '', notice: '' });
    this.tick();
  },
  switchMode() {
    this.setData({ passwordMode: !this.data.passwordMode, password: '', code: '', captcha: null, answer: '', error: '', notice: '' });
  },
  async perform(action) {
    if (this.data.busy) return;
    this.setData({ busy: true, error: '', notice: '' });
    try { await action(); }
    catch (error) {
      if (!this.alive) return;
      const body = error.body || {};
      if (body.captcha) this.setData({ captcha: body.captcha, answer: '' });
      else if (error.code === 'SMS_CAPTCHA_NOT_REQUIRED' || body.retry_after) {
        this.setData({ captcha: null, answer: '' });
      }
      if (body.retry_after) {
        this.cooldowns[this.data.phone] = Date.now() + body.retry_after * 1000;
        this.tick();
      }
      this.setData({ error: error.message });
    } finally { if (this.alive) this.setData({ busy: false }); }
  },
  checkPhone() {
    if (!/^1[3-9]\d{9}$/.test(this.data.phone)) throw new Error('请输入正确的 11 位手机号。');
  },
  send() {
    return this.perform(async () => {
      this.checkPhone();
      if (this.data.seconds) throw new Error('请等倒计时结束后再获取。');
      const { phone, captcha, answer } = this.data;
      const data = { phone };
      if (captcha) {
        if (!/^\d{4}$/.test(answer)) throw new Error('请输入图中 4 位数字。');
        data.captcha = { id: captcha.id, answer };
      }
      const result = await api.request('/api/auth/sms/send', { method: 'POST', data, authenticated: false });
      if (!this.alive) return;
      this.cooldowns[phone] = Date.now() + (result.retry_after || 0) * 1000;
      this.setData({ code: '', captcha: null, answer: '', notice: '短信已发送，请查收验证码。' });
      this.tick();
    });
  },
  refreshCaptcha() {
    return this.perform(async () => {
      const captcha = await api.request('/api/auth/sms/captcha', {
        method: 'POST', data: { phone: this.data.phone }, authenticated: false,
      });
      if (this.alive) this.setData({ captcha, answer: '' });
    });
  },
  submit() {
    return this.perform(async () => {
      const { phone, code, username, password, passwordMode } = this.data;
      if (passwordMode) {
        if (!username.trim() || !password) throw new Error('请填写账号和密码。');
      } else {
        this.checkPhone();
        if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位短信验证码。');
      }
      const result = await api.request(passwordMode ? '/api/auth/login' : '/api/auth/sms/login', {
        method: 'POST', data: passwordMode ? { username: username.trim(), password } : { phone, code }, authenticated: false,
      });
      if (!this.alive) return;
      api.saveSession(result);
      wx.switchTab({ url: '/pages/home/index' });
    });
  },
});

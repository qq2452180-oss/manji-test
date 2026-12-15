const { onlineOrigin } = require('../../config');

Page({
  data: {
    src: onlineOrigin + '/web/index.html',
    failed: false,
  },
  onWebError() {
    this.setData({ failed: true });
  },
  retry() {
    this.setData({ failed: false });
  },
});

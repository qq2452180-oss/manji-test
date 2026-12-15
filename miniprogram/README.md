# 慢记微信小程序

在微信开发者工具中导入本目录并选择「普通编译」。首屏 `pages/web/index` 从 `config.js` 的 `onlineOrigin` 打开 `https://manjilu.cn/web/index.html`。开发版也默认打开该地址，手机不会尝试连接电脑的回环地址。

登录、访谈、故事、传记和底部导航全部由网页处理。小程序不读取或转发原生登录凭证，也不接受启动参数指定网址。当前账号重新登录会让其他端的旧会话失效，调试时请用测试账号。

## 在模拟器中查看

- 仓库的 `touristappid` 仅用于本地调试。如页面空白，在项目「本地设置」中勾选「不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书」，再重新编译。这个设置只用于本地调试，无需修改共享的 `project.config.json`。
- 测试未部署的网页时，在项目根目录执行 `npm --prefix src/web run build`，再启动已配置的后端，例如 `python -m uvicorn src.main:app --host 127.0.0.1 --port 8003`。仅在本地把 `pages/web/index.js` 引用的 `onlineOrigin` 改成 `developmentOrigin`。完成后恢复线上地址。
- 确认未登录时进入网页登录页。登录后检查底部只有网页的五个入口，切换章节、阅读故事、打开传记、修改字号后返回，确认不重复登录。

## 真机预览

1. 换用有 web-view 权限的小程序 AppID。在微信公众平台的「开发设置 → 业务域名」中配置并校验 `https://manjilu.cn`。仅配置服务器域名无法替代这一步。参见[业务域名](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/domain.html)和[web-view](https://developers.weixin.qq.com/miniprogram/dev/component/web-view.html)。
2. 恢复域名校验并重新编译。按实际功能填写隐私保护指引，说明麦克风、选图、上传和访谈记录的用途。
3. 分别在 iPhone 和安卓上检查登录保持、键盘遮挡、相册及拍照、语音首次授权与拒绝后重试、连续问答和打断、切后台或来电后恢复、挂断与保存。

## 保留的原生版本

原生页面仍在 `app.json` 中。用自定义编译模式启动 `pages/home/index` 可单独检查原生流程。要让原生版重新作为默认入口，将它移回 `pages` 的首位即可。

原生开发版使用 `developmentOrigin`，体验版和正式版使用 `onlineOrigin`。原生真机测试还需要配置 HTTPS 的 request、uploadFile、downloadFile 域名和 WSS 的 socket 域名，后端需启用小暖实时语音服务。

## 回归检查

在项目根目录运行 `node --test scripts/ci/miniprogram-*.test.cjs`。这些测试用模拟事件检查入口、重试及原生流程，网页和微信真机需要另行验证。语音服务端测试位于 `src/tests/test_seed_voice_api.py` 和 `src/tests/test_seed_voice_flow.py`。

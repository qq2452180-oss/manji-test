# 慢记微信小程序

在微信开发者工具中导入本目录。客户端使用原生 Page、WXML、WXSS 和微信设备接口，依赖同一套慢记 FastAPI 服务。手机号验证码和已有账号密码均可用于登录。

## 本机运行

1. 在项目根目录启动已配置数据库和模型的后端，例如 `python -m uvicorn src.main:app --host 127.0.0.1 --port 8003`。短信登录使用后端原有的短信配置，已有密码账号也能登录。
2. 导入含 `project.config.json` 的 `miniprogram` 目录。仓库里的 `touristappid` 用于初次查看工程。在开发者工具中打开本地设置，使用本机 HTTP 服务时勾选开发调试用的“不校验合法域名”。
3. 编译后从「访谈」登录、建档，选择一个话题或「开始自由讲述」。可以先打字，再从讲述记录中继续访谈。故事整理完成后可从首页或传记中阅读。

## 真机预览

- 使用自己的小程序 AppID，在微信公众平台的服务器域名中配置 HTTPS 的 request、uploadFile、downloadFile 域名，以及 WSS 的 socket 域名。
- `config.js` 的 `developmentOrigin` 供开发版使用。真机预览时改为设备可访问的 HTTPS 测试服务。体验版和正式版使用 `onlineOrigin`，初始值沿用仓库部署文档中的 `https://manjilu.cn`。目标后端需要包含本次的原生语音和表单接口，并已启用小暖的实时语音服务。
- 在公众平台按实际功能填写隐私保护指引，说明麦克风录音、相机或相册选图、上传和访谈记录的用途。首次语音由用户主动开启并授权麦克风。
- 在 iPhone 和安卓上分别验证首次授权、拒绝后重新授权、外放时打断、连续问答、切后台或来电后恢复、挂断后保存。再从讲述记录对照最后一轮问答，确认后台整理生成了故事。

## 回归检查

在项目根目录运行 `node --test scripts/ci/miniprogram-*.test.cjs`。客户端测试使用模拟的设备与网络事件。语音服务端测试位于 `src/tests/test_seed_voice_api.py` 和 `src/tests/test_seed_voice_flow.py`。

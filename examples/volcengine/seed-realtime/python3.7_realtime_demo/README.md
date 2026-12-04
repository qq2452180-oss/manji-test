# Seed Realtime Python Demo

这是一个 Python 示例，用于演示国内 Seed Realtime / VS2T `1.3.0.0` 的实时语音对话和视频理解能力。示例默认开启麦克风、摄像头和本地预览窗口；联网搜索和图搜默认关闭，按需配置后再开启。

## 快速开始

1. 安装系统依赖：

   ```bash
   brew install ffmpeg portaudio
   ```

2. 安装 Python 依赖：

   ```bash
   python3 -m pip install -r requirements.txt
   ```

   如需使用麦克风输入和本地播放，还需要安装 PyAudio：

   ```bash
   python3 -m pip install PyAudio
   ```

3. 配置鉴权，推荐使用环境变量：

   ```bash
   export VOLC_API_KEY="your-api-key"
   ```

   也可以把 Key 写入 `config.toml` 的 `[auth].api_key`，但不建议把带 Key 的配置提交到代码仓库。

4. 运行实时麦克风模式：

   ```bash
   python3 main.py
   ```

5. 使用音频文件测试：

   ```bash
   python3 main.py --audio ./whoareyou.wav
   ```

   音频文件模式下会把收到的下行音频保存为 `output.pcm`。

## 示例能力

- 建立 Seed Realtime WebSocket 连接：`wss://openspeech.bytedance.com/api/v3/realtime`。
- 使用 `session.model = "1.3.0.0"`。
- 麦克风实时上行音频，或使用 `--audio` 发送本地 WAV/PCM 文件。
- 摄像头默认开启，按 `fps = 2` 发送 `input_image_buffer.append` 图片帧给模型。
- 本地预览窗口默认开启，预览窗口由 `ffplay` 独立打开摄像头，默认 `preview_fps = 30`。
- 支持本地图片或图片目录代替摄像头输入。
- 支持本地 Function Calling 示例工具。
- 支持联网搜索和图搜配置，但默认关闭。
- 接收并打印 ASR、文本、音频、Function Calling、`response.canceled`、`response.done` 等下行事件。
- 不发送上行 `response.cancel`；客户端主动打断已废弃，应以服务端下行 `response.canceled` 作为停止当前播报的信号。

## 环境要求

| 项目 | 说明 |
| --- | --- |
| Python | Python 3.7 或更高版本 |
| Python 依赖 | `websockets`；Python 3.10 及以下还需要 `tomli` |
| 音频 | 麦克风输入和本地播放需要 PyAudio |
| 摄像头 | 需要本机有可用摄像头权限 |
| 视频工具 | 摄像头采集和预览需要 `ffmpeg` / `ffplay` |

macOS 首次打开摄像头时，系统可能弹出终端或 IDE 的摄像头权限授权。若没有弹窗但摄像头不可用，请在系统设置中检查终端/IDE 的摄像头权限。

## 配置说明

配置文件为 `config.toml`。

```toml
[auth]
api_key = ""

[session]
model = "1.3.0.0"
instructions = "你是一个实时语音助手，请用自然、简洁的中文回答用户。"
speaker = "zh_female_xiaohe_jupiter_bigtts"
asr_format = ""
tts_format = ""

[video]
enabled = true
preview = true
fps = 2
preview_fps = 30
capture_fps = 30
pixel_format = "nv12"
width = 720
height = 1280
camera_device = "0"
ffmpeg_path = "ffmpeg"
ffplay_path = "ffplay"
image = ""
image_dir = ""

[web_search]
enabled = false
api_key = ""

[visual_search]
enabled = false
api_key = ""
count = 5

[endpoint]
url = "wss://openspeech.bytedance.com/api/v3/realtime"
```

### 常用参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `auth.api_key` | `""` | 服务鉴权 Key。推荐通过 `VOLC_API_KEY` 环境变量传入。 |
| `session.model` | `"1.3.0.0"` | Seed Realtime / VS2T 模型版本。 |
| `session.instructions` | 中文实时语音助手提示词 | 系统提示词，可按业务场景修改。 |
| `session.speaker` | `zh_female_xiaohe_jupiter_bigtts` | TTS 音色。 |
| `session.asr_format` | `""` | 留空使用代码默认值；音频文件模式会自动改为 PCM。 |
| `session.tts_format` | `""` | 留空使用代码默认值。麦克风播放建议使用 `pcm_s16le`。 |
| `video.enabled` | `true` | 是否开启图像上行。关闭后只进行语音对话。 |
| `video.preview` | `true` | 是否弹出本地摄像头预览窗口。 |
| `video.fps` | `2` | 发给模型的图片帧率，建议保持 2。 |
| `video.preview_fps` | `30` | 本地预览帧率，只影响本机观看体验；机器性能较弱时可改为 15。 |
| `video.capture_fps` | `30` | 摄像头硬件采集帧率。macOS 摄像头通常支持 15 或 30。 |
| `video.pixel_format` | `"nv12"` | macOS AVFoundation 常见像素格式；如设备不支持，可改为空字符串或设备支持的格式。 |
| `video.width` / `video.height` | `720` / `1280` | 上行图片画布尺寸；会等比缩放并补黑边。 |
| `video.camera_device` | `"0"` | 摄像头设备编号。 |
| `video.image` / `video.image_dir` | `""` | 配置后不打开摄像头，改为发送本地图片或图片目录。 |
| `web_search.enabled` | `false` | 是否开启联网搜索。开启后使用 `web_global_api`。 |
| `visual_search.enabled` | `false` | 是否开启图搜。开启后使用 `web_global_api`。 |
| `visual_search.count` | `5` | 图搜数量，上限为 5。 |
| `endpoint.url` | 正式 WSS 地址 | Seed Realtime WebSocket 地址。 |

## 摄像头与预览

摄像头链路分为两部分：

- 发给模型：`ffmpeg` 采集摄像头，按 `video.fps` 限流后发送 `input_image_buffer.append`。
- 本地预览：`ffplay` 独立打开摄像头，按 `video.preview_fps` 显示画面。

这两个链路互不依赖。关闭预览窗口不会中断语音通话和图像上行。如果客户机器性能较弱，建议把 `preview_fps` 改为 15；不需要预览时可设置 `preview = false`。

查看 macOS 摄像头设备：

```bash
ffmpeg -f avfoundation -list_devices true -i ""
```

如果摄像头不方便打开，可以改用图片输入：

```toml
[video]
enabled = true
image = "/absolute/path/to/image.jpg"
# 或
image_dir = "/absolute/path/to/images"
```

## 下行事件说明

客户端应重点处理以下事件：

| 事件 | 作用 |
| --- | --- |
| `response.created` | 服务端开始生成本轮回复，可切换到播报态。 |
| `response.canceled` | 当前回复被服务端取消，应停止当前播报并清理未播放音频。 |
| `response.done` | 本轮用量统计返回，主要读取 `response.usage.total_tokens` 和 `response.usage.duration_details`。 |
| `response.output_text.delta` / `done` | 模型文本增量和最终文本。 |
| `response.output_audio.started` / `delta` / `done` | TTS 音频开始、增量和结束。 |
| `conversation.item.input_audio_transcription.*` | ASR 识别开始、增量、完成或失败。 |

真实事件示例：

```json
{
  "question_id": "58643878275799810",
  "type": "response.created",
  "event_id": "event_44"
}
```

```json
{
  "event_id": "event_91",
  "question_id": "58643878275799810",
  "type": "response.canceled"
}
```

```json
{
  "type": "response.done",
  "event_id": "event_93",
  "response": {
    "usage": {
      "total_tokens": 12710,
      "input_tokens": 6777,
      "output_tokens": 215,
      "input_token_details": {
        "text_tokens": 4155,
        "audio_tokens": 72,
        "image_tokens": 2550,
        "cached_tokens": 5718,
        "cached_tokens_details": {
          "text_tokens": 5718,
          "audio_tokens": 0,
          "image_tokens": 0
        }
      },
      "output_token_details": {
        "text_tokens": 60,
        "audio_tokens": 155
      },
      "duration_details": {
        "vision_duration_ms": 12000,
        "audio_duration_ms": 2000
      }
    }
  }
}
```

## 联网搜索与图搜

联网搜索和图搜默认关闭：

```toml
[web_search]
enabled = false
api_key = ""

[visual_search]
enabled = false
api_key = ""
count = 5
```

开启后，两者都使用 `web_global_api`。图搜 `count` 最大为 5，代码会对超过 5 的配置做上限保护。

## AI / 代码助手集成摘要

如果把本示例交给 AI 或代码助手二次开发，请保持以下约束：

- 不要发送上行 `response.cancel`，该事件已废弃。
- 使用 `response.created`、`response.canceled`、`response.done` 驱动聆听态和播报态。
- `response.done` 是用量统计事件，不代表音频播放完成；音频结束看 `response.output_audio.done`。
- 图像上行使用 `input_image_buffer.append`，图片为 JPEG 原始字节的 base64，包含 `event_id` 和 `frame_id`。
- 模型图像帧率由 `video.fps` 控制，默认 2 FPS；本地预览帧率由 `video.preview_fps` 控制，默认 30 FPS。
- 联网搜索和图搜默认关闭；开启后只使用 `web_global_api`。
- 不要把 API Key、搜索 Key、TOS 凭证等写入源码、README、日志或提交历史。

## 常见问题

### 摄像头打不开

先检查设备列表和权限：

```bash
ffmpeg -f avfoundation -list_devices true -i ""
```

如果设备不支持当前帧率或像素格式，可尝试：

```toml
capture_fps = 15
pixel_format = ""
```

### 预览窗口卡顿

预览窗口由 `ffplay` 独立打开摄像头。可以把预览帧率降到 15：

```toml
preview_fps = 15
```

### 不需要视频能力

关闭图像上行：

```toml
[video]
enabled = false
```

### macOS Continuity Camera warning

如果日志出现：

```text
WARNING: Add NSCameraUseContinuityCameraDeviceType to your Info.plist ...
```

这是 macOS 对连续互通摄像头的提示，不影响普通摄像头采集。

## 主要文件

| 文件 | 说明 |
| --- | --- |
| `main.py` | 启动、会话生命周期、音频采集播放和下行事件处理。 |
| `realtime_client.py` | WebSocket 客户端和上行事件封装。 |
| `config.py` | `config.toml` 解析和默认值覆盖。 |
| `video.py` | 摄像头采集、图片输入和本地预览。 |
| `tools.py` | Function Calling 示例工具。 |


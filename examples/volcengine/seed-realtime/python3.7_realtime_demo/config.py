from __future__ import annotations

from dataclasses import dataclass, field
import os
from pathlib import Path
from typing import Any, Dict, Union

try:
    import tomllib
except ModuleNotFoundError:  # Python < 3.11
    import tomli as tomllib


DEFAULT_PCM = "pcm"
PCM_S16LE = "pcm_s16le"
OGG_OPUS = "ogg_opus"
SPEECH_OPUS = "speech_opus"


@dataclass
class DemoConfig:
    api_key: str = ""
    search_api_key: str = ""
    model: str = "1.3.0.0"
    instructions: str = "你是一个实时语音助手，请用自然、简洁的中文回答用户。"
    speaker: str = "zh_male_xiaotian_jupiter_bigtts"
    asr_format: str = DEFAULT_PCM
    tts_format: str = PCM_S16LE
    endpoint_url: str = "wss://openspeech.bytedance.com/api/v3/realtime"
    video_enabled: bool = True
    video_preview: bool = True
    video_fps: int = 2
    video_preview_fps: int = 30
    video_capture_fps: int = 30
    video_pixel_format: str = "nv12"
    video_width: int = 720
    video_height: int = 1280
    video_camera_device: str = "0"
    video_ffmpeg_path: str = "ffmpeg"
    video_ffplay_path: str = "ffplay"
    video_image: str = ""
    video_image_dir: str = ""
    web_search_enabled: bool = False
    web_search_api_key: str = ""
    visual_search_enabled: bool = False
    visual_search_api_key: str = ""
    visual_search_count: int = 5
    raw: Dict[str, Any] = field(default_factory=dict)


def _section(data: Dict[str, Any], name: str) -> Dict[str, Any]:
    value = data.get(name)
    if isinstance(value, dict):
        return value
    return {}


def load_config(path: Union[str, Path] = "config.toml") -> DemoConfig:
    config_path = Path(path)
    with config_path.open("rb") as f:
        data = tomllib.load(f)

    auth = _section(data, "auth")
    search = _section(data, "search")
    session = _section(data, "session")
    video = _section(data, "video")
    web_search = _section(data, "web_search")
    visual_search = _section(data, "visual_search")
    endpoint = _section(data, "endpoint")

    cfg = DemoConfig(raw=data)
    cfg.api_key = auth.get("api_key") or cfg.api_key
    cfg.api_key = cfg.api_key or os.getenv("VOLC_API_KEY", "") or os.getenv("VOLCENGINE_SPEECH_API_KEY", "")
    cfg.search_api_key = search.get("api_key") or cfg.search_api_key
    cfg.model = session.get("model") or cfg.model
    cfg.instructions = session.get("instructions") or cfg.instructions
    cfg.speaker = session.get("speaker") or cfg.speaker
    cfg.asr_format = session.get("asr_format") or cfg.asr_format
    cfg.tts_format = session.get("tts_format") or cfg.tts_format
    cfg.endpoint_url = endpoint.get("url") or cfg.endpoint_url
    cfg.video_enabled = bool(video.get("enabled", cfg.video_enabled))
    cfg.video_preview = bool(video.get("preview", cfg.video_preview))
    cfg.video_fps = int(video.get("fps") or cfg.video_fps)
    cfg.video_preview_fps = int(video.get("preview_fps") or cfg.video_preview_fps)
    cfg.video_capture_fps = int(video.get("capture_fps") or cfg.video_capture_fps)
    cfg.video_pixel_format = str(video.get("pixel_format") or cfg.video_pixel_format)
    cfg.video_width = int(video.get("width") or cfg.video_width)
    cfg.video_height = int(video.get("height") or cfg.video_height)
    cfg.video_camera_device = str(video.get("camera_device") or cfg.video_camera_device)
    cfg.video_ffmpeg_path = str(video.get("ffmpeg_path") or cfg.video_ffmpeg_path)
    cfg.video_ffplay_path = str(video.get("ffplay_path") or cfg.video_ffplay_path)
    cfg.video_image = str(video.get("image") or cfg.video_image)
    cfg.video_image_dir = str(video.get("image_dir") or cfg.video_image_dir)
    cfg.web_search_enabled = bool(web_search.get("enabled", cfg.web_search_enabled))
    cfg.web_search_api_key = str(web_search.get("api_key") or cfg.web_search_api_key)
    cfg.visual_search_enabled = bool(visual_search.get("enabled", cfg.visual_search_enabled))
    cfg.visual_search_api_key = str(visual_search.get("api_key") or cfg.visual_search_api_key)
    cfg.visual_search_count = min(5, int(visual_search.get("count") or cfg.visual_search_count))
    return cfg

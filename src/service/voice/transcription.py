"""使用千问 ASR 将一段 WAV 录音转为文字。"""

import base64
import os

from openai import OpenAI


def transcribe_audio(wav: bytes) -> str:
    encoded = base64.b64encode(wav).decode("ascii")
    audio_input = {
        "type": "input_audio",
        "input_audio": {"data": f"data:audio/wav;base64,{encoded}"},
    }
    with OpenAI(
        api_key=os.environ["API_KEY"],
        base_url=os.environ["BASE_URL"],
        timeout=60,
        max_retries=0,
    ) as client:
        result = client.chat.completions.create(
            model="qwen3-asr-flash",
            messages=[{"role": "user", "content": [audio_input]}],
        )
    return (result.choices[0].message.content or "").strip()

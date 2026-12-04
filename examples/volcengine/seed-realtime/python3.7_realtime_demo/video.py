from __future__ import annotations

import asyncio
import shutil
import subprocess
from pathlib import Path
from typing import List, Optional

from config import DemoConfig


SOI = b"\xff\xd8"
EOI = b"\xff\xd9"


class VideoPreview:
    def __init__(self, cfg: DemoConfig):
        self.cfg = cfg
        self.proc: Optional[subprocess.Popen] = None
        self.queue: "asyncio.Queue[Optional[bytes]]" = asyncio.Queue(maxsize=2)
        self.writer_task: Optional[asyncio.Task] = None

    def start(self, fps: Optional[int] = None) -> None:
        if not self.cfg.video_preview:
            return
        ffplay = shutil.which(self.cfg.video_ffplay_path)
        if not ffplay:
            print("[video] preview disabled: ffplay not found")
            return
        preview_fps = fps or self.cfg.video_fps or 2
        args = [
            ffplay,
            "-hide_banner",
            "-loglevel",
            "error",
            "-fflags",
            "nobuffer",
            "-flags",
            "low_delay",
            "-framerate",
            str(preview_fps),
            "-f",
            "mjpeg",
            "-i",
            "pipe:0",
            "-window_title",
            "Seed Realtime Camera Preview",
        ]
        try:
            self.proc = subprocess.Popen(args, stdin=subprocess.PIPE)
            self.writer_task = asyncio.create_task(self._writer())
            print(f"[video] preview window enabled fps={preview_fps}")
        except Exception as exc:
            print(f"[video] preview disabled: {exc}")
            self.proc = None

    async def _writer(self) -> None:
        while True:
            jpeg_data = await self.queue.get()
            if jpeg_data is None:
                return
            if not self.proc or not self.proc.stdin:
                return
            try:
                self.proc.stdin.write(jpeg_data)
                self.proc.stdin.flush()
            except Exception as exc:
                print(f"[video] preview write failed: {exc}")
                return

    def write(self, jpeg_data: bytes) -> None:
        if not self.proc or not jpeg_data:
            return
        frame = bytes(jpeg_data)
        if self.queue.full():
            try:
                self.queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            self.queue.put_nowait(frame)
        except asyncio.QueueFull:
            pass

    def close(self) -> None:
        if self.writer_task and not self.writer_task.done():
            try:
                self.queue.put_nowait(None)
            except asyncio.QueueFull:
                self.writer_task.cancel()
            self.writer_task = None
        if not self.proc:
            return
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.terminate()
        except Exception:
            pass
        self.proc = None


class VideoSender:
    def __init__(self, cfg: DemoConfig, client):
        self.cfg = cfg
        self.client = client
        self.running = True
        self.frame_id = 0
        self.preview = VideoPreview(cfg)

    async def run(self) -> None:
        if not self.cfg.video_enabled:
            return
        try:
            if self.cfg.video_image or self.cfg.video_image_dir:
                await self._send_image_files()
            else:
                await self._send_camera()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print(f"[video] sender disabled: {exc}")
        finally:
            self.preview.close()

    def stop(self) -> None:
        self.running = False
        self.preview.close()

    async def _send_image_files(self) -> None:
        paths = self._image_paths()
        if not paths:
            raise RuntimeError("no image files found")
        print(f"[video] using image files, count={len(paths)}, fps={self.cfg.video_fps}")
        interval = 1 / max(1, self.cfg.video_fps)
        self.preview.start(self.cfg.video_fps)
        while self.running:
            for path in paths:
                if not self.running:
                    return
                jpeg_data = await self._load_image_as_jpeg(path)
                await self._send_frame(jpeg_data, path.name)
                await asyncio.sleep(interval)

    async def _send_camera(self) -> None:
        ffmpeg = shutil.which(self.cfg.video_ffmpeg_path)
        if not ffmpeg:
            raise RuntimeError("ffmpeg not found; install ffmpeg or configure video.image/video.image_dir")
        args = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "avfoundation",
            "-framerate",
            str(self.cfg.video_capture_fps),
        ]
        if self.cfg.video_pixel_format:
            args.extend(["-pixel_format", self.cfg.video_pixel_format])
        video_filter = f"fps={self.cfg.video_fps}," + self._video_scale_filter()
        args.extend(
            [
                "-i",
                self.cfg.video_camera_device,
                "-vf",
                video_filter,
                "-q:v",
                "5",
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "pipe:1",
            ]
        )
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        preview_fps = self._effective_preview_fps()
        print(
            f"[video] using camera device={self.cfg.video_camera_device} "
            f"capture_fps={self.cfg.video_capture_fps} "
            f"send_fps={self.cfg.video_fps} preview={self.cfg.video_preview} "
            f"preview_fps={preview_fps} "
            f"size={self.cfg.video_width}x{self.cfg.video_height}"
        )
        self.preview.close()
        self.preview = self._start_camera_preview(preview_fps)
        loop = asyncio.get_event_loop()
        next_send = loop.time()
        send_interval = 1 / max(1, self.cfg.video_fps)
        try:
            assert proc.stdout is not None
            while self.running:
                jpeg_data = await read_next_jpeg(proc.stdout)
                now = loop.time()
                if now >= next_send:
                    await self._send_frame(jpeg_data, "camera")
                    next_send = now + send_interval
        finally:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=2)
            except asyncio.TimeoutError:
                proc.kill()

    async def _send_frame(self, jpeg_data: bytes, source: str) -> None:
        self.frame_id += 1
        frame_id = f"frame_{self.frame_id}"
        await self.client.input_image_append(jpeg_data, frame_id)
        print(f"[video] sent {frame_id} source={source} jpeg_bytes={len(jpeg_data)}")

    def _effective_preview_fps(self) -> int:
        fps = self.cfg.video_preview_fps or self.cfg.video_capture_fps or 30
        if self.cfg.video_capture_fps > 0:
            fps = min(fps, self.cfg.video_capture_fps)
        return max(1, fps)

    def _start_camera_preview(self, fps: int) -> VideoPreview:
        preview = VideoPreview(self.cfg)
        if not self.cfg.video_preview:
            return preview
        ffplay = shutil.which(self.cfg.video_ffplay_path)
        if not ffplay:
            print("[video] preview disabled: ffplay not found")
            return preview
        args = [
            ffplay,
            "-hide_banner",
            "-loglevel",
            "error",
            "-fflags",
            "nobuffer",
            "-flags",
            "low_delay",
            "-f",
            "avfoundation",
            "-framerate",
            str(fps),
        ]
        if self.cfg.video_pixel_format:
            args.extend(["-pixel_format", self.cfg.video_pixel_format])
        args.extend(
            [
                "-i",
                self.cfg.video_camera_device,
                "-vf",
                self._video_scale_filter(),
                "-window_title",
                "Seed Realtime Camera Preview",
            ]
        )
        try:
            preview.proc = subprocess.Popen(args)
            print(f"[video] preview window enabled camera_fps={fps}")
        except Exception as exc:
            print(f"[video] preview disabled: {exc}")
            preview.proc = None
        return preview

    def _video_scale_filter(self) -> str:
        return (
            f"scale={self.cfg.video_width}:{self.cfg.video_height}:"
            "force_original_aspect_ratio=decrease,"
            f"pad={self.cfg.video_width}:{self.cfg.video_height}:(ow-iw)/2:(oh-ih)/2:black"
        )

    def _image_paths(self) -> List[Path]:
        paths: List[Path] = []
        if self.cfg.video_image:
            paths.append(Path(self.cfg.video_image))
        if self.cfg.video_image_dir:
            root = Path(self.cfg.video_image_dir)
            for child in root.iterdir():
                if child.is_file() and child.suffix.lower() in (".jpg", ".jpeg", ".png"):
                    paths.append(child)
        return sorted(paths)

    async def _load_image_as_jpeg(self, path: Path) -> bytes:
        ffmpeg = shutil.which(self.cfg.video_ffmpeg_path)
        if not ffmpeg:
            if path.suffix.lower() in (".jpg", ".jpeg"):
                return path.read_bytes()
            raise RuntimeError(f"ffmpeg not found and {path} is not JPEG")
        args = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(path),
            "-vf",
            (
                f"scale={self.cfg.video_width}:{self.cfg.video_height}:"
                "force_original_aspect_ratio=decrease,"
                f"pad={self.cfg.video_width}:{self.cfg.video_height}:(ow-iw)/2:(oh-ih)/2:black"
            ),
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ]
        proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            detail = proc.stderr.decode("utf-8", errors="replace")
            raise RuntimeError(f"ffmpeg image convert failed: {detail}")
        return proc.stdout


async def read_next_jpeg(reader: asyncio.StreamReader) -> bytes:
    buf = bytearray()
    while True:
        start = buf.find(SOI)
        if start >= 0:
            if start:
                del buf[:start]
            end = buf.find(EOI, 2)
            if end >= 0:
                end += len(EOI)
                frame = bytes(buf[:end])
                del buf[:end]
                return frame
        elif len(buf) > 1:
            del buf[:-1]

        chunk = await reader.read(64 * 1024)
        if not chunk:
            raise EOFError("camera stream ended")
        buf.extend(chunk)
        if len(buf) > 16 * 1024 * 1024:
            del buf[:-1024]

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
UnipusAI-Helper 本地免费 TTS 服务（Edge-TTS 优先 + Windows SAPI5 离线兜底）

兼容油猴脚本两种配置方式：
1. 自定义 HTTP TTS（推荐）：
   POST http://127.0.0.1:18765/tts
   Body: {"text": "...", "voice": "...", "model": "..."}
2. OpenAI 兼容 TTS：
   POST http://127.0.0.1:18765/v1/audio/speech
   Body: {"input": "...", "voice": "...", "model": "..."}

健康检查：
   GET http://127.0.0.1:18765/health
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Tuple

HOST = os.environ.get("UNIPUS_TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("UNIPUS_TTS_PORT", "18765"))
DEFAULT_EDGE_VOICE = os.environ.get("UNIPUS_TTS_VOICE", "en-US-AriaNeural")
TTS_PROXY = os.environ.get("UNIPUS_TTS_PROXY", "").strip()
CACHE_LIMIT = 64
WORDS_PER_SECOND = 2.4

SAPI_TTS_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $synth.Rate = 0 } catch { }
$installed = @($synth.GetInstalledVoices())

$candidates = New-Object System.Collections.ArrayList
if ($env:UNIPUS_TTS_VOICE) { [void]$candidates.Add($env:UNIPUS_TTS_VOICE) }
foreach ($item in $installed) {
  if ($item.Enabled -and $item.VoiceInfo.Culture.Name -like 'en*') {
    [void]$candidates.Add($item.VoiceInfo.Name)
  }
}
foreach ($item in $installed) {
  if ($item.Enabled) { [void]$candidates.Add($item.VoiceInfo.Name) }
}

foreach ($name in $candidates) {
  if (-not $name) { continue }
  try { $synth.SelectVoice($name); break } catch { }
}

$text = [System.IO.File]::ReadAllText($env:UNIPUS_TTS_TEXT, [System.Text.Encoding]::UTF8)
$synth.SetOutputToWaveFile($env:UNIPUS_TTS_OUT)
$synth.Speak($text)
$synth.SetOutputToNull()
$synth.Dispose()
"""


def has_edge_tts() -> bool:
    try:
        import edge_tts  # noqa: F401
        return True
    except Exception:
        return False


def prepare_text(text: str, max_seconds: float = 110.0) -> str:
    raw = (text or "").replace("\r", "\n")
    raw = re.sub(r"^[ \t]*```[a-zA-Z]*[ \t]*$", "", raw, flags=re.M)
    raw = re.sub(r"```", " ", raw)
    raw = re.sub(r"[*_`#>]+", " ", raw)

    kept = []
    for line in raw.split("\n"):
        line = line.strip()
        if not line:
            continue
        if not re.search(r"[A-Za-z0-9\u4e00-\u9fa5]", line):
            continue
        line = re.sub(r"^[\s\-–—•\d]+[.、)）:：]\s*", "", line)
        kept.append(line)

    spoken = " ".join(kept)
    # 剥离中文括注说明（如 "(中文解释)"），但若整段都是中文则保留
    if re.search(r"[A-Za-z]{2}", spoken):
        spoken = re.sub(r"[（(][^）)]*[\u4e00-\u9fa5][^）)]*[）)]", " ", spoken)
    spoken = re.sub(r"\s+", " ", spoken).strip()
    if not spoken:
        return ""

    budget = int(max(15.0, float(max_seconds or 0)) * WORDS_PER_SECOND)
    words = spoken.split()
    if len(words) <= budget:
        return spoken
    clipped = " ".join(words[:budget])
    end = max(clipped.rfind(". "), clipped.rfind("! "), clipped.rfind("? "))
    if end >= len(clipped) * 0.6:
        clipped = clipped[: end + 1]
    return clipped.strip()


def resolve_edge_voice(requested: str, text: str) -> str:
    req = (requested or "").strip()
    if req and "Neural" in req:
        return req
    if not re.search(r"[A-Za-z]{2}", text) and re.search(r"[\u4e00-\u9fa5]", text):
        return "zh-CN-XiaoxiaoNeural"
    return DEFAULT_EDGE_VOICE


def resolve_sapi_voice(requested: str) -> str:
    req = (requested or "").strip()
    # 忽略 OpenAI / SiliconFlow / Edge 音色名，让 SAPI 自动选择本机英文语音
    if not req or "Neural" in req or ":" in req or req.lower() in {
        "alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer", "verse"
    }:
        return ""
    return req


class LocalTTSEngine:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cache: OrderedDict[str, Tuple[str, bytes]] = OrderedDict()
        self._edge_failures = 0

    def synthesize(self, text: str, voice: str = "") -> Tuple[str, bytes, str]:
        spoken = prepare_text(text)
        if not spoken:
            raise ValueError("待合成文本为空")

        cache_key = hashlib.md5(f"{spoken}|{voice}".encode("utf-8")).hexdigest()
        with self._lock:
            cached = self._cache.get(cache_key)
            if cached is not None:
                self._cache.move_to_end(cache_key)
                return cached[0], cached[1], "cache"

        errors = []
        if has_edge_tts() and self._edge_failures < 3:
            try:
                data = self._synth_edge(spoken, resolve_edge_voice(voice, spoken))
                self._edge_failures = 0
                self._put_cache(cache_key, "audio/mpeg", data)
                return "audio/mpeg", data, "edge-tts"
            except Exception as exc:
                self._edge_failures += 1
                errors.append(f"edge-tts: {exc}")

        try:
            data = self._synth_sapi(spoken, resolve_sapi_voice(voice))
            self._put_cache(cache_key, "audio/wav", data)
            return "audio/wav", data, "sapi5"
        except Exception as exc:
            errors.append(f"sapi5: {exc}")

        raise RuntimeError("; ".join(errors) or "没有可用的 TTS 引擎")

    def _put_cache(self, key: str, content_type: str, data: bytes) -> None:
        with self._lock:
            self._cache[key] = (content_type, data)
            self._cache.move_to_end(key)
            while len(self._cache) > CACHE_LIMIT:
                self._cache.popitem(last=False)

    def _synth_edge(self, text: str, voice: str) -> bytes:
        import edge_tts

        path = os.path.join(
            tempfile.gettempdir(),
            f"unipus_local_tts_{int(time.time() * 1000)}_{random.randint(100, 999)}.mp3",
        )
        kwargs = {}
        if TTS_PROXY:
            kwargs["proxy"] = TTS_PROXY

        async def _run() -> None:
            try:
                comm = edge_tts.Communicate(text, voice, **kwargs)
            except TypeError:
                comm = edge_tts.Communicate(text, voice)
            await asyncio.wait_for(comm.save(path), timeout=20.0)

        try:
            asyncio.run(_run())
            with open(path, "rb") as f:
                data = f.read()
            if not data:
                raise RuntimeError("edge-tts 返回空音频")
            return data
        finally:
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass

    def _synth_sapi(self, text: str, voice: str) -> bytes:
        powershell = shutil.which("powershell") or shutil.which("pwsh")
        if not powershell:
            raise RuntimeError("未找到 PowerShell，无法使用 Windows SAPI5")

        stamp = f"{int(time.time() * 1000)}_{random.randint(100, 999)}"
        txt_path = os.path.join(tempfile.gettempdir(), f"unipus_sapi_{stamp}.txt")
        wav_path = os.path.join(tempfile.gettempdir(), f"unipus_sapi_{stamp}.wav")
        with open(txt_path, "w", encoding="utf-8") as f:
            f.write(text)

        env = dict(os.environ)
        env["UNIPUS_TTS_TEXT"] = txt_path
        env["UNIPUS_TTS_OUT"] = wav_path
        env["UNIPUS_TTS_VOICE"] = voice
        creation_flags = 0x08000000 if os.name == "nt" else 0
        try:
            proc = subprocess.run(
                [
                    powershell,
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    SAPI_TTS_SCRIPT,
                ],
                capture_output=True,
                timeout=180,
                env=env,
                creationflags=creation_flags,
            )
            if proc.returncode != 0:
                raw_err = proc.stderr or proc.stdout or b""
                detail = raw_err.decode("utf-8", errors="ignore").strip()
                raise RuntimeError(detail[:200] or f"PowerShell 退出码 {proc.returncode}")
            with open(wav_path, "rb") as f:
                data = f.read()
            if not data:
                raise RuntimeError("SAPI5 返回空 WAV 音频")
            return data
        finally:
            for p in (txt_path, wav_path):
                try:
                    if os.path.exists(p):
                        os.remove(p)
                except OSError:
                    pass


ENGINE = LocalTTSEngine()


class TTSHandler(BaseHTTPRequestHandler):
    def _send_cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._send_cors()
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0] in ("/", "/health"):
            payload = json.dumps(
                {
                    "ok": True,
                    "service": "UnipusAI-Helper Local TTS",
                    "edge_tts": has_edge_tts(),
                    "sapi5": os.name == "nt",
                    "endpoint": f"http://{HOST}:{PORT}/tts",
                },
                ensure_ascii=False,
            ).encode("utf-8")
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(404)
        self._send_cors()
        self.end_headers()

    def do_POST(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        if route not in ("/tts", "/v1/audio/speech", "/audio/speech"):
            self.send_response(404)
            self._send_cors()
            self.end_headers()
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(max(0, length))
            body = json.loads(raw.decode("utf-8") or "{}")
            text = str(body.get("text") or body.get("input") or "").strip()
            voice = str(body.get("voice") or "").strip()
            if not text:
                raise ValueError("缺少 text/input 参数")

            content_type, audio_bytes, backend = ENGINE.synthesize(text, voice)
            preview = text.replace("\n", " ")[:60]
            print(
                f"[TTS] {backend} 合成成功 ({len(audio_bytes)} 字节, {content_type}) - \"{preview}...\"",
                flush=True,
            )
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(audio_bytes)))
            self.end_headers()
            self.wfile.write(audio_bytes)
        except Exception as exc:
            msg = str(exc)
            print(f"[TTS] 合成失败: {msg}", file=sys.stderr, flush=True)
            err = json.dumps({"error": msg}, ensure_ascii=False).encode("utf-8")
            self.send_response(500)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), TTSHandler)
    engines = []
    if has_edge_tts():
        engines.append(f"edge-tts ({DEFAULT_EDGE_VOICE})")
    if os.name == "nt":
        engines.append("Windows SAPI5 (离线兜底)")
    print("============================================================", flush=True)
    print(f" UnipusAI-Helper 本地免费 TTS 服务已启动", flush=True)
    print(f" 地址: http://{HOST}:{PORT}/tts", flush=True)
    print(f" 引擎: {' -> '.join(engines) or '无'}", flush=True)
    print(" 请保持此窗口打开；在油猴脚本设置中选「本地免费 TTS」即可。", flush=True)
    print("============================================================", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[TTS] 已停止服务", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

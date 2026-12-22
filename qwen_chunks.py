# -*- coding: utf-8 -*-
"""Qwen3-TTS 分段：按句子切成约 10 秒的小段，逐段合成后再拼回一条音频。"""
from __future__ import annotations

import io
import math
import re
import sys
import wave
from array import array

TARGET_SECONDS = 10.0
# 句子边界优先会留下打包余量；按实测语速取 84，成段通常约 9–13 秒。
MAX_CHUNK_WEIGHT = 84.0
CROSSFADE_MS = 25
SENTENCE_END = "!?。！？…"
SENTENCE_CLOSERS = "\"')]}”’）】》」』"


def _char_weight(ch: str) -> float:
    if ch.isspace():
        return 0.25
    if ord(ch) >= 0x2E80:
        return 1.0
    return 0.45


def _text_weight(text: str) -> float:
    return sum(_char_weight(ch) for ch in text)


def _join(left: str, right: str) -> str:
    if not left:
        return right
    if not right:
        return left
    if (ord(left[-1]) >= 0x2E80 and ord(right[0]) >= 0x2E80) or \
            left[-1].isspace() or right[0].isspace():
        return left + right
    return left + " " + right


def _is_period_end(text: str, index: int) -> bool:
    if text[index] != ".":
        return False
    if 0 < index < len(text) - 1 and text[index - 1].isdigit() and text[index + 1].isdigit():
        return False
    return index + 1 == len(text) or text[index + 1].isspace()


def _split_sentences(text: str) -> list[str]:
    pieces: list[str] = []
    buf: list[str] = []
    index = 0
    while index < len(text):
        ch = text[index]
        buf.append(ch)
        if ch == "\n" or ch in SENTENCE_END or _is_period_end(text, index):
            while index + 1 < len(text):
                nxt = text[index + 1]
                if nxt in SENTENCE_END or nxt in SENTENCE_CLOSERS or _is_period_end(text, index + 1):
                    index += 1
                    buf.append(nxt)
                else:
                    break
            piece = "".join(buf).strip()
            if piece:
                pieces.append(piece)
            buf = []
        index += 1
    tail = "".join(buf).strip()
    if tail:
        pieces.append(tail)
    return pieces


def _split_token(token: str, budget: float) -> list[str]:
    result: list[str] = []
    cur = ""
    for ch in token:
        if cur and _text_weight(cur + ch) > budget:
            result.append(cur)
            cur = ""
        cur += ch
    if cur:
        result.append(cur)
    return result


def _split_by_words(piece: str, budget: float) -> list[str]:
    result: list[str] = []
    cur = ""
    for word in piece.split():
        if _text_weight(word) > budget:
            if cur:
                result.append(cur)
                cur = ""
            parts = _split_token(word, budget)
            result.extend(parts[:-1])
            cur = parts[-1]
            continue
        candidate = _join(cur, word)
        if cur and _text_weight(candidate) > budget:
            result.append(cur)
            cur = word
        else:
            cur = candidate
    if cur:
        result.append(cur)
    return result


def _split_long_piece(piece: str, budget: float) -> list[str]:
    if _text_weight(piece) <= budget:
        return [piece]
    clauses = [part.strip() for part in
               re.findall(r"[^,，、：:；;—]+(?:[,，、：:；;—]+|$)", piece) if part.strip()]
    result: list[str] = []
    cur = ""
    for clause in clauses or [piece]:
        if _text_weight(clause) > budget:
            if cur:
                result.append(cur)
                cur = ""
            result.extend(_split_by_words(clause, budget))
            continue
        candidate = _join(cur, clause)
        if cur and _text_weight(candidate) > budget:
            result.append(cur)
            cur = clause
        else:
            cur = candidate
    if cur:
        result.append(cur)
    return result


def split_text_for_tts(text: str, max_weight: float = MAX_CHUNK_WEIGHT) -> list[str]:
    """优先在句末切开，长句再按逗号/分号/破折号和词边界切；每段权重不超过服务端单次上限。"""
    raw = (text or "").strip()
    if not raw:
        return []
    budget = max(16.0, float(max_weight))
    pieces: list[str] = []
    for sentence in _split_sentences(raw):
        pieces.extend(_split_long_piece(sentence, budget))
    chunks: list[str] = []
    cur = ""
    for part in pieces:
        candidate = _join(cur, part)
        if cur and _text_weight(candidate) > budget:
            chunks.append(cur)
            cur = part
        else:
            cur = candidate
    if cur:
        chunks.append(cur)
    return chunks


def merge_wav_bytes(parts: list[bytes], crossfade_ms: int = CROSSFADE_MS) -> bytes:
    """把同格式的 16-bit PCM WAV 首尾交叠拼接；交叠区保留两段各自的底噪。"""
    parts = [part for part in parts if part]
    if not parts:
        return b""
    if len(parts) == 1:
        return parts[0]
    params = None
    merged = array("h")
    for data in parts:
        try:
            with wave.open(io.BytesIO(data), "rb") as reader:
                if reader.getcomptype() != "NONE" or reader.getsampwidth() != 2:
                    raise ValueError("只支持 16-bit PCM WAV")
                current = (reader.getnchannels(), reader.getframerate())
                if params is None:
                    params = current
                elif current != params:
                    raise ValueError("分段音频的声道数或采样率不一致")
                frames = reader.readframes(reader.getnframes())
        except (wave.Error, EOFError) as exc:
            raise ValueError("分段音频不是有效的 WAV：%s" % exc) from exc
        samples = array("h")
        samples.frombytes(frames)
        if sys.byteorder != "little":
            samples.byteswap()
        channels, rate = params
        overlap = min(int(rate * max(0, crossfade_ms) / 1000),
                      len(merged) // channels, len(samples) // channels)
        if overlap:
            base = len(merged) - overlap * channels
            for i in range(overlap):
                angle = (i + 0.5) / overlap * math.pi / 2
                fade_out, fade_in = math.cos(angle), math.sin(angle)
                for channel in range(channels):
                    tail = base + i * channels + channel
                    head = i * channels + channel
                    value = int(round(merged[tail] * fade_out + samples[head] * fade_in))
                    merged[tail] = max(-32768, min(32767, value))
            merged.extend(samples[overlap * channels:])
        else:
            merged.extend(samples)
    if sys.byteorder != "little":
        merged.byteswap()
    output = io.BytesIO()
    with wave.open(output, "wb") as writer:
        writer.setnchannels(params[0])
        writer.setsampwidth(2)
        writer.setframerate(params[1])
        writer.writeframes(merged.tobytes())
    return output.getvalue()

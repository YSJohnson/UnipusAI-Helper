# -*- coding: utf-8 -*-
import io
import math
import sys
import wave
from array import array
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from qwen_chunks import MAX_CHUNK_WEIGHT, merge_wav_bytes, split_text_for_tts, _text_weight


TEXT = (
    "Learning a new language takes time and practice, but the most important thing is to keep speaking every day and never be afraid of making mistakes. "
    "Set a small goal for each week, and practice with a partner whenever possible. "
    "Read aloud for ten minutes every morning, and write down three new expressions that you want to use in a real conversation. "
    "Listen to short recordings on your way to school, and repeat the sentences that sound difficult. "
    "Little by little, your pronunciation will become clearer, and your confidence will grow."
)


def _wav(samples, rate=24000, channels=1):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        writer.writeframes(array("h", samples).tobytes())
    return buf.getvalue()


def _read_wav(data):
    with wave.open(io.BytesIO(data), "rb") as reader:
        frames = array("h")
        frames.frombytes(reader.readframes(reader.getnframes()))
        return reader.getnchannels(), reader.getframerate(), frames


def test_split_empty_and_short():
    assert split_text_for_tts("") == []
    assert split_text_for_tts("   ") == []
    assert split_text_for_tts("The value is 3.14 today.") == ["The value is 3.14 today."]


def test_split_keeps_text_and_respects_budget():
    chunks = split_text_for_tts(TEXT)
    assert len(chunks) > 1
    assert " ".join(chunks).split() == TEXT.split()
    assert all(_text_weight(chunk) <= MAX_CHUNK_WEIGHT + 1e-9 for chunk in chunks)
    assert all(chunk.endswith((".", "!", "?")) for chunk in chunks)


def test_long_sentence_without_punctuation_splits_on_words():
    text = " ".join(["practice"] * 30) + "."
    chunks = split_text_for_tts(text)
    assert len(chunks) > 1
    assert " ".join(chunks).split() == text.split()
    assert all(_text_weight(chunk) <= MAX_CHUNK_WEIGHT + 1e-9 for chunk in chunks)
    assert all("practice" in chunk for chunk in chunks)


def test_unbroken_token_is_split_and_preserved():
    text = "a" * 300
    chunks = split_text_for_tts(text)
    assert len(chunks) > 1
    assert "".join(chunks) == text
    assert all(_text_weight(chunk) <= MAX_CHUNK_WEIGHT + 1e-9 for chunk in chunks)


def test_merge_wav_crossfades_without_silence():
    first = _wav([10000] * 2400)
    second = _wav([20000] * 2400)
    assert merge_wav_bytes([first]) == first
    merged = merge_wav_bytes([first, second], crossfade_ms=25)
    channels, rate, frames = _read_wav(merged)
    assert (channels, rate) == (1, 24000)
    assert len(frames) == 2400 + 2400 - 600
    assert frames[0] == 10000
    assert frames[-1] == 20000
    middle = frames[2400 - 600 + 300]
    expected = 10000 * math.cos(math.pi / 4) + 20000 * math.sin(math.pi / 4)
    assert abs(middle - expected) < 30
    assert all(frames)


def test_merge_rejects_mismatched_wav():
    with pytest.raises(ValueError):
        merge_wav_bytes([_wav([1] * 100, rate=24000), _wav([1] * 100, rate=16000)])
    with pytest.raises(ValueError):
        merge_wav_bytes([_wav([1] * 100), b"not a wav"])

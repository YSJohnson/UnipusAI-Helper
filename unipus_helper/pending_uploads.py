"""待上传任务清单的本地持久化。

扫描只会在当前会话里得到 ``needs_upload``，重开程序后状态会丢失。这里把
需要用户手动上传的任务按「课程资源 id | 单元 id | 分节 | 任务名 | 同名序号」
落盘，下次扫描完成后再按平台状态合并回任务行；不会凭空展示未扫描单元。

缓存文件只记录任务定位信息和原因摘要，不包含任何答案或题目内容。
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

VERSION = 1
TTL_SECONDS = 30 * 24 * 3600
MAX_ENTRIES = 200

_RESOURCE_RE = re.compile(r"/app/cmgt/resource-detail/(\d+)")
_WHITESPACE_RE = re.compile(r"\s+")


def default_cache_path() -> Path:
    try:
        from .paths import PROJECT_ROOT
        root = Path(PROJECT_ROOT)
    except Exception:  # pragma: no cover - 仅在独立运行时触发
        root = Path(__file__).resolve().parent.parent
    return root / ".cache" / "pending_uploads.json"


def _now() -> int:
    return int(time.time())


def _time_text(stamp: Any) -> str:
    try:
        return datetime.fromtimestamp(int(stamp)).strftime("%Y-%m-%d %H:%M")
    except (TypeError, ValueError, OSError):
        return ""


def _clean(value: Any) -> str:
    return _WHITESPACE_RE.sub(" ", str(value or "")).strip()


def _key_text(value: Any) -> str:
    return _clean(value).casefold()


def resource_id_from_directory_url(url: Any) -> str:
    match = _RESOURCE_RE.search(str(url or ""))
    return match.group(1) if match else ""


def task_resource_id(tab: Dict[str, Any]) -> str:
    if not isinstance(tab, dict):
        return ""
    return (_clean(tab.get("_resource_id"))
            or resource_id_from_directory_url(tab.get("_directory_url")))


def task_section(tab: Dict[str, Any]) -> str:
    if not isinstance(tab, dict):
        return ""
    return _clean(tab.get("_section_title") or tab.get("section")
                  or tab.get("l2_title") or "")


def task_title(tab: Dict[str, Any]) -> str:
    if not isinstance(tab, dict):
        return ""
    return _clean(tab.get("l1_title") or tab.get("title") or tab.get("display") or "")


def task_occurrence(tab: Dict[str, Any]) -> int:
    if not isinstance(tab, dict):
        return 0
    try:
        return max(0, int(tab.get("_name_occurrence") or 0))
    except (TypeError, ValueError):
        return 0


def pending_key(tab: Dict[str, Any]) -> str:
    """任务定位键；缺少课程资源 id 时返回空串（不写入，避免不可合并的条目）。"""
    resource = task_resource_id(tab)
    if not resource:
        return ""
    return "|".join((
        resource,
        _key_text(tab.get("_unit_id")),
        _key_text(task_section(tab)),
        _key_text(task_title(tab)),
        str(task_occurrence(tab)),
    ))


def _notes_list(notes: Any) -> List[str]:
    if isinstance(notes, str):
        text = notes.strip()
        return [text] if text else []
    if isinstance(notes, (list, tuple, set)):
        return [str(item).strip() for item in notes if str(item or "").strip()]
    return []


class PendingUploadStore:
    """``.cache/pending_uploads.json`` 的读写与过期清理。"""

    def __init__(self, path: Optional[Any] = None, *,
                 ttl_seconds: int = TTL_SECONDS,
                 max_entries: int = MAX_ENTRIES):
        self.path = Path(path) if path is not None else Path(default_cache_path())
        self.ttl_seconds = max(0, int(ttl_seconds))
        self.max_entries = max(1, int(max_entries))
        self._lock = threading.Lock()
        # 启动/首次读取时顺便清理过期项，避免旧文件一直保留。
        try:
            with self._lock:
                self._load(write=True)
        except Exception:
            pass

    # -- 文件读写 --------------------------------------------------------- #
    def _read_entries(self) -> Dict[str, Any]:
        try:
            with self.path.open("r", encoding="utf-8") as handle:
                data = json.load(handle)
        except Exception:
            return {}
        if not isinstance(data, dict) or data.get("version") != VERSION:
            return {}
        entries = data.get("entries")
        return entries if isinstance(entries, dict) else {}

    def _write_entries(self, entries: Dict[str, Any]) -> None:
        tmp_path: Optional[str] = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(
                prefix=f".{self.path.name}.", suffix=".tmp", dir=str(self.path.parent))
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump({"version": VERSION, "entries": entries}, handle,
                          ensure_ascii=False, indent=2)
            os.replace(tmp_path, self.path)
            tmp_path = None
        except Exception:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    @staticmethod
    def _entry_stamp(entry: Dict[str, Any]) -> int:
        for key in ("last_seen", "first_seen", "ts"):
            try:
                value = int(entry.get(key) or 0)
            except (TypeError, ValueError):
                value = 0
            if value:
                return value
        return 0

    def _is_expired(self, entry: Dict[str, Any], now: int) -> bool:
        if not isinstance(entry, dict):
            return True
        stamp = self._entry_stamp(entry)
        if not stamp:
            return True
        return self.ttl_seconds > 0 and now - stamp > self.ttl_seconds

    def _prune(self, entries: Dict[str, Any], now: int) -> Dict[str, Any]:
        cleaned = {key: value for key, value in entries.items()
                   if isinstance(value, dict) and not self._is_expired(value, now)}
        if len(cleaned) > self.max_entries:
            ordered = sorted(cleaned.items(), key=lambda item: self._entry_stamp(item[1]))
            cleaned = dict(ordered[-self.max_entries:])
        return cleaned

    def _load(self, now: Optional[int] = None, *, write: bool = False) -> Dict[str, Any]:
        clock = _now() if now is None else int(now)
        entries = self._read_entries()
        cleaned = self._prune(entries, clock)
        if write and cleaned != entries:
            self._write_entries(cleaned)
        return cleaned

    # -- 对外接口 --------------------------------------------------------- #
    def entries(self) -> Dict[str, Any]:
        with self._lock:
            return self._load(write=True)

    def get(self, key: str, now: Optional[int] = None) -> Optional[Dict[str, Any]]:
        if not key:
            return None
        clock = _now() if now is None else int(now)
        with self._lock:
            entries = self._read_entries()
            entry = entries.get(key)
            if not isinstance(entry, dict):
                return None
            if self._is_expired(entry, clock):
                entries.pop(key, None)
                self._write_entries(self._prune(entries, clock))
                return None
            return dict(entry)

    def mark(self, tab: Dict[str, Any], notes: Any = None,
             now: Optional[int] = None) -> Optional[Dict[str, Any]]:
        key = pending_key(tab)
        if not key:
            return None
        clock = _now() if now is None else int(now)
        summary = _notes_list(notes)
        with self._lock:
            entries = self._prune(self._read_entries(), clock)
            previous = entries.get(key) if isinstance(entries.get(key), dict) else {}
            first_seen = int(previous.get("first_seen") or clock)
            entry = {
                "resource": task_resource_id(tab),
                "unit_id": _clean(tab.get("_unit_id")),
                "section": task_section(tab),
                "title": task_title(tab),
                "occurrence": task_occurrence(tab),
                "unit": _clean(tab.get("unit_label") or tab.get("unit_name") or ""),
                "display": _clean(tab.get("display") or ""),
                "notes": summary,
                "reason": "；".join(summary),
                "first_seen": first_seen,
                "first_seen_text": _time_text(first_seen),
                "last_seen": clock,
                "last_seen_text": _time_text(clock),
            }
            entries[key] = entry
            entries = self._prune(entries, clock)
            self._write_entries(entries)
        return dict(entry)

    def remove(self, tab: Dict[str, Any]) -> bool:
        return self.remove_key(pending_key(tab))

    def remove_key(self, key: str) -> bool:
        if not key:
            return False
        with self._lock:
            entries = self._read_entries()
            if key not in entries:
                return False
            entries.pop(key, None)
            self._write_entries(self._prune(entries, _now()))
            return True

    def clear(self) -> bool:
        with self._lock:
            self._write_entries({})
            return True

    def prune(self, now: Optional[int] = None) -> int:
        clock = _now() if now is None else int(now)
        with self._lock:
            entries = self._read_entries()
            cleaned = self._prune(entries, clock)
            if cleaned != entries:
                self._write_entries(cleaned)
            return max(0, len(entries) - len(cleaned))


_default_store: Optional[PendingUploadStore] = None
_default_store_lock = threading.Lock()


def get_default_store() -> PendingUploadStore:
    global _default_store
    with _default_store_lock:
        if _default_store is None:
            _default_store = PendingUploadStore()
        return _default_store


def record_needs_upload(tab: Dict[str, Any], notes: Any = None,
                        store: Optional[PendingUploadStore] = None) -> Optional[Dict[str, Any]]:
    try:
        return (store or get_default_store()).mark(tab, notes)
    except Exception:
        return None


def forget_needs_upload(tab: Dict[str, Any],
                        store: Optional[PendingUploadStore] = None) -> bool:
    try:
        return (store or get_default_store()).remove(tab)
    except Exception:
        return False


def merge_pending_uploads(tabs: Iterable[Dict[str, Any]],
                          store: Optional[PendingUploadStore] = None,
                          now: Optional[int] = None) -> Dict[str, int]:
    """把缓存命中的任务合并成待上传状态。

    只处理本次扫描到的任务；平台行已完成的条目直接删除，其余未完成且缓存
    命中的任务标为 ``needs_upload``，并保留平台原状态供清除时恢复。
    """
    target = store or get_default_store()
    clock = _now() if now is None else int(now)
    hit = removed = 0
    for tab in tabs or []:
        if not isinstance(tab, dict):
            continue
        key = pending_key(tab)
        if not key:
            continue
        platform_status = str(tab.get("status") or "")
        if platform_status == "done":
            if target.remove_key(key):
                removed += 1
            continue
        entry = target.get(key, now=clock)
        if not entry:
            continue
        if str(entry.get("resource") or "") != task_resource_id(tab):
            continue
        tab["_platform_status"] = platform_status
        tab["status"] = "needs_upload"
        tab["status_text"] = "待上传（缓存）"
        tab["skip_reason"] = "upload"
        tab["upload_cached"] = True
        tab["upload_first_seen_text"] = str(entry.get("first_seen_text") or "")
        tab["upload_last_seen_text"] = str(entry.get("last_seen_text") or "")
        notes = _notes_list(entry.get("notes"))
        if notes:
            tab["upload_notes"] = notes
        hit += 1
    return {"hit": hit, "removed": removed}

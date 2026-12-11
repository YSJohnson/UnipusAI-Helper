from __future__ import annotations

import copy
import json
import queue
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from types import SimpleNamespace

from .browser import quit_driver as close_browser_driver
from .course_catalog import CourseCatalogMixin
from .task_grading import selectable_task
from .update_check import start_update_check


def log_level(message):
    text = message.casefold()
    if any(word in text for word in ("失败", "异常", "错误", "阻断")) or re.search(r"\b(error|exception|traceback|fatal)\b", text):
        return "error"
    if (any(word in text for word in ("警告", "重试", "超时", "跳过", "待上传", "手动上传", "未找到", "未能", "没有找到", "请手动"))
            or re.search(r"(未|没有).{0,6}(完成|成功|提交|就绪)", text)
            or re.search(r"\b(warning|warn|retry|timeout|skipped)\b", text)):
        return "warning"
    if any(word in text for word in ("成功", "完成", "就绪", "已提交")):
        return "success"
    return "info"

MAX_API_ERROR_SUMMARY = 160

_PARAM_FIELD_HINTS = (
    "max_completion_tokens", "unsupported parameter", "not supported",
    "unrecognized", "unknown parameter", "extra_forbidden",
)
_REGION_BLOCKED_HINTS = (
    "unsupported_country_region_territory",
    "country, region, or territory not supported",
)
_MODEL_MISSING_HINTS = (
    "model_not_found", "does not exist", "not found", "unknown model",
    "invalid model", "模型不存在",
)


def api_error_body(exc, limit=1024):
    """读取并缓存异常响应体（首次读取后挂到 `exc.body`，供错误摘要复用）。"""
    cached = getattr(exc, "body", "")
    if isinstance(cached, str) and cached:
        return cached
    try:
        raw = exc.read(limit)
    except Exception:  # noqa: BLE001
        return ""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "replace")
    body = str(raw or "")
    try:
        exc.body = body
    except Exception:  # noqa: BLE001
        pass
    return body


def api_error_message(payload):
    """从错误 JSON 取 `error.message` / `message` / `detail` 文本。"""
    if not isinstance(payload, dict):
        return ""
    for key in ("message", "detail"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return api_error_message(payload.get("error"))


def api_error_summary(body, limit=MAX_API_ERROR_SUMMARY):
    """压缩空白后的单行错误摘要（优先 JSON 里的 message，退回纯文本；HTML 错误页丢弃）。"""
    text = ""
    if body:
        try:
            text = api_error_message(json.loads(body))
        except (TypeError, ValueError):
            text = "" if str(body).lstrip().startswith("<") else str(body)
    return " ".join(text.split())[:limit]


def rejects_max_tokens_field(text):
    """模型不支持 `max_tokens` 字段名（需改用 `max_completion_tokens`）。"""
    lowered = str(text or "").casefold()
    return "max_tokens" in lowered and any(hint in lowered for hint in _PARAM_FIELD_HINTS)


def is_region_blocked_error(status, body):
    """HTTP 403 + OpenAI 地区受限特征：网络/代理所在地区不受支持。"""
    if int(status or 0) != 403:
        return False
    lowered = str(body or "").casefold()
    return any(hint in lowered for hint in _REGION_BLOCKED_HINTS)


def is_model_missing_error(body):
    lowered = str(body or "").casefold()
    return any(hint in lowered for hint in _MODEL_MISSING_HINTS)


class WorkbenchController(CourseCatalogMixin):
    def __init__(self, driver=None, solver=None, bot=None, app_globals=None):
        self.driver, self.solver, self.bot = driver, solver, bot
        self._globals = app_globals or {}
        self.logger = self._globals.get("logger")
        self.gui_log_queue = self._globals.get("gui_log_queue", queue.Queue())
        for name in ("WebDriverWait", "EC", "By", "NoSuchElementException", "WebDriverHelper"):
            setattr(self, name, self._globals.get(name))
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._stop_requested = threading.Event()
        self._tasks = []
        self._selected = set()
        self._logs = []
        self._log_id = 0
        self._ready = False
        self._operation = None
        self._worker = None
        self._status = "正在登录"
        self._error = ""
        self._exclude_ungraded = False
        self._completed = 0
        self._total = 0
        self._api_testing = False
        self._api_status, self._api_ok, self._api_fail = (
            ("未检测", False, False) if self._has_ai_config() else ("未配置 API", False, False)
        )
        self._update = {}
        self._log_worker = threading.Thread(target=self._collect_logs, daemon=True, name="workbench-logs")
        self._log_worker.start()

    def _has_ai_config(self):
        config = getattr(self.bot, "config", None)
        base = str(getattr(config, "base_url", "") or "").strip()
        key = str(getattr(config, "api_key", "") or "").strip()
        model = str(getattr(config, "model", "") or "").strip()
        return bool(base and key and model)

    def check_for_update(self):
        """启动时后台检查新版本，只提示不自动更新；失败或关闭时静默。"""
        config = getattr(self.bot, "config", None)
        enabled = bool(getattr(config, "update_check", True))
        current = str(self._globals.get("APP_VERSION", "") or "")
        return start_update_check(current, enabled=enabled, logger=self.logger,
                                  on_result=self._set_update_result)

    def _set_update_result(self, result):
        with self._lock:
            self._update = {"available": True,
                            "latestVersion": str(result.get("version", "")),
                            "updateUrl": str(result.get("url", ""))}

    def test_api(self):
        with self._lock:
            if self._closed.is_set():
                return {"ok": False, "error": "工作台已关闭。"}
            if self._api_testing:
                return {"ok": False, "error": "正在检测接口，请稍候。"}
            if not self._has_ai_config():
                self._api_status, self._api_ok, self._api_fail = "未配置 API", False, False
                self._add_log("模型接口检测：未配置 API，跳过检测。", "info")
                return {"ok": True}
            self._api_testing = True
            self._api_status, self._api_ok, self._api_fail = "检测中…", False, False
            threading.Thread(target=self._probe_api, daemon=True, name="workbench-api").start()
        return {"ok": True}

    def _api_request(self, config):
        """chat 探活：首次发 `max_tokens=1`，新版模型不支持该字段名时改用
        `max_completion_tokens=16` 重试一次。"""
        base = str(getattr(config, "base_url", "") or "").rstrip("/")
        started = time.monotonic()
        for field, tokens in (("max_tokens", 1), ("max_completion_tokens", 16)):
            payload = json.dumps({
                "model": getattr(config, "model", "") or "",
                "messages": [{"role": "user", "content": "ping"}],
                field: tokens,
            }).encode("utf-8")
            request = urllib.request.Request(
                base + "/chat/completions", data=payload, method="POST",
                headers={"Content-Type": "application/json",
                         "Authorization": "Bearer " + str(getattr(config, "api_key", "") or "")})
            try:
                with urllib.request.urlopen(request, timeout=15) as response:
                    response.read(64)
                return (time.monotonic() - started) * 1000
            except urllib.error.HTTPError as exc:
                if (field == "max_tokens" and int(getattr(exc, "code", 0) or 0) == 400
                        and rejects_max_tokens_field(api_error_body(exc))):
                    continue
                raise

    def _probe_api(self):
        try:
            config = getattr(self.bot, "config", None)
            if not self._has_ai_config():
                status, ok, fail = "未配置 API", False, False
            else:
                probe = getattr(self, "_api_request", None)
                try:
                    elapsed = probe(config) if probe else 0
                    status, ok, fail = "接口正常 · %.1f s" % (elapsed / 1000), True, False
                except urllib.error.HTTPError as exc:
                    code = int(getattr(exc, "code", 0) or 0)
                    body = api_error_body(exc)
                    summary = api_error_summary(body)
                    if is_region_blocked_error(code, body):
                        status = "当前网络/代理地区不受支持 · %d" % code
                    elif code in (401, 403):
                        status = "API Key 无效 · %d" % code
                    elif summary:
                        status = "接口异常 · %d：%s" % (code, summary)
                    else:
                        status = "接口异常 · %d" % code
                    ok, fail = False, True
                except Exception as exc:  # noqa: BLE001
                    status, ok, fail = "接口连不上 · %s" % type(exc).__name__, False, True
            with self._lock:
                self._api_status, self._api_ok, self._api_fail = status, ok, fail
                self._add_log("模型接口检测：%s" % status, "success" if ok else "warning" if fail else "info")
        finally:
            with self._lock:
                self._api_testing = False

    @staticmethod
    def after(ms, callback):
        if ms:
            timer = threading.Timer(ms / 1000, callback)
            timer.daemon = True
            timer.start()
        else:
            callback()

    def enable_scan_button(self):
        with self._lock:
            if self._closed.is_set():
                return
            self._ready = True
            self._status = "就绪"
        self._add_log("账号登录成功，等待扫描课程。", "success")

    def _redact(self, message):
        config = getattr(self.bot, "config", None)
        for name in ("password", "api_key", "token_full", "username"):
            secret = str(getattr(config, name, "") or "")
            if secret:
                message = str(message).replace(secret, "••••")
        return str(message)

    def _add_log(self, message, level="info"):
        message = self._redact(message)
        with self._lock:
            self._log_id += 1
            self._logs.append({"id": self._log_id, "time": datetime.now().strftime("%H:%M:%S"),
                               "message": str(message), "level": level})
            self._logs = self._logs[-500:]

    def _collect_logs(self):
        while not self._closed.is_set():
            try:
                message = str(self.gui_log_queue.get(timeout=.5)).strip()
            except queue.Empty:
                continue
            if not message or set(message) <= {"=", "*", "-", " "}:
                continue
            self._add_log(message, log_level(message))

    def snapshot(self):
        with self._lock:
            tasks = [{"id": t["id"], "title": t.get("l1_title") or t.get("display", ""),
                      "unit": t.get("unit_label") or "当前单元", "unitName": t.get("unit_name", ""),
                      "section": t.get("section") or t.get("l2_title") or "课程任务",
                      "required": bool(t.get("is_compulsory")),
                      "scored": t.get("is_scored"), "score": t.get("score"),
                      "score_abnormal": bool(t.get("score_abnormal")),
                      "progress": t.get("progress"), "status": t.get("status", "unknown"),
                      "uploadNotes": list(t.get("upload_notes") or []),
                      "uploadCached": bool(t.get("upload_cached")),
                      "uploadFirstSeen": t.get("upload_first_seen_text", ""),
                      "uploadLastSeen": t.get("upload_last_seen_text", ""),
                      "leaves": (t.get("_leaf_summary") or {}).get("leaves") or [],
                      "leafSummary": {k: v for k, v in (t.get("_leaf_summary") or {}).items()
                                      if k != "leaves"},
                      "selected": t["id"] in self._selected} for t in self._tasks]
            config = getattr(self.bot, "config", SimpleNamespace(username="", model=""))
            username = str(getattr(config, "username", ""))
            account = f"{username[:3]}••••{username[-4:]}" if len(username) > 7 else "已连接账号" if username else "未连接账号"
            return copy.deepcopy({
                "version": str(self._globals.get("APP_VERSION", "") or ""),
                "updateAvailable": bool(self._update.get("available")),
                "latestVersion": self._update.get("latestVersion", ""),
                "updateUrl": self._update.get("updateUrl", ""),
                "ready": self._ready, "busy": self._operation is not None, "operation": self._operation,
                "status": self._status, "error": self._error,
                "excludeUngraded": self._exclude_ungraded, "debug": bool(self._globals.get("DEBUG_MODE")),
                "tasks": tasks, "logs": self._logs, "account": account,
                "model": getattr(config, "model", "") or "未配置",
                "apiConfigured": self._has_ai_config(),
                "apiTesting": self._api_testing,
                "apiStatus": self._api_status, "apiOk": self._api_ok, "apiFail": self._api_fail,
                "progress": {"completed": self._completed, "total": self._total},
            })

    def set_selection(self, ids, selected):
        with self._lock:
            if self._operation:
                return {"ok": False, "error": "请先停止当前操作，再调整任务。"}
            valid = {t["id"] for t in self._tasks
                     if not selected or selectable_task(t, self._exclude_ungraded)}
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                return {"ok": False, "error": "任务选择无效。"}
            chosen = set(ids) & valid
            self._selected.update(chosen) if selected else self._selected.difference_update(chosen)
            return {"ok": True}

    def select_tasks(self, mode, ids):
        if mode not in ("all", "required", "pending", "none") or not isinstance(ids, list):
            return {"ok": False, "error": "选择方式无效。"}
        with self._lock:
            if self._operation:
                return {"ok": False, "error": "当前操作进行中。"}
            scope = {item for item in ids if isinstance(item, str)}
            self._selected.difference_update(scope)
            if mode != "none":
                self._selected.update(t["id"] for t in self._tasks if t["id"] in scope
                                      and selectable_task(t, self._exclude_ungraded)
                                      and (mode == "all" or t.get("is_compulsory"))
                                      and (mode != "pending" or t.get("status") != "done"))
            return {"ok": True}

    def set_exclude_ungraded(self, enabled):
        with self._lock:
            if self._operation:
                return {"ok": False, "error": "当前操作进行中。"}
            self._exclude_ungraded = bool(enabled)
            if enabled:
                self._selected.difference_update(t["id"] for t in self._tasks if t.get("is_scored") is False)
        return {"ok": True}

    def clear_pending_uploads(self):
        """清空待上传缓存，并把当前列表里的待上传标记恢复为平台原状态。"""
        try:
            from .pending_uploads import get_default_store
            get_default_store().clear()
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": f"清除待上传缓存失败：{exc}"}
        with self._lock:
            for task in self._tasks:
                if task.get("status") != "needs_upload" and not task.get("upload_cached"):
                    continue
                task["status"] = task.pop("_platform_status", "") or "unknown"
                task["status_text"] = "待确认" if task["status"] == "unknown" else ""
                if task.get("skip_reason") == "upload":
                    task.pop("skip_reason", None)
                for key in ("upload_notes", "upload_cached",
                            "upload_first_seen_text", "upload_last_seen_text"):
                    task.pop(key, None)
        self._add_log("已清除待上传标记与缓存。", "info")
        return {"ok": True}

    def start_action(self, action):
        if action not in ("scan", "scan_unit", "run", "quick"):
            return {"ok": False, "error": "无法识别此操作。"}
        with self._lock:
            if self._closed.is_set() or not self._ready or self._operation:
                return {"ok": False, "error": "请等待登录或当前操作完成。"}
            if action == "run" and not self._selected:
                return {"ok": False, "error": "请先选择至少一项任务。"}
            self._operation = action
            self._error = ""
            self._completed = 0
            self._total = len(self._selected) if action == "run" else 0
            self._stop_requested.clear()
            if self.solver:
                self.solver.clear_stop()
            self._status = "正在扫描" if action.startswith("scan") else "正在处理"
            self._worker = threading.Thread(target=self._run_operation, args=(action,),
                                            daemon=True, name="course-operation")
            self._worker.start()
        return {"ok": True}

    def _run_operation(self, action):
        try:
            if action.startswith("scan"):
                tasks = self.scan_tasks(current_unit_only=action == "scan_unit")
                stopped = self._stop_requested.is_set() or (self.solver is not None and self.solver._should_stop())
                if not tasks and not stopped:
                    raise RuntimeError("没有找到课程任务。请先在浏览器中打开课程目录，再重新扫描。")
                if tasks:
                    with self._lock:
                        for index, task in enumerate(tasks):
                            task["id"] = f"task-{index}"
                        self._tasks = tasks
                        self._selected = {t["id"] for t in tasks if t.get("is_compulsory")
                                          and t.get("status") != "done" and selectable_task(t, self._exclude_ungraded)}
                    self._add_log(f"扫描完成，共发现 {len(tasks)} 项任务。", "success")
                else:
                    self._add_log("扫描已停止。", "warning")
            else:
                if action == "run":
                    with self._lock:
                        selected = [t for t in self._tasks if t["id"] in self._selected]
                    self.solver.process_selected_tabs(
                        selected, on_task_done=self._task_done, on_task_skipped=self._task_skipped,
                        on_task_unconfirmed=self._task_unconfirmed)
                else:
                    self.solver.processed_hashes.clear()
                    if not self.solver.solve_current_page() and not self.solver._should_stop():
                        raise RuntimeError("当前页面未处理完成，请查看运行日志。")
            with self._lock:
                stopped = self._stop_requested.is_set() or (self.solver is not None and self.solver._should_stop())
                self._status = "已停止" if stopped else "就绪"
        except Exception as exc:
            if self._closed.is_set():
                return
            self._add_log(str(exc), "error")
            with self._lock:
                self._status = "需要检查"
                self._error = self._redact(exc)[:250]
            if self.logger:
                self.logger.error("Workbench operation failed", exc_info=True)
        finally:
            with self._lock:
                self._operation = None

    def _task_done(self, task):
        with self._lock:
            task["status"] = "done"
            self._selected.discard(task["id"])
            self._completed += 1
        score = task.get("session_score")
        suffix = f"，得分 {score:g}" if isinstance(score, (int, float)) else "，本次未读到成绩"
        self._add_log(f"已完成：{task.get('l1_title', '')}{suffix}", "success")

    def _task_skipped(self, task):
        with self._lock:
            self._selected.discard(task["id"])
            self._completed += 1
        if task.get("skip_reason") == "record":
            self._add_log(f"已跳过（跟读/录音任务，保留未完成）：{task.get('l1_title', '')}", "warning")
        elif task.get("skip_reason") == "upload":
            self._add_log(f"待你手动上传（助手无法完成，已取消勾选）：{task.get('l1_title', '')}", "warning")
        elif task.get("skip_reason") == "no_ai":
            self._add_log(f"已跳过（未配置 AI 接口，保留未完成）：{task.get('l1_title', '')}", "warning")
        else:
            self._add_log(f"已跳过（无需作答）：{task.get('l1_title', '')}", "info")

    def _task_unconfirmed(self, task):
        with self._lock:
            task["status"] = "unknown"
            task["status_text"] = "待确认"
            if task.get("id"):
                self._selected.add(task["id"])
        reason = task.get("unverified_reason")
        if reason == "stopped":
            detail = "已停止，未核对平台状态，已重新勾选"
        elif reason == "error":
            detail = "平台状态核对异常，已重新勾选"
        else:
            detail = "平台未确认完成，已重新勾选"
        self._add_log(
            f"未确认完成（{detail}）：{task.get('l1_title', '')}", "warning")

    def stop(self):
        self._stop_requested.set()
        if self.solver:
            self.solver.request_stop()
        with self._lock:
            if self._operation:
                self._status = "正在停止"
        return {"ok": True}

    def restart_browser(self):
        with self._lock:
            if self._closed.is_set() or self._operation:
                return {"ok": False, "error": "请等待当前操作完成。"}
            self._ready = False
            self._error = ""
            self._status = "正在重启浏览器"
            self._operation = "restart"
            self._worker = threading.Thread(target=self._restart_browser, daemon=True,
                                            name="browser-restart")
            self._worker.start()
        self._add_log("正在重启课程浏览器…")
        return {"ok": True}

    def _restart_browser(self):
        succeeded = False
        try:
            if not self.bot or not hasattr(self.bot, "restart_browser"):
                raise RuntimeError("当前环境不支持重启浏览器。")
            driver = self.bot.restart_browser()
            config = getattr(self.bot, "config", None) or getattr(self.solver, "config", None)
            solver = type(self.solver)(driver, config) if self.solver else None
            with self._lock:
                self.driver = driver
                self.solver = solver
                self._tasks = []
                self._selected = set()
            self._add_log("课程浏览器已重新启动，正在重新登录…")
            if solver is not None and not self.bot._login():
                raise RuntimeError("浏览器已重启，但重新登录没有完成。")
            if self.logger:
                self.logger.info("Browser restarted")
            with self._lock:
                self._status = "就绪"
                self._error = ""
            succeeded = True
            self._add_log("课程浏览器重启完成。", "success")
        except Exception as exc:
            if self._closed.is_set():
                return
            self._add_log(str(exc), "error")
            with self._lock:
                self._status = "需要检查"
                self._error = self._redact(exc)[:250]
            if self.logger:
                self.logger.error("Restart browser failed", exc_info=True)
        finally:
            with self._lock:
                self._operation = None
                self._ready = succeeded and not self._closed.is_set()

    def close(self):
        with self._lock:
            if self._closed.is_set():
                return
            self._closed.set()
        if self.bot and hasattr(self.bot, "request_shutdown"):
            self.bot.request_shutdown()
        self.stop()
        if self._log_worker is not threading.current_thread():
            self._log_worker.join(timeout=.6)
        if self._worker and self._worker is not threading.current_thread():
            self._worker.join(timeout=.8)
        if self.driver:
            driver, self.driver = self.driver, None
            def quit_driver():
                try:
                    close_browser_driver(driver)
                except Exception:
                    pass
            worker = threading.Thread(target=quit_driver, daemon=True, name="browser-cleanup")
            worker.start()
            worker.join(timeout=6)
            if worker.is_alive():
                service = getattr(driver, "service", None)
                process = getattr(service, "process", None)
                if process and process.poll() is None:
                    try:
                        if sys.platform == "win32":
                            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                           capture_output=True, timeout=3,
                                           creationflags=subprocess.CREATE_NO_WINDOW)
                        else:
                            process.terminate()
                    except (OSError, subprocess.TimeoutExpired):
                        pass

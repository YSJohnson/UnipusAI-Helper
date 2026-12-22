from __future__ import annotations

import copy
import json
import queue
import random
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
from .skip_rules import is_talk_with_ai_title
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
        # 已刷时长计时：study_time 开始时起表，结束时定格；snapshot 按 3 秒粒度输出
        self._elapsed_start = None
        self._elapsed_seconds = 0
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
        self._add_log("登录成功，等待扫描课程。", "success")
        if getattr(self, "_auto_study", False) and not getattr(self, "_auto_study_started", False):
            self._auto_study_started = True
            self._add_log("自动循环模式：登录完成后自动开始刷学习时长")
            self.after(1200, self._auto_start_study)

    def _auto_start_study(self):
        """自动循环模式（--auto-study 或 cycle_minutes > 0）：登录后自动拉起刷时长。"""
        if self._closed.is_set():
            return
        result = self.start_action("study_time")
        if not result.get("ok"):
            self._add_log(f"自动刷时长启动失败：{result.get('error')}", "warning")
            self._auto_study_started = False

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
                      "skipReason": t.get("skip_reason") or "",
                      "leaves": (t.get("_leaf_summary") or {}).get("leaves") or [],
                      "leafSummary": {k: v for k, v in (t.get("_leaf_summary") or {}).items()
                                      if k != "leaves"},
                      "selected": t["id"] in self._selected} for t in self._tasks]
            config = getattr(self.bot, "config", SimpleNamespace(username="", model=""))
            username = str(getattr(config, "username", ""))
            has_token = bool(str(getattr(config, "token_full", "") or "").strip())
            account = (f"{username[:3]}••••{username[-4:]}" if len(username) > 7
                       else "已连接账号" if username else "Token 登录" if has_token else "未连接账号")
            if self._elapsed_start is not None:
                elapsed = int(time.time() - self._elapsed_start)
            else:
                elapsed = self._elapsed_seconds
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
                # 已刷时长按 3 秒粒度输出，避免 250ms 轮询把整棵状态树打爆
                "elapsedSeconds": elapsed // 3 * 3,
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

    def start_action(self, action):
        if action not in ("scan", "scan_unit", "run", "quick", "study_time"):
            return {"ok": False, "error": "无法识别此操作。"}
        with self._lock:
            if self._closed.is_set() or not self._ready or self._operation:
                return {"ok": False, "error": "请等待登录或当前操作完成。"}
            if action == "run" and not self._selected:
                return {"ok": False, "error": "请先选择至少一项任务。"}
            self._operation = action
            if action == "study_time":
                self._elapsed_start = time.time()
                self._elapsed_seconds = 0
            self._error = ""
            self._completed = 0
            self._total = len(self._selected) if action == "run" else 0
            self._stop_requested.clear()
            if self.solver:
                self.solver.clear_stop()
            self._status = ("正在扫描" if action.startswith("scan")
                            else "正在刷学习时长" if action == "study_time" else "正在处理")
            self._worker = threading.Thread(target=self._run_operation, args=(action,),
                                            daemon=True, name="course-operation")
            self._worker.start()
        return {"ok": True}

    def _run_operation(self, action):
        try:
            if action == "study_time":
                self._run_study_time()
            elif action.startswith("scan"):
                tasks = self.scan_tasks(current_unit_only=action == "scan_unit")
                stopped = self._stop_requested.is_set() or (self.solver is not None and self.solver._should_stop())
                if not tasks and not stopped:
                    raise RuntimeError("没有找到课程任务。请先在浏览器中打开课程目录，再重新扫描。")
                if tasks:
                    with self._lock:
                        for index, task in enumerate(tasks):
                            task["id"] = f"task-{index}"
                            if (is_talk_with_ai_title(task.get("l1_title"))
                                    or is_talk_with_ai_title(task.get("display"))):
                                task["skip_reason"] = "talk_with_ai"
                        self._tasks = tasks
                        self._selected = {t["id"] for t in tasks if t.get("is_compulsory")
                                          and t.get("status") != "done" and selectable_task(t, self._exclude_ungraded)}
                    self._add_log(f"扫描完成，共发现 {len(tasks)} 项任务。", "success")
                    skipped_ai = [t for t in tasks
                                  if is_talk_with_ai_title(t.get("l1_title"))
                                  or is_talk_with_ai_title(t.get("display"))]
                    if skipped_ai:
                        names = "\u3001".join(
                            str(t.get("l1_title") or t.get("display") or "")[:40] for t in skipped_ai[:5])
                        self._add_log(
                            f"已识别 {len(skipped_ai)} 个 Talk with AI 任务，自动跳过（保留未完成）：{names}",
                            "warning")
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
                    ok = self.solver.solve_current_page()
                    if not ok and getattr(self.solver, '_last_tab_outcome', '') == 'skipped_talk_with_ai':
                        self._add_log("当前页面是 Talk with AI 题目，已自动跳过（保留未完成）。", "warning")
                    elif not ok and not self.solver._should_stop():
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
                if self._elapsed_start is not None:
                    self._elapsed_seconds = int(time.time() - self._elapsed_start)
                    self._elapsed_start = None
                self._operation = None

    def _run_study_time(self):
        """刷必修学习时长：一次发现全课程媒体任务，按单元轮换前台播放。

        与答题完全独立：不读题目、不提交答案，只驱动课件媒体的真实播放，
        靠平台自己的播放计时累计「必修学习时长」。
        """
        from . import study_time as study

        config = getattr(self.bot, "config", None)
        target = float(getattr(config, "study_time_target", 100.0) or 100.0)
        rate = float(getattr(config, "study_time_rate", 1.0) or 1.0)
        poll = float(getattr(config, "study_time_poll", 120.0) or 120.0)
        max_hours = float(getattr(config, "study_time_max_hours", 0.0) or 0.0)
        rotate_minutes = float(getattr(config, "study_time_rotate_minutes", 20.0) or 20.0)

        driver = self.driver
        if driver is None:
            raise RuntimeError("浏览器未就绪，请先点击「重启浏览器」并完成登录。")

        # 1) 找一个 ucloud 标签作读分页，顺带取资源 ID
        read_handle = ""
        resource_id = None
        try:
            handles = list(driver.window_handles or [])
        except Exception:
            handles = []
        for handle in handles:
            try:
                driver.switch_to.window(handle)
                route = driver.current_url or ""
            except Exception:
                continue
            if not route.startswith("https://ucloud.unipus.cn/"):
                continue
            if not read_handle:
                read_handle = handle
            candidate = study.parse_resource_id(route)
            if candidate and not resource_id:
                resource_id = candidate
        if not read_handle:
            # 重启浏览器后可能只停在课件页（ucontent），一个 ucloud 标签都没有；
            # 这里自愈：拿一个可用标签导航到 ucloud 首页当读分页，没有就新开一个。
            try:
                handles = list(driver.window_handles or [])
            except Exception:
                handles = []
            if handles:
                read_handle = handles[0]
                driver.switch_to.window(read_handle)
            else:
                driver.execute_script("window.open('https://ucloud.unipus.cn/home', '_blank');")
                handles = list(driver.window_handles or [])
                read_handle = handles[-1] if handles else ""
                if read_handle:
                    driver.switch_to.window(read_handle)
            if read_handle:
                driver.get("https://ucloud.unipus.cn/home")
                time.sleep(3.0)
                self._add_log("没有找到 ucloud 标签，已自动打开课程首页作为读分页")
        if not read_handle:
            raise RuntimeError("请先启动浏览器并完成登录。")

        # 没停在教材目录页也能拿 resourceId：登录后的课程列表接口自带这个 ID，
        # 取第一门（当前只学一门）后自己导航到目录页，省掉手动开网页这一步。
        if not resource_id:
            driver.switch_to.window(read_handle)
            auto_info = study.discover_course(driver, None)
            if auto_info.get("error") or not auto_info.get("courseResourceId"):
                raise RuntimeError("读不到课程信息，请确认已登录且账号下有课程。")
            resource_id = auto_info["courseResourceId"]
            driver.get(f"https://ucloud.unipus.cn/app/cmgt/resource-detail/{resource_id}")
            time.sleep(3.0)
            self._add_log(f"自动打开教材目录页（资源 {resource_id}）")

        # 2) 读教材实例 / 班级 / 账户标识（不同账户、不同课程分开索引）
        driver.switch_to.window(read_handle)
        info = study.discover_course(driver, resource_id)
        if info.get("error"):
            raise RuntimeError(f"读取教材信息失败：{info['error']}")
        instance_id, class_id = study.normalize_ids(
            info.get("courseInstanceId"), info.get("classId"))
        if not instance_id or not class_id:
            raise RuntimeError("没读到教材实例/班级信息，请刷新课程目录页后重试。")
        self._add_log(f"教材：{info.get('courseName') or '未知'}")
        resource_instance = str(info.get('resourceInstanceId') or '').strip()
        if not resource_instance:
            raise RuntimeError("课程没有资源实例 ID，请刷新课程目录页后重试。")

        # 3) 一次发现全课程媒体任务（本地索引超龄会自动刷新，课程改动不用手删缓存）
        driver.switch_to.window(read_handle)
        self._add_log("发现全课程带音视频的任务（优先读本地索引）...")
        discovered = study.discover_media_tasks(driver, resource_instance, resource_id)
        if discovered.get("error"):
            raise RuntimeError(f"发现媒体任务失败：{discovered['error']}")
        by_unit = discovered.get("by_unit") or {}
        units = [u for u, ts in by_unit.items() if ts and u != 'Course preview']
        if not units:
            raise RuntimeError("这门课没有找到带音视频的任务。")
        if discovered.get("from_cache"):
            age = discovered.get("age_hours")
            cache_note = "（本地索引" + (f"，{age:.1f} 小时前更新" if age is not None else "") + "）"
        else:
            reason = discovered.get("refresh_reason") or ""
            cache_note = f"（已联网更新并缓存{'：' + reason if reason else ''}）"
        self._add_log(f"共 {len(units)} 个单元、{discovered.get('media_total', 0)} 个带媒体任务{cache_note}")
        dropped = discovered.get('dropped_elective') or 0
        if dropped:
            self._add_log(f"已剔除 {dropped} 个口语练习/非必修媒体（课件页无播放器，刷了不计必修时长）")
        for u in units:
            ts = by_unit[u]
            self._add_log(f"  {u} → {ts[0]['name']}（{len(ts)} 个可选）")

        # 4) 读分页另开一个标签；当前标签专门放课件
        # 注意 discovery 为了让同源读 body 会把当前标签导航到接口地址，
        # 所以这里不能拿 current_url 当读分页，直接开 ucloud 首页（同源、可跑 fetch）。
        media_handle = read_handle
        before_handles = list(driver.window_handles or [])
        driver.execute_script("window.open('https://ucloud.unipus.cn/home', '_blank');")
        after_handles = list(driver.window_handles or [])
        fresh = [h for h in after_handles if h not in before_handles]
        if not fresh:
            raise RuntimeError("开不出读分标签页，请重试。")
        read_handle = fresh[-1]
        driver.switch_to.window(read_handle)
        time.sleep(3.0)

        # 5) 带媒体任务拼成随机播放池：每次启动顺序都不同，不会永远从 Unit 1 重头刷
        course = study.course_key(resource_id, instance_id)
        skip_paths = study.load_no_media(course)
        rotation = study.build_rotation(by_unit, units, exclude=skip_paths)
        if not rotation:
            # 黑名单（或课程结构变化）把候选全滤掉了：忽略黑名单重建，别给空池
            rotation = study.build_rotation(by_unit, units)
            if rotation:
                self._add_log("无媒体黑名单把候选全滤掉了，已忽略黑名单重建轮换池", "warning")
        if skip_paths:
            self._add_log(f"历史无媒体任务 {len(skip_paths)} 个，本次直接跳过")
        if not rotation:
            raise RuntimeError("没找到可播放的媒体任务（可能全被标记为无媒体），请稍后重试。")
        self._add_log(f"轮换池：{len(rotation)} 个带媒体任务，顺序随机，播完即切下一个")

        play_queue = []  # 本轮还没播过的候选；一整轮播完自动重新洗牌

        def draw_item():
            if not play_queue:
                play_queue.extend(rotation)
                random.shuffle(play_queue)
            return play_queue.pop(0)

        # 6) 满分秒数动态读：优先 user-score 里的 maxValue，其次 plan/item-detail
        full = study.resolve_full_seconds(driver, instance_id, class_id)
        full_seconds = int(full.get('seconds') or study.DEFAULT_FULL_SECONDS)
        source = {'user-score': '读分响应', 'item-detail': 'item-detail 接口'}.get(
            full.get('source'), '默认 20 小时兜底')

        def relogin():
            """读分页掉登录后的自愈：用配置里的账号密码重新登录一次。"""
            if not self.bot or not hasattr(self.bot, "_login"):
                return False
            try:
                driver.switch_to.window(read_handle)
            except Exception:
                pass
            if not bool(self.bot._login()):
                return False
            try:
                driver.get("https://ucloud.unipus.cn/home")
                time.sleep(4.0)
            except Exception:
                pass
            return True

        runner = study.StudyTimeRunner(
            driver, log=self._add_log, stop_requested=self._stop_requested,
            full_seconds=full_seconds, on_session_lost=relogin)
        runner.full_seconds_source = full.get('source') or 'default'

        _first_open = [True]
        _reload_seq = [0]

        def open_rotation(item):
            _reload_seq[0] += 1
            url = study.courseware_url(resource_instance, resource_id, item['task'], cid=class_id,
                                       aitutorial_id=info.get('aitutorialId'),
                                       cloud_curricula_id=info.get('cloudCurriculaId'),
                                       rv=_reload_seq[0])
            if not url:
                self._add_log(f"  {item['unit']} 的课件地址生成失败，跳过", "warning")
                return "nourl"
            if _first_open[0]:
                # 启动首次：把媒体标签激活为浏览器内活动标签（视频在活动标签才累计时长）。
                # 这一步会 raise 一次窗口，仅发生在开始时，后续轮换不再抢焦点。
                try:
                    if driver.current_window_handle != media_handle:
                        driver.switch_to.window(media_handle)
                except Exception:
                    pass
                driver.get(url)
                _first_open[0] = False
            else:
                # 后续轮换：用 CDP 在后台标签加载带 _rv 的新 URL。
                # 课件 SPA 只响应整页导航、不响应外部改 hash——只有 hash 变化时
                # Page.navigate 不重载，视频会一直循环第一个（实测 unit1 被刷 14 小时）。
                if not runner.cdp_navigate(media_handle, url):
                    # CDP 不可用才回退到 driver.get（会短暂抢焦点）
                    try:
                        if driver.current_window_handle != media_handle:
                            driver.switch_to.window(media_handle)
                    except Exception:
                        pass
                    driver.get(url)
            count = runner.wait_media(30.0, media_handle)
            if not count:
                return "nomedia"
            runner.ensure_playing(rate=rate, loop=False, target_id=media_handle)
            return "ok"

        first = None
        for _ in range(len(rotation)):
            item = draw_item()
            outcome = open_rotation(item)
            if outcome == "ok":
                first = item
                study.clear_no_media(course, item['task'])
                break
            if outcome == "nomedia":
                study.mark_no_media(course, item['task'])
                self._add_log(f"  {item['unit']} / {item['task'].get('name')} 没渲染出音视频，"
                              "记为无媒体并换下一个", "warning")
        if first is None:
            raise RuntimeError("所有带媒体任务都没渲染出音视频，请确认登录状态后重试。")
        self._add_log(f"当前播放：{first['unit']} / {first['task']['name']}")

        def rotate(_minutes):
            """随机换一个带媒体的课件；打开后没媒体就记黑名单再换下一个。"""
            if len(rotation) < 2:
                return ""
            for _ in range(len(rotation)):
                item = draw_item()
                outcome = open_rotation(item)
                if outcome == "ok":
                    study.clear_no_media(course, item['task'])
                    return f"{item['unit']} / {item['task']['name']}"
                if outcome == "nomedia":
                    study.mark_no_media(course, item['task'])
                    self._add_log(f"  {item['unit']} / {item['task'].get('name')} 没渲染出音视频，"
                                  "记为无媒体并换下一个", "warning")
            return ""

        self._add_log(f"目标：必修学习时长刷到 {target:g} 分"
                      f"（满分 {full_seconds / 3600:g} 小时，来自{source}；倍率 {rate:g}）")

        def report(item):
            with self._lock:
                self._total = 1
                done = float(item.get("percent") or 0) >= target
                self._completed = 1 if done else 0

        # 读分预检 + 自愈：user-score 只在 ucloud 域可用，长时间等待/会话抖动后
        # 读分页可能掉登录或跑偏，接口会返回 HTML 登录页。起播前先读一次，
        # 读不到就把读分页重新导回 ucloud 域重试，避免直接崩。
        for _attempt in range(3):
            pre = runner.sample(instance_id, class_id, media_handle, read_handle)
            if pre.get('seconds') is not None:
                self._add_log(f"读分就绪：{pre.get('text') or pre.get('seconds')}")
                break
            self._add_log(f"读分预检失败（第 {_attempt + 1}/3 次）："
                          f"{pre.get('error') or '无秒数'}，重置读分页重试", "warning")
            try:
                if driver.current_window_handle != read_handle:
                    driver.switch_to.window(read_handle)
                driver.get("https://ucloud.unipus.cn/home")
                time.sleep(4.0)
            except Exception as exc:
                self._add_log(f"重置读分页异常：{str(exc)[:80]}", "warning")
        else:
            raise RuntimeError("读不到必修学习时长（读分页可能掉登录，请在浏览器重新登录后重试）")

        result = runner.run(instance_id, class_id, target_percent=target, rate=rate,
                            poll_seconds=poll, max_hours=max_hours,
                            media_handle=media_handle, read_handle=read_handle,
                            on_progress=report, rotate=rotate,
                            rotate_minutes=rotate_minutes)
        if result.get("stopped"):
            self._add_log("刷学习时长已停止", "warning")
        elif result.get("ok"):
            end = (result.get("end") or {}).get("seconds")
            self._add_log(f"刷学习时长结束，当前 {study.format_hms(end)}"
                          f"（折算 {study.progress_percent(end, full_seconds)}）", "success")
        else:
            raise RuntimeError(result.get("error") or "刷学习时长失败，请查看运行日志。")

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
        elif task.get("skip_reason") == "talk_with_ai":
            self._add_log(f"已跳过（Talk with AI 任务，保留未完成）：{task.get('l1_title', '')}", "warning")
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

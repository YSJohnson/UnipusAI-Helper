from __future__ import annotations

import logging
import json
import os
import queue
import signal
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from logging.handlers import RotatingFileHandler
from pathlib import Path

from PySide6.QtCore import (QAbstractListModel, QFileSystemWatcher, QModelIndex, QObject, Property,
                            QTimer, Qt, QUrl, Signal, Slot, QtMsgType, qInstallMessageHandler)
from PySide6.QtGui import QFont, QFontDatabase, QGuiApplication, QIcon
from PySide6.QtQml import QQmlApplicationEngine, QQmlComponent, QQmlEngine
from PySide6.QtQuickControls2 import QQuickStyle
from shiboken6 import delete as delete_qt_object

from .accuracy_control import parse_target_accuracy
from .paths import PROJECT_ROOT, QML_DIR
from .record_skip import normalize_skip_record_mode
from .task_grading import score_text
from .workbench_controller import (WorkbenchController, api_error_body, api_error_summary,
                                   is_model_missing_error, is_region_blocked_error,
                                   rejects_max_tokens_field)


TALK_WITH_AI_HINT = "Talk with AI 任务：需要和 AI 实时对话，助手不支持，已自动跳过"


DEFAULT_CONFIG = {
    "username": "",
    "password": "",
    "url": "https://uai.unipus.cn/sso/index.html?service=https%3A%2F%2Fucloud.unipus.cn%2Fhome",
    "token_full": "",
    "api_key": "",
    "base_url": "",
    "model": "",
    "max_tokens": 32768,
    "temperature": 0.3,
    "record_score_threshold": 70,
    "score_threshold": 80,
    "target_accuracy": 100,
    "skip_record_mode": "off",
    "debug_mode": False,
    "tts_engine": "auto",
    "tts_voice": "",
    "tts_proxy": "",
    "cosyvoice_url": "http://127.0.0.1:8001",
    "cosyvoice_python": "",
    "cosyvoice_server": "",
    "cosyvoice_prompt_wav": "",
    "cosyvoice_male_wav": "",
    "cosyvoice_default_voice": "male",
    "cosyvoice_custom_voice": False,
    "cosyvoice_custom_wav": "",
    "cosyvoice_custom_txt": "",
    "cosyvoice_autostart": True,
    "cosyvoice_cache_enabled": True,
    "cosyvoice_cache_dir": "",
    "cosyvoice_cache_max_mb": 1024,
    "browser": "edge",
    "mute_web": True,
    "screenshot": False,
    "answer_api_enabled": True,
    "update_check": True,
    # 刷学习时长：留空 = 用程序内默认值；cycle 默认 0（关闭定时重启）
    "study_time_target": 100,
    "study_time_rate": 1,
    "study_time_poll": 120,
    "study_time_max_hours": 0,
    "study_time_rotate_minutes": 20,
    "study_time_cycle_minutes": 0,
}


def config_bool(value, default=False):
    """布尔配置归一化：兼容 JSON 布尔、0/1 与 "false"/"off" 这类字符串。"""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("", "none", "null"):
        return default
    return text not in ("0", "false", "no", "off", "disabled", "disable")


def load_config(path):
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        merged = dict(DEFAULT_CONFIG)
        merged.update(cfg)
        return merged
    return dict(DEFAULT_CONFIG)


def save_config(path, data: dict):
    out = dict(data)
    token = out.get("token_full", "")
    if token and isinstance(token, str):
        token = token.strip()
        if (token.startswith("'") and token.endswith("'")) or (
            token.startswith('"') and token.endswith('"')
        ):
            token = token[1:-1].strip()
        out["token_full"] = token

    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    return True


API_PROBE_TIMEOUT = 10


def _api_url(base, suffix):
    base = str(base or "").strip().rstrip("/")
    return base + suffix if base else ""


def _api_headers(api_key):
    headers = {"Accept": "application/json"}
    key = str(api_key or "").strip()
    if key:
        headers["Authorization"] = "Bearer " + key
    return headers


def _error_body(exc, limit=1024):
    """读取（并缓存）HTTP 错误响应体，供字段判定与错误摘要复用。"""
    return api_error_body(exc, limit)


def parse_model_ids(payload):
    """兼容 {"data": [{"id": ...}]} 与直接数组两种模型清单结构。"""
    if isinstance(payload, dict) and isinstance(payload.get("data"), list):
        items = payload["data"]
    elif isinstance(payload, list):
        items = payload
    else:
        raise ValueError("unsupported models payload")
    ids, seen = [], set()
    for item in items:
        value = item.get("id") if isinstance(item, dict) else item
        if not isinstance(value, str):
            continue
        value = value.strip()
        if value and value not in seen:
            seen.add(value)
            ids.append(value)
    return ids


def _get_models(base, api_key):
    request = urllib.request.Request(_api_url(base, "/models"), method="GET",
                                     headers=_api_headers(api_key))
    with urllib.request.urlopen(request, timeout=API_PROBE_TIMEOUT) as response:
        raw = response.read(2 * 1024 * 1024)
    return json.loads(raw.decode("utf-8", "replace"))


def _chat_probe(base, api_key, model):
    """极短 chat 探活：新版模型拒绝 `max_tokens` 字段名时改用
    `max_completion_tokens` 重试一次。"""
    headers = _api_headers(api_key)
    headers["Content-Type"] = "application/json"
    started = time.monotonic()
    for field, tokens in (("max_tokens", 1), ("max_completion_tokens", 16)):
        payload = json.dumps({
            "model": model,
            "messages": [{"role": "user", "content": "ping"}],
            field: tokens,
        }).encode("utf-8")
        request = urllib.request.Request(
            _api_url(base, "/chat/completions"), data=payload, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=API_PROBE_TIMEOUT) as response:
                response.read(256)
            return time.monotonic() - started
        except urllib.error.HTTPError as exc:
            if (field == "max_tokens" and int(getattr(exc, "code", 0) or 0) == 400
                    and rejects_max_tokens_field(_error_body(exc))):
                continue
            raise


def _network_reason(exc):
    reason = getattr(exc, "reason", exc)
    text = str(reason or "").casefold()
    if isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in text or "timeout" in text:
        return "网络不通（连接超时）"
    if isinstance(reason, socket.gaierror) or "getaddrinfo" in text or "name or service" in text:
        return "网络不通（无法解析域名）"
    return "网络不通"


def _http_error_status(exc):
    code = int(getattr(exc, "code", 0) or 0)
    body = _error_body(exc)
    if is_region_blocked_error(code, body):
        return "当前网络/代理地区不受支持（HTTP 403）"
    if code in (401, 403):
        return "鉴权失败（API Key 无效或未授权 · HTTP %d）" % code
    # 参数不支持（如 `max_tokens` / temperature）也会带 "model"，不能当成模型名不存在。
    if (code in (400, 404, 422) and not rejects_max_tokens_field(body)
            and is_model_missing_error(body)):
        return "模型名不存在（HTTP %d）" % code
    if code == 404:
        return "接口地址错误（HTTP 404）"
    summary = api_error_summary(body) if code not in (401, 403, 404) else ""
    if summary:
        return "接口异常（HTTP %d）：%s" % (code, summary)
    return "接口异常（HTTP %d）" % code


def _probe_api_worker(base, api_key, model, results):
    """后台检测连通性：优先 /models，必要时用极短 chat 请求确认模型或地址。"""
    base, model = str(base or "").strip(), str(model or "").strip()
    if not base:
        results.put({"kind": "probe", "status": "请先填写 API 地址", "ok": False})
        return
    started = time.monotonic()
    model_count = None
    try:
        models = parse_model_ids(_get_models(base, api_key))
        model_count = len(models)
        if not model or model in models:
            elapsed = time.monotonic() - started
            results.put({"kind": "probe", "ok": True,
                         "status": "连接正常 · %.1f s · %d 个模型" % (elapsed, model_count)})
            return
    except urllib.error.HTTPError as exc:
        if int(getattr(exc, "code", 0) or 0) not in (404, 405):
            results.put({"kind": "probe", "status": _http_error_status(exc), "ok": False})
            return
    except ValueError:
        pass
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        results.put({"kind": "probe", "status": _network_reason(exc), "ok": False})
        return
    except Exception as exc:  # noqa: BLE001 - 兜底 HTTPException/InvalidURL 等异常，避免卡死 busy 状态
        results.put({"kind": "probe", "status": "检测失败：%s" % (str(exc)[:80] or type(exc).__name__), "ok": False})
        return
    if not model:
        results.put({"kind": "probe", "ok": False,
                     "status": "接口不支持 /models 检测，请填写模型名后重试"})
        return
    try:
        elapsed = _chat_probe(base, api_key, model)
    except urllib.error.HTTPError as exc:
        results.put({"kind": "probe", "status": _http_error_status(exc), "ok": False})
        return
    except ValueError:
        # 地址缺少 http(s):// 时 urlopen 会抛 ValueError；必须回写失败结果，否则界面一直 busy。
        results.put({"kind": "probe", "ok": False,
                     "status": "API 地址无效，请填写以 http:// 或 https:// 开头的完整地址"})
        return
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        results.put({"kind": "probe", "status": _network_reason(exc), "ok": False})
        return
    except Exception as exc:  # noqa: BLE001 - 兜底 HTTPException/InvalidURL 等异常，避免卡死 busy 状态
        results.put({"kind": "probe", "status": "检测失败：%s" % (str(exc)[:80] or type(exc).__name__), "ok": False})
        return
    status = "连接正常 · %.1f s" % elapsed
    if model_count is not None:
        status += " · %d 个模型" % model_count
    results.put({"kind": "probe", "status": status, "ok": True})


def _fetch_models_worker(base, api_key, results):
    base = str(base or "").strip()
    if not base:
        results.put({"kind": "models", "ids": [], "status": "请先填写 API 地址"})
        return
    try:
        ids = parse_model_ids(_get_models(base, api_key))
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0) or 0)
        if code in (401, 403):
            status = "拉取失败：API Key 无效或未授权（HTTP %d），可手动填写模型名" % code
        elif code == 404:
            status = "拉取失败：接口不支持 /models（HTTP 404），可手动填写模型名"
        else:
            status = "拉取失败：接口异常（HTTP %d），可手动填写模型名" % code
        results.put({"kind": "models", "ids": [], "status": status})
    except ValueError:
        results.put({"kind": "models", "ids": [],
                     "status": "拉取失败：返回格式无法识别，可手动填写模型名"})
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        results.put({"kind": "models", "ids": [],
                     "status": "拉取失败：%s，可手动填写模型名" % _network_reason(exc)})
    except Exception as exc:  # noqa: BLE001 - 兜底 HTTPException/InvalidURL 等异常，避免卡死 busy 状态
        results.put({"kind": "models", "ids": [],
                     "status": "拉取失败：%s，可手动填写模型名" % (str(exc)[:80] or type(exc).__name__)})
    else:
        if not ids:
            results.put({"kind": "models", "ids": [],
                         "status": "拉取成功但模型列表为空，可手动填写模型名"})
        else:
            results.put({"kind": "models", "ids": ids,
                         "status": "已获取 %d 个模型，选择后自动填入模型名称" % len(ids)})


class ConfigEditor(QObject):
    saved = Signal(str, bool)
    apiProbeChanged = Signal()
    modelListChanged = Signal()

    def __init__(self, path, first_run=False):
        super().__init__()
        self.path = path
        self.first_run = first_run
        self.completed = False
        self.cfg = load_config(path)
        self._api_results = queue.Queue()
        self._api_probe_status = ""
        self._api_probe_ok = False
        self._api_probe_busy = False
        self._model_list = []
        self._model_list_status = ""
        self._model_list_busy = False
        self._api_timer = QTimer(self)
        self._api_timer.setInterval(100)
        self._api_timer.timeout.connect(self._drain_api_results)
        self._api_timer.start()

    @Property("QVariantMap", constant=True)
    def values(self):
        return self.cfg

    @Property(bool, constant=True)
    def firstRun(self):
        return self.first_run

    @Property(str, notify=apiProbeChanged)
    def apiProbeStatus(self):
        return self._api_probe_status

    @Property(bool, notify=apiProbeChanged)
    def apiProbeOk(self):
        return self._api_probe_ok

    @Property(bool, notify=apiProbeChanged)
    def apiProbeBusy(self):
        return self._api_probe_busy

    @Property("QVariantList", notify=modelListChanged)
    def modelList(self):
        return self._model_list

    @Property(str, notify=modelListChanged)
    def modelListStatus(self):
        return self._model_list_status

    @Property(bool, notify=modelListChanged)
    def modelListBusy(self):
        return self._model_list_busy

    def _drain_api_results(self):
        probe_changed = models_changed = False
        while True:
            try:
                result = self._api_results.get_nowait()
            except queue.Empty:
                break
            if result.get("kind") == "probe":
                self._api_probe_busy = False
                self._api_probe_status = str(result.get("status", ""))
                self._api_probe_ok = bool(result.get("ok"))
                probe_changed = True
            elif result.get("kind") == "models":
                self._model_list = list(result.get("ids") or [])
                self._model_list_busy = False
                self._model_list_status = str(result.get("status", ""))
                models_changed = True
        if probe_changed:
            self.apiProbeChanged.emit()
        if models_changed:
            self.modelListChanged.emit()

    @Slot("QVariantMap")
    def probeApi(self, values):
        """用当前填写值发起后台连通性检测，失败不修改配置。"""
        if self._api_probe_busy:
            return
        values = values or {}
        self._api_probe_busy = True
        self._api_probe_ok = False
        self._api_probe_status = "检测中…"
        self.apiProbeChanged.emit()
        threading.Thread(
            target=_probe_api_worker,
            args=(values.get("base_url", ""), values.get("api_key", ""), values.get("model", ""),
                  self._api_results),
            daemon=True, name="config-api-probe").start()

    @Slot("QVariantMap")
    def fetchModels(self, values):
        """后台拉取 /models 列表，失败时保留手动输入。"""
        if self._model_list_busy:
            return
        values = values or {}
        self._model_list_busy = True
        self._model_list_status = "拉取中…"
        self.modelListChanged.emit()
        threading.Thread(
            target=_fetch_models_worker,
            args=(values.get("base_url", ""), values.get("api_key", ""), self._api_results),
            daemon=True, name="config-model-list").start()

    @Slot("QVariantMap")
    def save(self, values):
        data = dict(self.cfg)
        data.update(values)
        for key in DEFAULT_CONFIG:
            if key in ("debug_mode", "screenshot", "answer_api_enabled", "update_check", "mute_web",
                       "cosyvoice_custom_voice", "cosyvoice_autostart",
                       "cosyvoice_cache_enabled", "cosyvoice_cache_max_mb"):
                continue
            if key in data:
                data[key] = str(data[key]).strip()
        missing = [label for key, label in (("username", "账号"), ("password", "密码"))
                   if not str(data.get(key) or "").strip()]
        if missing:
            self.saved.emit("请填写必填项：" + "、".join(missing)
                            + "（Token 只能用于接口，不能替代网页登录）", False)
            return
        ai_fields = (("api_key", "API Key"), ("base_url", "API 地址"), ("model", "模型名称"))
        filled_ai = [key for key, _ in ai_fields if data.get(key)]
        if 0 < len(filled_ai) < len(ai_fields):
            missing_ai = [label for key, label in ai_fields if not data.get(key)]
            self.saved.emit("如需启用 AI，请补全：" + "、".join(missing_ai) + "（或全部留空仅用官方答案）", False)
            return
        data["debug_mode"] = bool(data.get("debug_mode", False))
        data["screenshot"] = bool(data.get("screenshot", False))
        data["answer_api_enabled"] = config_bool(data.get("answer_api_enabled", True), True)
        data["update_check"] = config_bool(data.get("update_check", True), True)
        data["mute_web"] = config_bool(data.get("mute_web", True), True)
        data["cosyvoice_custom_voice"] = config_bool(data.get("cosyvoice_custom_voice"), False)
        data["cosyvoice_autostart"] = config_bool(data.get("cosyvoice_autostart"), True)
        data["cosyvoice_cache_enabled"] = config_bool(data.get("cosyvoice_cache_enabled"), True)
        try:
            data["cosyvoice_cache_max_mb"] = max(
                64, int(float(str(data.get("cosyvoice_cache_max_mb") or 1024).strip())))
        except (TypeError, ValueError):
            data["cosyvoice_cache_max_mb"] = 1024
        if data["cosyvoice_custom_voice"]:
            # 自选音色必须成对：参考音频 + 逐字文本，缺一个合成就会走样
            picks = (("参考音频", str(data.get("cosyvoice_custom_wav") or "").strip(), ".wav"),
                     ("逐字文本", str(data.get("cosyvoice_custom_txt") or "").strip(), ".txt"))
            missing = [label for label, path, _ in picks if not path]
            if missing:
                self.saved.emit("自选音色需要同时选择参考音频（.wav）和逐字文本（.txt），缺少："
                                + "、".join(missing), False)
                return
            for label, path, suffix in picks:
                if not path.lower().endswith(suffix):
                    self.saved.emit(f"{label}必须是 {suffix} 文件：{path}", False)
                    return
                if not os.path.exists(path):
                    self.saved.emit(f"{label}不存在：{path}", False)
                    return
        try:
            data["max_tokens"] = int(data["max_tokens"])
        except (ValueError, TypeError):
            data["max_tokens"] = 32768
        try:
            data["temperature"] = float(data["temperature"])
        except (ValueError, TypeError):
            data["temperature"] = 0.3
        for key, label in (("record_score_threshold", "录音、朗读达标分"),
                           ("score_threshold", "其余题型达标分")):
            try:
                data[key] = float(data[key])
                if not 0 <= data[key] <= 100:
                    raise ValueError
            except (ValueError, TypeError):
                self.saved.emit(f"{label}必须是 0–100 之间的分数", False)
                return
        try:
            acc_low, acc_high, acc_text = parse_target_accuracy(data.get("target_accuracy", 100))
            if acc_low == acc_high:
                data["target_accuracy"] = int(acc_low) if acc_low.is_integer() else acc_low
            else:
                data["target_accuracy"] = acc_text
        except ValueError as exc:
            self.saved.emit(str(exc), False)
            return
        try:
            data["skip_record_mode"] = normalize_skip_record_mode(data.get("skip_record_mode", "off"))
        except ValueError as exc:
            self.saved.emit(str(exc), False)
            return
        # 刷学习时长：留空回落默认值，填了就必须是合法数字，别等到运行时才静默夹取
        for key, label, low, high in (
            ("study_time_target", "学习时长目标得分", 0.0, 100.0),
            ("study_time_rate", "播放倍速", 0.25, 16.0),
            ("study_time_poll", "读分轮询间隔", 10.0, 86400.0),
            ("study_time_max_hours", "墙钟上限小时数", 0.0, 100000.0),
            ("study_time_rotate_minutes", "轮换间隔", 1.0, 100000.0),
            ("study_time_cycle_minutes", "定时重启间隔", 0.0, 100000.0),
        ):
            raw = str(data.get(key, "") or "").strip()
            if raw == "":
                data[key] = ""
                continue
            try:
                value = float(raw)
            except (TypeError, ValueError):
                self.saved.emit(f"{label}必须是数字（留空用默认值）", False)
                return
            if not low <= value <= high:
                self.saved.emit(f"{label}需在 {low:g}–{high:g} 之间", False)
                return
            data[key] = value
        try:
            save_config(self.path, data)
        except Exception as exc:
            self.saved.emit(f"保存失败：{exc}", False)
            return
        self.cfg = data
        self.completed = True
        self.saved.emit("配置已保存" if self.first_run else "配置已保存，重新启动后生效", True)


def setup_first_run():
    QQuickStyle.setStyle("Basic")
    app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
    configure_ui_font(app)
    editor = ConfigEditor(PROJECT_ROOT / "config.json", first_run=True)
    engine = QQmlApplicationEngine()
    engine.rootContext().setContextProperty("configEditor", editor)
    engine.load(QUrl.fromLocalFile(str(QML_DIR / "ConfigEditor.qml")))
    if not engine.rootObjects():
        raise RuntimeError("配置界面加载失败")
    app.exec()
    delete_qt_object(engine)
    return app, editor.completed


def configure_ui_font(app):
    families = set(QFontDatabase.families())
    preferred = (("Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", "Source Han Sans SC")
                 if sys.platform == "win32" else
                 ("PingFang SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei UI"))
    family = next((name for name in preferred if name in families), app.font().family())
    font = QFont(family, 10, QFont.Weight.Medium)
    font.setHintingPreference(QFont.HintingPreference.PreferFullHinting)
    app.setFont(font)
    return family


class TaskListModel(QAbstractListModel):
    fields = ("taskId", "title", "isRequired", "status", "chosen", "scored", "statusName",
              "sectionHeader", "selectable", "scoreText", "scoreAbnormal",
              "leaves", "leafSummary", "skipHint")
    roles = {Qt.UserRole + i + 1: name.encode() for i, name in enumerate(fields)}

    def __init__(self, parent=None):
        super().__init__(parent)
        self.rows = []

    def rowCount(self, parent=QModelIndex()):
        return 0 if parent.isValid() else len(self.rows)

    def roleNames(self):
        return self.roles

    def data(self, index, role=Qt.DisplayRole):
        if not index.isValid() or index.row() >= len(self.rows):
            return None
        name = self.roles.get(role)
        return self.rows[index.row()].get(name.decode()) if name else None

    def update(self, rows):
        if self.rows and not rows:
            self.beginRemoveRows(QModelIndex(), 0, len(self.rows) - 1)
            self.rows = []
            self.endRemoveRows()
            return
        if rows and not self.rows:
            self.beginInsertRows(QModelIndex(), 0, len(rows) - 1)
            self.rows = rows
            self.endInsertRows()
            return
        if [r["taskId"] for r in rows] != [r["taskId"] for r in self.rows]:
            self.beginResetModel()
            self.rows = rows
            self.endResetModel()
            return
        for i, row in enumerate(rows):
            previous = self.rows[i]
            roles = [role for role, name in self.roles.items()
                     if previous.get(name.decode()) != row.get(name.decode())]
            if roles:
                self.rows[i] = row
                self.dataChanged.emit(self.index(i), self.index(i), roles)


def task_section_label(section, title):
    parts = []
    for part in section.split("/"):
        part = part.strip()
        if part and (not parts or part.casefold() != parts[-1].casefold()):
            parts.append(part)
    if parts and parts[-1].casefold() == title.strip().casefold():
        parts.pop()
    return " / ".join(parts)


class NativeBridge(QObject):
    changed = Signal()
    unitsChanged = Signal()
    noticeChanged = Signal()

    def __init__(self, controller, parent=None):
        super().__init__(parent)
        self.controller = controller
        self._state = {}
        self._units = []
        self._summary = {}
        self._unit = "all"
        self._filter = "all"
        self._query = ""
        self._notice = ""
        self.task_model = TaskListModel(self)
        self.refresh()
        self.timer = QTimer(self)
        self.timer.setInterval(250)
        self.timer.timeout.connect(self.refresh)
        self.timer.start()

    @Property("QVariantMap", notify=changed)
    def state(self):
        return self._state

    @Property("QVariantList", notify=unitsChanged)
    def units(self):
        return self._units

    @Property("QVariantMap", notify=changed)
    def summary(self):
        return self._summary

    @Property(str, notify=changed)
    def activeUnit(self):
        return self._unit

    @Property(str, notify=changed)
    def activeFilter(self):
        return self._filter

    @Property(str, notify=noticeChanged)
    def notice(self):
        return self._notice

    def _result(self, result):
        if not result.get("ok"):
            self._notice = result.get("error", "操作未完成，请重试")
            self.noticeChanged.emit()
        self.refresh(force=True)

    @Slot()
    def dismissNotice(self):
        self._notice = ""
        self.noticeChanged.emit()

    @Slot()
    def resetFilters(self):
        self._filter = "all"
        self._query = ""
        self.refresh(force=True)

    @Slot(str)
    def chooseUnit(self, unit):
        self._unit = unit
        self.refresh(force=True)

    @Slot(str)
    def chooseFilter(self, value):
        self._filter = value
        self.refresh(force=True)

    @Slot(str)
    def search(self, query):
        self._query = query.casefold().strip()
        self.refresh(force=True)

    @Slot(str, bool)
    def selectTask(self, task_id, chosen):
        self._result(self.controller.set_selection([task_id], chosen))

    @Slot(str)
    def selectVisible(self, mode):
        self._result(self.controller.select_tasks(mode, [r["taskId"] for r in self.task_model.rows]))

    @Slot()
    def toggleVisible(self):
        rows = [r for r in self.task_model.rows if r["selectable"]]
        self._result(self.controller.set_selection(
            [r["taskId"] for r in rows], not (rows and all(r["chosen"] for r in rows))))

    @Slot()
    def clearSelection(self):
        self._result(self.controller.select_tasks("none", [t["id"] for t in self._state["tasks"]]))

    @Slot(bool)
    def excludeUngraded(self, value):
        self._result(self.controller.set_exclude_ungraded(value))

    @Slot(str, result=bool)
    def start(self, action):
        result = self.controller.start_action(action)
        self._result(result)
        return bool(result.get("ok"))

    @Slot()
    def stop(self):
        self._result(self.controller.stop())

    @Slot()
    def restartBrowser(self):
        self._result(self.controller.restart_browser())

    @Slot()
    def testApi(self):
        self._result(self.controller.test_api())

    @Slot()
    def copyLogs(self):
        QGuiApplication.clipboard().setText("\n".join(
            f'{row["time"]}  {row["message"]}' for row in self._state["logs"]))
        self._notice = "运行日志已复制"
        self.noticeChanged.emit()

    @Slot()
    def refresh(self, force=False):
        state = self.controller.snapshot()
        if not force and state == self._state:
            return
        tasks = state["tasks"]
        units = []
        for unit in dict.fromkeys(t["unit"] for t in tasks):
            group = [t for t in tasks if t["unit"] == unit]
            units.append({"name": unit, "title": group[0]["unitName"], "total": len(group),
                          "done": sum(t["status"] == "done" for t in group)})
        if units != self._units:
            self._units = units
            self.unitsChanged.emit()
        if self._unit != "all" and not any(u["name"] == self._unit for u in self._units):
            self._unit = "all"
        scoped = [t for t in tasks if self._unit == "all" or t["unit"] == self._unit]
        counts = {"all": len(scoped), "pending": sum(t["status"] != "done" for t in scoped),
                  "done": sum(t["status"] == "done" for t in scoped),
                  "required": sum(t["required"] for t in scoped)}
        visible = [t for t in scoped if (
            self._query in (f'{t["title"]} {t["section"]} {t["unit"]} {score_text(t.get("score"))} ' + (
                "不计分" if t["scored"] is False else "计分未知" if t["scored"] is None else "计分")).casefold()) and (
            self._filter == "all" or self._filter == "pending" and t["status"] != "done"
            or self._filter == "done" and t["status"] == "done"
            or self._filter == "required" and t["required"])]
        statuses = {"done": "已完成", "doing": "进行中", "todo": "未开始", "unknown": "待确认",
                    "needs_upload": "待上传"}
        rows = [dict(t, taskId=t["id"], chosen=t["selected"], isRequired=t["required"],
                     statusName=statuses.get(t["status"], "待确认"),
                     scoreText=f'{score_text(t.get("score"))} 分' if t.get("score") is not None else "",
                     scoreAbnormal=bool(t.get("score_abnormal")),
                     skipHint=(TALK_WITH_AI_HINT if t.get("skipReason") == "talk_with_ai" else ""),
                     selectable=not (state["excludeUngraded"] and t["scored"] is False)
                                 and t.get("skipReason") != "talk_with_ai")
                for t in visible]
        previous_group = None
        for row in rows:
            section = task_section_label(row["section"], row["title"])
            group = (row["unit"], section)
            label = " / ".join(part for part in (row["unit"], section) if part) if self._unit == "all" else section
            row["sectionHeader"] = label if group != previous_group else ""
            previous_group = group
        self.task_model.update(rows)
        selected = [t for t in tasks if t["selected"]]
        selectable = [t for t in visible if not (state["excludeUngraded"] and t["scored"] is False)
                      and t.get("skipReason") != "talk_with_ai"]
        selected_visible = sum(t["selected"] for t in visible)
        leaf_done = leaf_pending = leaf_total = leaf_excluded = 0
        leaf_confirmed_rows = leaf_unconfirmed_rows = 0
        for task in tasks:
            summary = task.get("leafSummary") or {}
            if not summary:
                continue
            leaf_total += int(summary.get("total") or 0)
            leaf_done += int(summary.get("completed") or 0)
            leaf_pending += int(summary.get("pending") or 0)
            leaf_excluded += int(summary.get("excludedCount") or 0)
            if summary.get("confirmed"):
                leaf_confirmed_rows += 1
            elif summary.get("total"):
                leaf_unconfirmed_rows += 1
        self._summary = {
            "counts": counts, "visible": len(visible), "selected": len(selected),
            "selectedUnits": len(set(t["unit"] for t in selected)),
            "selectableVisible": len(selectable),
            "selectedVisible": selected_visible, "selectedHidden": len(selected) - selected_visible,
            "allChecked": bool(selectable) and all(t["selected"] for t in selectable),
            "someChecked": any(t["selected"] for t in selectable),
            "total": len(tasks),
            "unitTitle": scoped[0]["unitName"] if self._unit != "all" and scoped else "",
            "uploadTasks": [{"unit": t["unit"], "title": t["title"], "section": t["section"],
                             "notes": list(t.get("uploadNotes") or [])}
                            for t in tasks if t["status"] == "needs_upload"],
            "leaves": {"done": leaf_done, "pending": leaf_pending, "total": leaf_total,
                       "excluded": leaf_excluded, "confirmedRows": leaf_confirmed_rows,
                       "unconfirmedRows": leaf_unconfirmed_rows},
        }
        self._state = state
        self.changed.emit()


class UiReloader(QObject):
    """开发模式下的界面热重载：看护 QML/Python 文件并重建窗口。

    重载前先离线编译全部 QML；失败时保留原窗口并提示，避免白屏退出。
    重建只替换 QML 窗口，工作台状态与后台任务由 NativeBridge/Controller 持有，
    因此任务运行中也能安全换窗口（任务运行中触发的自动重载会延后到空闲时）。
    """

    statusChanged = Signal()
    configOpenChanged = Signal()

    def __init__(self, engine, bridge, config_editor, main_qml, watch=True, parent=None):
        super().__init__(parent)
        self._engine = engine
        self._bridge = bridge
        self._config_editor = config_editor
        self._main_qml = Path(main_qml)
        self._status = ""
        self._failed = False
        self._reloading = False
        self._config_open = False
        self._pending_kind = ""
        self._changed_kind = ""
        self._connected = False
        self._watcher = QFileSystemWatcher(self)
        self._debounce = QTimer(self)
        self._debounce.setSingleShot(True)
        self._debounce.setInterval(500)
        self._debounce.timeout.connect(self._on_files_settled)
        self._status_timer = QTimer(self)
        self._status_timer.setSingleShot(True)
        self._status_timer.timeout.connect(self.dismissStatus)
        if watch:
            self._watcher.fileChanged.connect(self._on_file_changed)
            self._watcher.directoryChanged.connect(self._on_directory_changed)
            for directory in (QML_DIR, PROJECT_ROOT / "unipus_helper"):
                if directory.is_dir():
                    self._watcher.addPath(str(directory))
            self._refresh_watched_files()
            self._bridge.changed.connect(self._apply_pending)
            self._connected = True

    @Property(str, notify=statusChanged)
    def status(self):
        return self._status

    @Property(bool, notify=statusChanged)
    def failed(self):
        return self._failed

    @Property(bool, notify=configOpenChanged)
    def configOpen(self):
        return self._config_open

    @Slot(bool)
    def setConfigOpen(self, value):
        """配置窗口打开时禁止换窗，避免未保存编辑随旧窗口一起销毁。"""
        value = bool(value)
        if value == self._config_open:
            return
        self._config_open = value
        self.configOpenChanged.emit()

    def current_engine(self):
        return self._engine

    def _set_status(self, text, failed=False, timeout=6000):
        self._status = text
        self._failed = failed
        self.statusChanged.emit()
        self._status_timer.stop()
        if timeout:
            self._status_timer.start(timeout)

    @Slot()
    def dismissStatus(self):
        self._status_timer.stop()
        if self._status:
            self._status = ""
            self._failed = False
            self.statusChanged.emit()

    def _watched_files(self):
        paths = [str(path) for path in sorted(QML_DIR.glob("*.qml"))]
        paths.extend(str(path) for path in sorted((PROJECT_ROOT / "unipus_helper").glob("*.py")))
        entry = PROJECT_ROOT / "UnipusAI_Helper.py"
        if entry.exists():
            paths.append(str(entry))
        return paths

    def _refresh_watched_files(self):
        try:
            current = set(self._watcher.files())
            desired = set(self._watched_files())
            stale = current - desired
            if stale:
                self._watcher.removePaths(sorted(stale))
            missing = desired - current
            if missing:
                self._watcher.addPaths(sorted(missing))
        except RuntimeError:
            pass

    def _on_directory_changed(self, _path):
        self._refresh_watched_files()

    def _on_file_changed(self, path):
        # 编辑器原子保存会替换文件，重挂一次以免丢失监听。
        self._refresh_watched_files()
        suffix = Path(path).suffix.lower()
        if suffix not in (".qml", ".py"):
            return
        self._changed_kind = suffix
        self._debounce.start()

    def _on_files_settled(self):
        if not self._changed_kind:
            return
        if self._bridge.state.get("busy"):
            self._pending_kind = self._changed_kind
            note = ("检测到 Python 文件变更；当前任务结束后自动重载窗口，"
                    "Python 逻辑仍需重启进程生效") if self._changed_kind == ".py" else \
                "检测到 QML 文件变更；当前任务结束后自动重载界面"
            self._set_status(note, timeout=0)
            return
        self._trigger(self._changed_kind)

    def _apply_pending(self):
        if not self._pending_kind or self._bridge.state.get("busy"):
            return
        kind = self._pending_kind
        self._pending_kind = ""
        self._trigger(kind)

    def _trigger(self, kind):
        note = "（Python 逻辑需重启进程生效）" if kind == ".py" else ""
        self._reload(prefix="检测到文件变更，已重载界面", note=note)

    @Slot()
    def reload(self):
        self._reload(prefix="界面已重载")

    def _validate(self):
        engine = QQmlEngine()
        try:
            engine.addImportPath(str(QML_DIR))
            for path in sorted(QML_DIR.glob("*.qml")):
                component = QQmlComponent(engine, QUrl.fromLocalFile(str(path)))
                try:
                    if component.status() != QQmlComponent.Status.Ready:
                        messages = [error.toString() for error in component.errors()]
                        detail = messages[0] if messages else "编译失败"
                        return "%s: %s" % (path.name, " ".join(detail.split()))
                finally:
                    delete_qt_object(component)
            return ""
        finally:
            delete_qt_object(engine)

    def _reload(self, prefix, note=""):
        if self._reloading:
            return False
        if self._config_open:
            self._set_status("配置窗口未关闭，请先保存并关闭配置窗口后再重载界面",
                             failed=True, timeout=0)
            return False
        if self._bridge.state.get("busy"):
            self._set_status("当前任务运行中，请等任务结束后再重载界面",
                             failed=True, timeout=0)
            return False
        self._reloading = True
        try:
            error = self._validate()
            if error:
                self._set_status("界面重载失败，已保留当前窗口：%s" % error, failed=True, timeout=0)
                return False
            new_engine = QQmlApplicationEngine()
            try:
                context = new_engine.rootContext()
                context.setContextProperty("configEditor", self._config_editor)
                context.setContextProperty("workbench", self._bridge)
                context.setContextProperty("taskModel", self._bridge.task_model)
                context.setContextProperty("uiReloader", self)
                new_engine.load(QUrl.fromLocalFile(str(self._main_qml)))
                roots = new_engine.rootObjects()
            except Exception as exc:  # noqa: BLE001
                delete_qt_object(new_engine)
                self._set_status("界面重载失败，已保留当前窗口：%s" % exc, failed=True, timeout=0)
                return False
            if not roots:
                delete_qt_object(new_engine)
                self._set_status("界面重载失败，已保留当前窗口（详见 logs/native-ui.log）",
                                 failed=True, timeout=0)
                return False
            old_engine, self._engine = self._engine, new_engine
            old_roots = old_engine.rootObjects()
            if old_roots:
                try:
                    roots[0].setGeometry(old_roots[0].geometry())
                except Exception:  # noqa: BLE001
                    pass
                for old in old_roots:
                    old.setVisible(False)
            QTimer.singleShot(0, lambda engine=old_engine: self._dispose_engine(engine))
            self._set_status(prefix + note)
            return True
        finally:
            self._reloading = False

    @staticmethod
    def _dispose_engine(engine):
        """旧 engine 只交给 Qt 延迟析构，绝不在这里 shiboken 硬删。

        硬删（delete_qt_object）会连带销毁仍被 QML 对象/信号引用的子对象，
        Qt6 在 Windows 上会以 0xc0000409 fail-fast 直接终止进程。
        """
        try:
            engine.deleteLater()
        except Exception:  # noqa: BLE001
            pass

    def shutdown(self):
        self._debounce.stop()
        self._status_timer.stop()
        if self._connected:
            try:
                self._bridge.changed.disconnect(self._apply_pending)
            except (RuntimeError, TypeError):
                pass
            self._connected = False
        try:
            files = self._watcher.files()
            if files:
                self._watcher.removePaths(files)
            directories = self._watcher.directories()
            if directories:
                self._watcher.removePaths(directories)
        except RuntimeError:
            pass


class NativeModernGUI(WorkbenchController):
    def mainloop(self, *, screenshot=None, close_after=None):
        QQuickStyle.setStyle("Basic")
        app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        app.setApplicationName("UnipusAI-Helper")
        app.setOrganizationName("UnipusAI-Helper")
        # 别让「窗口暂时全部不可见」被当成退出信号：热重载/重建窗口时会先隐藏旧窗口，
        # 默认的 quitOnLastWindowClosed=True 会在那一瞬间 app.quit()，进程直接没了。
        # 真正的退出交给 Main.qml 的 onClosing -> Qt.quit()。
        app.setQuitOnLastWindowClosed(False)
        app.setWindowIcon(QIcon(str(QML_DIR / "icons" / "app.svg")))
        app.styleHints().setColorScheme(Qt.ColorScheme.Dark)
        configure_ui_font(app)
        log_path = PROJECT_ROOT / "logs" / "native-ui.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        qt_logger = logging.getLogger("UnipusAI.Native")
        qt_logger.setLevel(logging.WARNING)
        qt_logger.propagate = False
        log_file = RotatingFileHandler(log_path, maxBytes=1_000_000, backupCount=1, encoding="utf-8")
        log_file.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        qt_logger.addHandler(log_file)

        def qt_message(kind, context, message):
            if kind in (QtMsgType.QtWarningMsg, QtMsgType.QtCriticalMsg, QtMsgType.QtFatalMsg):
                qt_logger.warning("%s:%s %s", context.file or "Qt", context.line, message)
                print(f"Qt: {message}", file=sys.stderr)

        previous_handler = qInstallMessageHandler(qt_message)
        engine = QQmlApplicationEngine()
        bridge = NativeBridge(self)
        config_editor = ConfigEditor(PROJECT_ROOT / "config.json")
        # 热重载只是开发期便利：它会销毁旧 QML engine 再建新窗口，
        # 而销毁带活动 QML 对象的 engine 在 Windows/PySide6 上会原生崩溃
        # （Qt6Gui.dll 0xc0000409，进程直接消失、Python 来不及记日志）。
        # 所以默认关闭，需要时显式设 UNIPUS_UI_AUTORELOAD=1 打开。
        auto_reload = (not getattr(sys, "frozen", False)
                       and os.environ.get("UNIPUS_UI_AUTORELOAD", "0") == "1")
        reloader = UiReloader(engine, bridge, config_editor, QML_DIR / "Main.qml",
                              watch=auto_reload)
        self.check_for_update()
        engine.rootContext().setContextProperty("configEditor", config_editor)
        engine.rootContext().setContextProperty("workbench", bridge)
        engine.rootContext().setContextProperty("taskModel", bridge.task_model)
        engine.rootContext().setContextProperty("uiReloader", reloader)
        pulse = QTimer()
        pulse.timeout.connect(lambda: None)
        pulse.start(100)
        signals = [signal.SIGINT]
        if hasattr(signal, "SIGBREAK"):
            signals.append(signal.SIGBREAK)
        previous_signals = {sig: signal.getsignal(sig) for sig in signals}
        for sig in signals:
            signal.signal(sig, lambda *_: app.quit())
        app.aboutToQuit.connect(bridge.timer.stop)
        app.aboutToQuit.connect(self.close)
        deferred = []
        def schedule(milliseconds, callback):
            timer = QTimer(bridge)
            timer.setSingleShot(True)
            timer.timeout.connect(callback)
            timer.start(milliseconds)
            deferred.append(timer)
        try:
            engine.load(QUrl.fromLocalFile(str(QML_DIR / "Main.qml")))
            if not engine.rootObjects():
                raise RuntimeError(f"QML 界面加载失败，诊断日志：{log_path}")
            engine.setIncubationController(None)
            window = engine.rootObjects()[0]
            if screenshot:
                def capture():
                    destination = Path(screenshot).resolve()
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    roots = reloader.current_engine().rootObjects()
                    target = roots[0] if roots else window
                    if not target.grabWindow().save(str(destination)):
                        qt_logger.warning("截图保存失败：%s", destination)
                schedule(1000, capture)
            if close_after:
                schedule(close_after, app.quit)
            result = app.exec()
        finally:
            pulse.stop()
            bridge.timer.stop()
            for timer in deferred:
                timer.stop()
            app.aboutToQuit.disconnect(bridge.timer.stop)
            app.aboutToQuit.disconnect(self.close)
            for sig, previous in previous_signals.items():
                signal.signal(sig, previous)
            self.close()
            reloader.shutdown()
            delete_qt_object(reloader.current_engine())
            delete_qt_object(reloader)
            delete_qt_object(bridge)
            qInstallMessageHandler(previous_handler)
            qt_logger.removeHandler(log_file)
            log_file.close()
        return result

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

from PySide6.QtCore import (QAbstractListModel, QModelIndex, QObject, Property,
                            QTimer, Qt, QUrl, Signal, Slot, QtMsgType, qInstallMessageHandler)
from PySide6.QtGui import QFont, QFontDatabase, QGuiApplication, QIcon
from PySide6.QtQml import QQmlApplicationEngine
from PySide6.QtQuickControls2 import QQuickStyle
from shiboken6 import delete as delete_qt_object

from .accuracy_control import parse_target_accuracy
from .paths import PROJECT_ROOT, QML_DIR
from .record_skip import normalize_skip_record_mode
from .task_grading import score_text
from .workbench_controller import WorkbenchController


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
    "browser": "edge",
    "screenshot": False,
    "answer_api_enabled": True,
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


def _error_body(exc, limit=512):
    try:
        raw = exc.read(limit)
    except Exception:  # noqa: BLE001
        return ""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "replace")
    return str(raw).casefold()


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
    payload = json.dumps({
        "model": model,
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 1,
    }).encode("utf-8")
    headers = _api_headers(api_key)
    headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        _api_url(base, "/chat/completions"), data=payload, method="POST", headers=headers)
    started = time.monotonic()
    with urllib.request.urlopen(request, timeout=API_PROBE_TIMEOUT) as response:
        response.read(256)
    return time.monotonic() - started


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
    if code in (401, 403):
        return "鉴权失败（API Key 无效或未授权 · HTTP %d）" % code
    if code in (400, 404, 422) and ("model" in body or "模型" in body):
        return "模型名不存在（HTTP %d）" % code
    if code == 404:
        return "接口地址错误（HTTP 404）"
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
            if key in ("debug_mode", "screenshot", "answer_api_enabled"):
                continue
            if key in data:
                data[key] = str(data[key]).strip()
        missing = [label for key, label in (("username", "账号"), ("password", "密码")) if not data.get(key)]
        if missing:
            self.saved.emit("请填写必填项：" + "、".join(missing), False)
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
              "leaves", "leafSummary")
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
                     selectable=not (state["excludeUngraded"] and t["scored"] is False))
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
        selectable = [t for t in visible if not (state["excludeUngraded"] and t["scored"] is False)]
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


class NativeModernGUI(WorkbenchController):
    def mainloop(self, *, screenshot=None, close_after=None):
        QQuickStyle.setStyle("Basic")
        app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        app.setApplicationName("UnipusAI-Helper")
        app.setOrganizationName("UnipusAI-Helper")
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
        engine.rootContext().setContextProperty("configEditor", config_editor)
        engine.rootContext().setContextProperty("workbench", bridge)
        engine.rootContext().setContextProperty("taskModel", bridge.task_model)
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
                    if not window.grabWindow().save(str(destination)):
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
            delete_qt_object(engine)
            delete_qt_object(bridge)
            qInstallMessageHandler(previous_handler)
            qt_logger.removeHandler(log_file)
            log_file.close()
        return result

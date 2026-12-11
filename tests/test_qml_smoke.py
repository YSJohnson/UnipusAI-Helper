"""项目 Python 语法编译与 QML 组件加载的离线冒烟测试。"""

from __future__ import annotations

import os
import py_compile
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtCore import QMetaObject, QObject, Qt, QUrl
from PySide6.QtGui import QGuiApplication
from PySide6.QtQml import QQmlApplicationEngine, QQmlComponent, QQmlEngine
from PySide6.QtQuickControls2 import QQuickStyle

from unipus_helper import native_ui as ui
from unipus_helper.paths import PROJECT_ROOT, QML_DIR


class SyntaxAndQmlSmokeTests(unittest.TestCase):
    def test_all_python_sources_compile_cleanly(self):
        root = Path(PROJECT_ROOT)
        targets = [root / "UnipusAI_Helper.py"]
        targets.extend(sorted((root / "unipus_helper").glob("*.py")))
        targets.extend(sorted((root / "tests").glob("*.py")))
        targets.extend(sorted(root.glob("test_*.py")))

        self.assertGreater(len(targets), 1)
        for path in targets:
            with self.subTest(file=path.relative_to(root).as_posix()):
                py_compile.compile(str(path), doraise=True)

    def test_all_qml_files_compile_without_errors(self):
        QQuickStyle.setStyle("Basic")
        _app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        engine = QQmlEngine()
        engine.addImportPath(str(QML_DIR))

        qml_files = sorted(Path(QML_DIR).glob("*.qml"))
        self.assertGreater(len(qml_files), 0)
        for qml_file in qml_files:
            with self.subTest(qml=qml_file.name):
                component = QQmlComponent(engine, QUrl.fromLocalFile(str(qml_file)))
                errors = [err.toString() for err in component.errors()]
                self.assertEqual(errors, [], f"{qml_file.name} 编译报错: {errors}")
                self.assertEqual(component.status(), QQmlComponent.Status.Ready)

    def test_ui_reloader_blocks_reload_while_config_open_or_task_running(self):
        QQuickStyle.setStyle("Basic")
        _app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        bridge = SimpleNamespace(state={"busy": False})
        reloader = ui.UiReloader(None, bridge, None, Path("Main.qml"), watch=False)
        self.addCleanup(reloader.shutdown)

        reloader.setConfigOpen(True)
        self.assertFalse(reloader._reload("界面已重载"))
        self.assertIn("配置窗口", reloader.status)

        reloader.setConfigOpen(False)
        bridge.state["busy"] = True
        self.assertFalse(reloader._reload("界面已重载"))
        self.assertIn("任务运行中", reloader.status)


class UploadSummaryAndUpdateBannerTests(unittest.TestCase):
    """待上传摘要折叠与任务列表滚动。"""

    @staticmethod
    def _click(obj):
        QMetaObject.invokeMethod(obj, "click", Qt.DirectConnection)

    @staticmethod
    def _upload_tasks(count):
        return [{"id": "task-%d" % i, "l1_title": "任务 %d 一个比较长的标题用于验证省略" % i,
                 "unit_label": "Unit 1", "unit_name": "单元名称", "section": "Section %d" % i,
                 "is_compulsory": True, "is_scored": True, "score": 10,
                 "status": "needs_upload", "upload_notes": ["其他未完成 A"],
                 "upload_cached": True, "upload_first_seen_text": "2026-12-01 10:00",
                 "upload_last_seen_text": "2026-12-08 09:00"} for i in range(count)]

    def _load_main(self, upload_count, update=True):
        QQuickStyle.setStyle("Basic")
        app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        tmp = Path(tempfile.mkdtemp())
        controller = ui.WorkbenchController(bot=SimpleNamespace(config=SimpleNamespace(
            username="", model="", base_url="", api_key="", update_check=True)))
        controller._tasks = self._upload_tasks(upload_count)
        if update:
            controller._set_update_result({"version": "9.9.9", "url": "https://example.com/releases"})
        engine = QQmlApplicationEngine()
        bridge = ui.NativeBridge(controller)
        editor = ui.ConfigEditor(tmp / "config.json")
        for name, value in (("configEditor", editor), ("workbench", bridge),
                            ("taskModel", bridge.task_model)):
            engine.rootContext().setContextProperty(name, value)
        engine.load(QUrl.fromLocalFile(str(Path(QML_DIR) / "Main.qml")))
        roots = engine.rootObjects()
        self.assertTrue(roots, "Main.qml 未能实例化")
        win = roots[0]
        win.setVisible(True)
        win.resize(1280, 840)
        for _ in range(10):
            app.processEvents()

        def cleanup():
            win.close()
            bridge.timer.stop()
            controller.close()
            engine.deleteLater()
            app.processEvents()

        self.addCleanup(cleanup)
        return win

    def test_upload_summary_collapses_and_task_list_still_scrolls(self):
        win = self._load_main(12)
        summary = win.findChild(QObject, "uploadSummary")
        detail = win.findChild(QObject, "uploadDetail")
        toggle = win.findChild(QObject, "toggleUploadSummary")
        clear = win.findChild(QObject, "clearPendingUploads")
        popup = win.findChild(QObject, "uploadPopup")
        popup_list = win.findChild(QObject, "uploadPopupList")
        task_list = win.findChild(QObject, "taskList")

        self.assertIsNotNone(summary)
        self.assertFalse(detail.property("visible"))
        self.assertLess(summary.property("height"), 80, "默认应只占一行摘要")
        self.assertTrue(toggle.property("visible"))
        self.assertTrue(clear.property("visible"), "收起时仍应能清除待上传标记")
        self.assertFalse(popup.property("opened"))

        self.assertEqual(task_list.property("count"), 12)
        self.assertGreater(task_list.property("height"), 0)
        self.assertGreater(task_list.property("contentHeight"), task_list.property("height"))

        before_height = task_list.property("height")
        before_summary = summary.property("height")
        self._click(toggle)
        for _ in range(10):
            QGuiApplication.instance().processEvents()
        self.assertTrue(popup.property("opened"))
        self.assertTrue(popup_list.property("visible"))
        self.assertEqual(popup_list.property("count"), 12)
        self.assertGreater(popup_list.property("contentHeight"), popup_list.property("height"))
        self.assertEqual(summary.property("height"), before_summary, "展开明细不应改变摘要行高度")
        self.assertEqual(task_list.property("height"), before_height, "展开明细不应挤压任务列表")

        self._click(win.findChild(QObject, "closeUploadPopup"))
        for _ in range(10):
            QGuiApplication.instance().processEvents()
        self.assertFalse(popup.property("opened"))

    def test_upload_summary_inline_detail_for_two_tasks(self):
        win = self._load_main(2)
        summary = win.findChild(QObject, "uploadSummary")
        detail = win.findChild(QObject, "uploadDetail")
        toggle = win.findChild(QObject, "toggleUploadSummary")
        task_list = win.findChild(QObject, "taskList")

        self.assertTrue(detail.property("visible"))
        self.assertGreater(detail.property("height"), 0)
        self.assertFalse(toggle.property("visible"), "1-2 条时直接展开，不需要再点一次")
        self.assertLess(summary.property("height"), 120)
        self.assertEqual(task_list.property("count"), 2)
        self.assertGreater(task_list.property("height"), 0)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()

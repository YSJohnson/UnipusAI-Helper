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


class RestartAppButtonTests(unittest.TestCase):
    """重启按钮与确认弹窗的 QML 接线。"""

    @staticmethod
    def _click(obj):
        QMetaObject.invokeMethod(obj, "click", Qt.DirectConnection)

    def _load_main(self):
        QQuickStyle.setStyle("Basic")
        app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        tmp = Path(tempfile.mkdtemp())
        controller = ui.WorkbenchController(bot=SimpleNamespace(config=SimpleNamespace(
            username="", model="", base_url="", api_key="", update_check=False)))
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

    def test_restart_button_opens_confirmation_dialog(self):
        win = self._load_main()
        app = QGuiApplication.instance()
        button = win.findChild(QObject, "restartAppButton")
        dialog = win.findChild(QObject, "restartAppDialog")
        confirm = win.findChild(QObject, "confirmRestart")
        cancel = win.findChild(QObject, "cancelRestart")

        self.assertIsNotNone(button)
        self.assertIsNotNone(dialog)
        self.assertIsNotNone(confirm)
        self.assertIsNotNone(cancel)
        self.assertTrue(button.property("visible"))
        self.assertTrue(button.property("enabled"))
        self.assertEqual(button.property("text"), "重启程序")
        self.assertFalse(dialog.property("opened"))

        self._click(button)
        for _ in range(10):
            app.processEvents()
        self.assertTrue(dialog.property("opened"))
        self.assertTrue(confirm.property("enabled"), "空闲时确认按钮应可用")

        self._click(cancel)
        for _ in range(10):
            app.processEvents()
        self.assertFalse(dialog.property("opened"))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()

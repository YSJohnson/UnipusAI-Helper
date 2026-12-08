"""项目 Python 语法编译与 QML 组件加载的离线冒烟测试。"""

from __future__ import annotations

import os
import py_compile
import shutil
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtCore import QMetaObject, QObject, Qt, QUrl
from PySide6.QtGui import QGuiApplication
from PySide6.QtQml import QQmlComponent, QQmlEngine
from PySide6.QtQuick import QQuickView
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

    def test_update_banner_renders_same_text_that_copy_uses(self):
        QQuickStyle.setStyle("Basic")
        app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        view = QQuickView()
        self.addCleanup(view.deleteLater)
        view.engine().addImportPath(str(QML_DIR))
        view.setResizeMode(QQuickView.SizeRootObjectToView)
        view.setSource(QUrl.fromLocalFile(str(Path(QML_DIR) / "UpdateBanner.qml")))
        self.assertEqual([err.toString() for err in view.errors()], [])
        view.resize(720, 260)
        view.show()
        app.processEvents()
        banner = view.rootObject()
        commands = 'cd "F:\\U校园helper"\ngit pull\n.venv\\Scripts\\python.exe -m pip install -r requirements.txt'
        banner.setProperty("latestVersion", "3.9.22")
        banner.setProperty("currentVersion", "3.9.21")
        banner.setProperty("projectDir", "F:\\U校园helper")
        banner.setProperty("commandText", commands)
        app.processEvents()
        edit = banner.findChild(QObject, "updateCommandText")
        self.assertIsNotNone(edit)
        self.assertEqual(edit.property("text"), commands)
        self.assertTrue(edit.property("readOnly"))
        self.assertTrue(bool(edit.property("selectByMouse")))
        self.assertGreater(banner.property("implicitHeight"), 100)
        view.close()

    def test_update_command_copy_matches_snapshot_text(self):
        QQuickStyle.setStyle("Basic")
        _app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        if not (Path(PROJECT_ROOT) / ".git").exists() or shutil.which("git") is None:
            self.skipTest("当前环境不是 git 仓库或未安装 git")
        bot = SimpleNamespace(config=SimpleNamespace(username="", model="", update_check=True))
        controller = ui.WorkbenchController(bot=bot)
        self.addCleanup(controller.close)
        controller._set_update_result({"version": "3.9.22",
                                       "url": "https://github.com/YSJohnson/UnipusAI-Helper"})
        bridge = ui.NativeBridge(controller)
        self.addCleanup(bridge.deleteLater)
        self.addCleanup(bridge.timer.stop)

        state = controller.snapshot()
        self.assertFalse(state["updateManual"])
        self.assertIn(state["updateDir"], state["updateCommandText"])
        self.assertTrue(bridge.copyUpdateCommand())
        self.assertEqual(QGuiApplication.clipboard().text(), state["updateCommandText"])
        self.assertEqual(controller.update_command_text(), state["updateCommandText"])

    def test_update_banner_command_toggle_and_empty_fallback(self):
        QQuickStyle.setStyle("Basic")
        app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])
        view = QQuickView()
        view.engine().addImportPath(str(QML_DIR))
        view.setResizeMode(QQuickView.SizeRootObjectToView)
        view.setSource(QUrl.fromLocalFile(str(Path(QML_DIR) / "UpdateBanner.qml")))
        self.assertEqual([err.toString() for err in view.errors()], [])
        view.resize(720, 260)
        view.show()
        app.processEvents()
        banner = view.rootObject()
        self.addCleanup(view.deleteLater)
        banner.setProperty("latestVersion", "9.9.22")
        banner.setProperty("currentVersion", "9.9.21")
        banner.setProperty("projectDir", r"F:\U校园helper")
        banner.setProperty("commandText", 'cd "F:\\U校园helper"\ngit pull')
        app.processEvents()

        edit = banner.findChild(QObject, "updateCommandText")
        toggle = banner.findChild(QObject, "toggleUpdateCommand")
        self.assertTrue(edit.property("visible"))
        self.assertGreater(edit.property("height"), 0)
        QMetaObject.invokeMethod(toggle, "click", Qt.DirectConnection)
        app.processEvents()
        self.assertFalse(banner.property("expanded"))
        self.assertFalse(edit.property("visible"))
        QMetaObject.invokeMethod(toggle, "click", Qt.DirectConnection)
        app.processEvents()
        self.assertTrue(banner.property("expanded"))
        self.assertTrue(edit.property("visible"))

        banner.setProperty("commandText", "")
        app.processEvents()
        fallback = banner.findChild(QObject, "updateCommandFallback")
        self.assertTrue(fallback.property("visible"))
        self.assertFalse(edit.property("visible"), "没有命令时不应留下空白命令块")
        view.close()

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


if __name__ == "__main__":  # pragma: no cover
    unittest.main()

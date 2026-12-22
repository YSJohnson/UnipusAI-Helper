"""项目 Python 语法编译与 QML 组件加载的离线冒烟测试。"""

from __future__ import annotations

import os
import py_compile
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtCore import QUrl
from PySide6.QtGui import QGuiApplication
from PySide6.QtQml import QQmlComponent, QQmlEngine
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

    def test_voice_reference_fields_open_file_dialogs(self):
        content = (Path(QML_DIR) / "ConfigEditor.qml").read_text(encoding="utf-8")
        self.assertEqual(content.count("readOnly: true"), 2)
        self.assertIn("TapHandler { onTapped: wavDialog.open() }", content)
        self.assertIn("TapHandler { onTapped: txtDialog.open() }", content)
        self.assertIn('nameFilters: ["WAV 音频 (*.wav)"]', content)
        self.assertIn('nameFilters: ["文本文件 (*.txt)"]', content)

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

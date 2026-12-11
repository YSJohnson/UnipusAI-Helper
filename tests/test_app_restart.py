"""重启程序的命令拼装、单实例标记与界面槽位降级测试。"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtGui import QGuiApplication

from unipus_helper import app_restart, native_ui as ui
from unipus_helper.paths import PROJECT_ROOT
from unipus_helper.workbench_controller import WorkbenchController


class RestartCommandTests(unittest.TestCase):
    def test_build_restart_command_uses_current_interpreter_and_argv(self):
        executable = r"C:\Program Files\Python 3.12\pythonw.exe"
        script = r"F:\U校园 helper\UnipusAI_Helper.py"
        with patch.object(app_restart.sys, "executable", executable), \
                patch.object(app_restart.sys, "argv", [script, "--skip-check"]):
            command = app_restart.build_restart_command()

        self.assertEqual(command[0], executable)
        self.assertEqual(command[1], script)
        self.assertIn("--skip-check", command)
        self.assertEqual(command.count(app_restart.RESTART_FLAG), 1)

    def test_paths_with_spaces_stay_single_arguments(self):
        executable = r"C:\Program Files\Unipus Helper\pythonw.exe"
        script = r"F:\U校园 helper\UnipusAI_Helper.py"
        command = app_restart.build_restart_command(
            executable=executable, argv=[script, "--skip-check"])

        self.assertEqual(command[:3], [executable, script, "--skip-check"])
        self.assertEqual(command[-1], app_restart.RESTART_FLAG)

    def test_restart_marker_is_not_duplicated(self):
        script = r"F:\U校园helper\UnipusAI_Helper.py"
        command = app_restart.build_restart_command(
            executable="pythonw.exe",
            argv=[script, app_restart.RESTART_FLAG])

        self.assertEqual(command.count(app_restart.RESTART_FLAG), 1)
        self.assertTrue(app_restart.is_restart_invocation(command))

    def test_empty_argv_falls_back_to_entry_script(self):
        command = app_restart.build_restart_command(executable="pythonw.exe", argv=[])

        self.assertEqual(Path(command[1]).name, "UnipusAI_Helper.py")
        self.assertEqual(command[-1], app_restart.RESTART_FLAG)

    def test_single_instance_marker_bypasses_vbs_launcher(self):
        executable = r"C:\Program Files\Unipus Helper\pythonw.exe"
        script = r"F:\U校园 helper\UnipusAI_Helper.py"
        command = app_restart.build_restart_command(executable=executable, argv=[script])

        # 重启直接拉起解释器，不经过 VBS 的单实例检测；同时携带独立标记。
        self.assertNotIn("wscript", Path(command[0]).name.casefold())
        self.assertTrue(app_restart.is_restart_invocation(command))

    def test_relaunch_spawns_direct_interpreter_with_marker(self):
        executable = r"C:\Program Files\Unipus Helper\pythonw.exe"
        script = r"F:\U校园 helper\UnipusAI_Helper.py"
        captured = {}

        def fake_popen(command, **kwargs):
            captured["command"] = command
            captured["kwargs"] = kwargs
            return SimpleNamespace(pid=4321)

        process = app_restart.relaunch(
            executable=executable, argv=[script, "--skip-check"], popen=fake_popen)

        self.assertEqual(process.pid, 4321)
        command = captured["command"]
        self.assertEqual(command[0], executable)
        self.assertEqual(command[1], script)
        self.assertTrue(app_restart.is_restart_invocation(command))
        self.assertEqual(captured["kwargs"]["cwd"], str(PROJECT_ROOT))
        self.assertEqual(captured["kwargs"]["env"][app_restart.RESTART_ENV], "1")


class RestartAppSlotTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._app = QGuiApplication.instance() or QGuiApplication(sys.argv[:1])

    def _bridge(self):
        bot = SimpleNamespace(config=SimpleNamespace(
            username="", model="", base_url="", api_key="", update_check=False))
        controller = WorkbenchController(bot=bot)
        self.addCleanup(controller.close)
        bridge = ui.NativeBridge(controller)
        self.addCleanup(bridge.deleteLater)
        self.addCleanup(bridge.timer.stop)
        return controller, bridge

    def test_restart_refused_while_task_running(self):
        controller, bridge = self._bridge()
        controller._operation = "run"

        with patch("unipus_helper.native_ui.relaunch") as relaunch:
            self.assertFalse(bridge.restartApp())
            relaunch.assert_not_called()

        self.assertIn("任务正在运行", bridge.notice)
        self.assertIn("请等待结束或先停止", bridge.notice)
        controller._operation = None

    def test_launch_failure_keeps_current_window_and_shows_notice(self):
        _controller, bridge = self._bridge()

        with patch("unipus_helper.native_ui.relaunch", side_effect=OSError("找不到解释器")):
            self.assertFalse(bridge.restartApp())

        self.assertIn("重启失败", bridge.notice)
        self.assertIn("找不到解释器", bridge.notice)
        self.assertIn("手动关闭程序", bridge.notice)

    def test_spawn_happens_before_scheduled_quit(self):
        _controller, bridge = self._bridge()
        calls = []

        def fake_relaunch():
            calls.append("spawn")
            return SimpleNamespace(pid=1)

        def fake_single_shot(_milliseconds, callback):
            calls.append("quit")

        with patch("unipus_helper.native_ui.relaunch", side_effect=fake_relaunch), \
                patch("unipus_helper.native_ui.QTimer.singleShot", side_effect=fake_single_shot):
            self.assertTrue(bridge.restartApp())

        self.assertEqual(calls, ["spawn", "quit"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()

"""核心业务模块（task_grading / course_catalog / browser / workbench_controller / native_ui）离线单元测试。"""

from __future__ import annotations

import contextlib
import io
import json
import queue
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from unipus_helper import browser as b
from unipus_helper import native_ui as ui
from unipus_helper import task_grading as tg
from unipus_helper.course_catalog import CourseCatalogMixin, describe_directory_page_state
from unipus_helper.workbench_controller import WorkbenchController, log_level


class TaskGradingTests(unittest.TestCase):
    def test_build_record_index_leaf_and_container_aggregation(self):
        units = [
            {
                "unit_id": "u1",
                "tree": [
                    {
                        "nodeId": "u1",
                        "role": "unit",
                        "name": "Unit 1",
                        "children": [
                            {
                                "role": "section",
                                "name": "Reading",
                                "children": [
                                    {
                                        "role": "task",
                                        "name": "Pre-reading",
                                        "scoreTaskFlag": True,
                                        "score": 85.46,
                                        "finishProgress": 100,
                                    },
                                    {
                                        "role": "node",
                                        "caption": "Quiz Group",
                                        "children": [
                                            {
                                                "role": "task",
                                                "name": "Part 1",
                                                "scoreTaskFlag": True,
                                                "score": 100,
                                                "taskQuesTotalScore": 3,
                                                "finishProgress": 100,
                                            },
                                            {
                                                "role": "task",
                                                "name": "Part 2",
                                                "scoreTaskFlag": True,
                                                "score": 60,
                                                "taskQuesTotalScore": 1,
                                                "finishProgress": 50,
                                            },
                                        ],
                                    },
                                    {
                                        "role": "node",
                                        "name": "Unweighted",
                                        "children": [
                                            {
                                                "role": "task",
                                                "name": "Q1",
                                                "scoreTaskFlag": False,
                                                "score": 80,
                                                "finishProgress": 0,
                                            },
                                            {
                                                "role": "task",
                                                "name": "Q2",
                                                "scoreTaskFlag": False,
                                                "finishProgress": 0,
                                            },
                                        ],
                                    },
                                ],
                            },
                            {
                                "role": "task",
                                "name": "Dup",
                                "scoreTaskFlag": True,
                                "score": 90,
                                "finishProgress": 100,
                            },
                            {
                                "role": "task",
                                "name": "Dup",
                                "scoreTaskFlag": False,
                                "score": 70,
                                "finishProgress": 0,
                            },
                        ],
                    }
                ],
            }
        ]
        index = tg.build_record_index(units)
        self.assertEqual(
            index[("u1", ("reading",), "pre-reading")],
            {"scored": True, "score": 85.5, "progress": 100},
        )
        # 加权分：(100*3 + 60*1) / 4 = 90.0；进度：(100 + 50) / 2 = 75
        self.assertEqual(
            index[("u1", ("reading",), "quiz group")],
            {"scored": True, "score": 90.0, "progress": 75},
        )
        self.assertEqual(
            index[("u1", ("reading",), "unweighted")],
            {"scored": False, "score": 80.0, "progress": 0},
        )
        # 同路径同名歧义节点置为 None
        self.assertIsNone(index[("u1", (), "dup")])

    def test_build_unit_names_normalizes_whitespace(self):
        units = [
            {
                "unit_id": "u2",
                "tree": [
                    {"nodeId": "u2", "role": "unit", "name": "  Unit   2  \n  Culture  "}
                ],
            }
        ]
        self.assertEqual(tg.build_unit_names(units), {"u2": "Unit 2 Culture"})

    def test_assign_task_records_upgrades_placeholder_status_and_handles_duplicates(self):
        index = {
            ("u1", ("sec",), "task a"): {"scored": True, "score": 92.0, "progress": 100},
            ("u1", ("sec",), "task b"): {"scored": False, "score": None, "progress": 40},
            ("u1", ("sec",), "task c"): {"scored": True, "score": 80.0, "progress": 100},
            ("u1", ("sec",), "dup"): {"scored": True, "score": 100.0, "progress": 100},
        }
        tasks = [
            {"_unit_id": "u1", "section": "Sec", "l1_title": "Task A", "status": "unknown", "status_text": "已锁定"},
            {"_unit_id": "u1", "section": "Sec", "l1_title": "Task B", "status": "unknown", "status_text": "加载中..."},
            {"_unit_id": "u1", "section": "Sec", "l1_title": "Task C", "status": "unknown", "status_text": "非占位"},
            {"_unit_id": "u1", "section": "Sec", "l1_title": "Dup", "status": "unknown", "status_text": ""},
            {"_unit_id": "u1", "section": "Sec", "l1_title": "Dup", "status": "unknown", "status_text": ""},
        ]
        tg.assign_task_records(tasks, index)

        self.assertEqual((tasks[0]["status"], tasks[0]["status_text"]), ("done", "已完成"))
        self.assertTrue(tasks[0]["is_scored"])
        self.assertEqual(tasks[0]["score"], 92.0)

        self.assertEqual((tasks[1]["status"], tasks[1]["status_text"]), ("doing", "进行中"))
        self.assertFalse(tasks[1]["is_scored"])

        self.assertEqual((tasks[2]["status"], tasks[2]["status_text"]), ("done", "非占位"))

        # 重复键不匹配任何记录
        self.assertIsNone(tasks[3]["is_scored"])
        self.assertIsNone(tasks[4]["score"])

    def test_formatting_and_selectable_helpers(self):
        self.assertEqual(tg.grading_text(True), "计分")
        self.assertEqual(tg.grading_text(False), "不计分")
        self.assertEqual(tg.grading_text(None), "计分未知")
        self.assertEqual(tg.score_text(80.0), "80")
        self.assertEqual(tg.score_text(85.5), "85.5")
        self.assertEqual(tg.score_text(None), "")
        self.assertTrue(tg.selectable_task({"is_scored": False}, exclude_ungraded=False))
        self.assertFalse(tg.selectable_task({"is_scored": False}, exclude_ungraded=True))
        self.assertTrue(tg.selectable_task({"is_scored": None}, exclude_ungraded=True))


class CourseCatalogTests(unittest.TestCase):
    def test_status_key_handles_negations_and_chinese_english(self):
        cases = [
            ("进行中", "doing"),
            ("未达标", "doing"),
            ("In Progress", "doing"),
            ("Not Completed", "doing"),
            ("not yet finished", "doing"),
            ("not passed", "doing"),
            ("未开始", "todo"),
            ("Not Started", "todo"),
            ("not yet done", "todo"),
            ("已完成", "done"),
            ("已通过", "done"),
            ("Completed", "done"),
            ("Done", "done"),
            ("已锁定", "unknown"),
            ("", "unknown"),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(CourseCatalogMixin._status_key(text), expected)

    def test_parse_unit_label(self):
        self.assertEqual(CourseCatalogMixin._parse_unit_label("Unit 3 Food"), ("Unit 3", False))
        self.assertEqual(CourseCatalogMixin._parse_unit_label("unit12"), ("Unit 12", False))
        self.assertEqual(CourseCatalogMixin._parse_unit_label("Preview"), ("预备单元 · Preview", True))
        self.assertEqual(CourseCatalogMixin._parse_unit_label("导学"), ("预备单元 · 导学", True))

    def test_player_directory_target(self):
        url = (
            "https://ucontent.unipus.cn/_explorationpc_default/pc.html"
            "?courseResourceId=20000980824#/course-v2:abc/courseware/unit1/task9"
        )
        self.assertEqual(CourseCatalogMixin._player_directory_target(url), ("20000980824", "unit1"))

        callback_url = (
            "https://ucontent.unipus.cn/pc.html"
            "?sourceCallBackUrl=https%3A%2F%2Fucloud.unipus.cn%2Fx%3FcourseResourceId%3D12345"
            "#/course-v3:x/courseware/u5"
        )
        self.assertEqual(CourseCatalogMixin._player_directory_target(callback_url), ("12345", "u5"))

        # 非 ucontent 主机或非数字 resourceId 均拒绝
        self.assertEqual(
            CourseCatalogMixin._player_directory_target("https://evil.example/?courseResourceId=123"),
            ("", ""),
        )
        self.assertEqual(
            CourseCatalogMixin._player_directory_target("https://ucontent.unipus.cn/pc.html?courseResourceId=abc"),
            ("", ""),
        )

    def test_format_task_display_deduplicates_sections(self):
        self.assertEqual(
            CourseCatalogMixin._format_task_display(True, "Unit 1", "Reading / Reading", "Task A", "已完成"),
            "[必修] · Unit 1 · Reading · Task A · 已完成",
        )
        self.assertEqual(
            CourseCatalogMixin._format_task_display(False, "Unit 1", "Task A", "Task A", ""),
            "[选修] · Unit 1 · Task A",
        )

    def test_describe_directory_page_state_falls_back_when_script_fails(self):
        driver = MagicMock()
        driver.current_url = "https://ucloud.unipus.cn/app/cmgt/resource-detail/1"
        driver.title = "课程目录"
        driver.execute_script.side_effect = RuntimeError("stale")
        state = describe_directory_page_state(driver)
        self.assertEqual(state["url"], "https://ucloud.unipus.cn/app/cmgt/resource-detail/1")
        self.assertEqual(state["title"], "课程目录")
        self.assertEqual(state["task_count"], 0)
        self.assertFalse(state["spinning"])


class BrowserAndControllerTests(unittest.TestCase):
    def test_normalize_browser_and_get_spec(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(b.normalize_browser("msedge"), "edge")
            self.assertEqual(b.normalize_browser("Google Chrome"), "chrome")
            self.assertEqual(b.normalize_browser("firefox"), b.DEFAULT_BROWSER)
            self.assertEqual(b.normalize_browser(None), b.DEFAULT_BROWSER)
        self.assertEqual(b.get_spec("chrome").key, "chrome")
        self.assertEqual(b.get_spec("edge").key, "edge")

    def test_quit_driver_removes_profile_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = Path(tmp) / "profile"
            profile.mkdir()
            (profile / "marker.txt").write_text("ok", encoding="utf-8")
            driver = MagicMock()
            driver._unipus_profile_dir = str(profile)
            b.quit_driver(driver)
            driver.quit.assert_called_once()
            self.assertFalse(profile.exists())

    def test_log_level_classification(self):
        self.assertEqual(log_level("任务执行失败：超时"), "error")
        self.assertEqual(log_level("Unhandled Exception occurred"), "error")
        self.assertEqual(log_level("请求超时，正在重试"), "warning")
        self.assertEqual(log_level("未检测到提交按钮"), "warning")
        self.assertEqual(log_level("任务已完成"), "success")
        self.assertEqual(log_level("正在读取页面内容"), "info")

    def test_workbench_controller_redact_and_unconfigured_api_probe(self):
        bot = SimpleNamespace(
            config=SimpleNamespace(
                username="13800138000",
                password="my-secret-password",
                api_key="sk-secret-key",
                token_full="jwt-secret-token",
                base_url="",
                model="",
            )
        )
        ctrl = WorkbenchController(bot=bot)
        self.addCleanup(ctrl.close)

        redacted = ctrl._redact("user=13800138000 pwd=my-secret-password key=sk-secret-key tok=jwt-secret-token")
        self.assertNotIn("my-secret-password", redacted)
        self.assertNotIn("sk-secret-key", redacted)
        self.assertNotIn("jwt-secret-token", redacted)
        self.assertNotIn("13800138000", redacted)

        res = ctrl.test_api()
        self.assertEqual(res, {"ok": True})
        self.assertEqual(ctrl.snapshot()["apiStatus"], "未配置 API")


class NativeConfigHelpersTests(unittest.TestCase):
    def test_config_bool_variants(self):
        self.assertTrue(ui.config_bool(True))
        self.assertTrue(ui.config_bool("yes"))
        self.assertTrue(ui.config_bool(1))
        self.assertFalse(ui.config_bool("false"))
        self.assertFalse(ui.config_bool("off"))
        self.assertFalse(ui.config_bool("0"))
        self.assertTrue(ui.config_bool(None, default=True))
        self.assertFalse(ui.config_bool("", default=False))

    def test_load_and_save_config_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            defaults = ui.load_config(str(cfg_path))
            self.assertEqual(defaults["browser"], "edge")

            ui.save_config(str(cfg_path), {"username": "alice", "token_full": " 'tok123' "})
            saved = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["token_full"], "tok123")

            loaded = ui.load_config(str(cfg_path))
            self.assertEqual(loaded["username"], "alice")
            self.assertEqual(loaded["score_threshold"], 80)

    def test_invalid_api_probe_reports_failure_and_retry_succeeds(self):
        results = queue.Queue()
        ui._probe_api_worker("example.invalid/v1", "", "gpt-test", results)
        failed = results.get_nowait()
        self.assertEqual(failed["kind"], "probe")
        self.assertFalse(failed["ok"])
        self.assertIn("地址无效", failed["status"])

        with patch.object(ui, "_get_models", return_value={"data": [{"id": "gpt-test"}]}):
            ui._probe_api_worker("https://api.example.com/v1", "", "gpt-test", results)
        ok = results.get_nowait()
        self.assertEqual(ok["kind"], "probe")
        self.assertTrue(ok["ok"])
        self.assertIn("连接正常", ok["status"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()

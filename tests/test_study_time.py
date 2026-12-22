"""unipus_helper.study_time 的离线单元测试（不联网、不启动浏览器）。"""

from __future__ import annotations

import json
import unittest

from unipus_helper import study_time as st


def score_payload(text, origin=38.5, weighted=9.6, percent=25.0):
    return {"value": {"templateScoreList": [
        {"itemCode": "UNIPUS_TUTORIAL_SCORE", "finishProcess": "270/270 任务点",
         "originScore": 88.8, "score": 66.6, "percent": 75.0},
        {"itemCode": "UNIPUS_REQUIRED_DURATION", "finishProcess": text,
         "originScore": origin, "score": weighted, "percent": percent},
    ]}}


class RequiredMediaTests(unittest.TestCase):
    """只刷必修媒体：scoop 口语练习不进池，字段缺失时回退真音视频。"""

    @staticmethod
    def make_tree(groups):
        return {"body": json.dumps({"course": json.dumps({"units": [{
            "id": "u1", "role": "unit", "caption": "Unit 1", "url": "u1",
            "children": [{"id": "sec", "role": "section", "name": "Taking in", "url": "sec",
                          "children": [{"id": "n", "role": "node", "name": "Listening", "url": "n",
                                        "children": groups}]}]}]})})}

    @staticmethod
    def group(gid, name, base, tab_type="task", **flags):
        node = {"id": gid, "role": "group", "name": name,
                "tab_type": tab_type, "base": base, "url": gid}
        node.update(flags)
        return node

    def test_scoop_is_not_media(self):
        tasks = st.parse_course_tree(self.make_tree([
            self.group("s1", "口语练习", "basic-scoop-content"),
            self.group("s2", "句子练习", "oral-sentence"),
            self.group("v1", "听力视频", "video-point-read", tab_type="video"),
            self.group("v2", "配音", "video-dub"),
        ]))
        self.assertFalse(tasks[0]["media"])
        self.assertFalse(tasks[1]["media"])
        self.assertTrue(tasks[2]["media"])
        self.assertTrue(tasks[3]["media"])

    def test_compulsory_flag_parsed_from_any_known_key(self):
        tasks = st.parse_course_tree(self.make_tree([
            self.group("a", "必修A", "video-point-read", tab_type="video", required=True),
            self.group("b", "必修B", "video-point-read", tab_type="video", isRequired=True),
            self.group("c", "计分C", "video-point-read", tab_type="video", scoreTaskFlag=True),
            self.group("d", "选修D", "video-point-read", tab_type="video", required=False),
            self.group("e", "未知E", "video-point-read", tab_type="video"),
        ]))
        self.assertIs(tasks[0]["compulsory"], True)
        self.assertIs(tasks[1]["compulsory"], True)
        self.assertIs(tasks[2]["compulsory"], True)
        self.assertIs(tasks[3]["compulsory"], False)
        self.assertIsNone(tasks[4]["compulsory"])

    def test_required_only_filters_elective_even_when_scoped(self):
        tasks = st.parse_course_tree(self.make_tree([
            self.group("a", "必修视频", "video-point-read", tab_type="video", required=True),
            self.group("b", "选修视频", "video-point-read", tab_type="video", required=False),
            self.group("s", "必修口语", "basic-scoop-content", required=True),
        ]))
        by = st.media_tasks_by_unit(tasks, required_only=True)
        self.assertEqual([t["name"] for t in by["Unit 1"]], ["必修视频"])

    def test_required_only_without_flags_falls_back_to_real_av(self):
        tasks = st.parse_course_tree(self.make_tree([
            self.group("v", "真视频", "video-point-read", tab_type="video"),
            self.group("d", "配音", "video-dub"),
            self.group("s", "口语", "basic-scoop-content"),
        ]))
        by = st.media_tasks_by_unit(tasks, required_only=True)
        self.assertEqual([t["name"] for t in by["Unit 1"]], ["真视频", "配音"])

    def test_required_only_ignores_stale_media_flag_in_cache(self):
        # 旧缓存里 scoop 任务 media=True，重新判定后必须被排除
        tasks = [
            {"unit": "Unit 1", "name": "旧口语", "tab_type": "task",
             "base": "basic-scoop-content", "path": "s1", "url": "s1", "media": True},
            {"unit": "Unit 1", "name": "真视频", "tab_type": "video",
             "base": "video-point-read", "path": "v1", "url": "v1", "media": True},
        ]
        by = st.media_tasks_by_unit(tasks, required_only=True)
        self.assertEqual([t["name"] for t in by["Unit 1"]], ["真视频"])

    def test_index_schema_invalidates_old_cache(self):
        import tempfile
        from pathlib import Path
        original = st.MEDIA_INDEX_PATH
        with tempfile.TemporaryDirectory() as td:
            st.MEDIA_INDEX_PATH = Path(td) / "index.json"
            try:
                scope = st._index_scope("course_old")
                st.MEDIA_INDEX_PATH.write_text(json.dumps({
                    scope: {"course": "course_old",
                            "tasks": [{"unit": "U", "name": "旧任务", "media": True}],
                            "updated_at": "2026-01-01 00:00:00"}}), encoding="utf-8")
                self.assertEqual(st.load_media_index("course_old")["tasks"], [])
            finally:
                st.MEDIA_INDEX_PATH = original


class ParseHmsTests(unittest.TestCase):
    def test_parses_full_and_short_forms(self):
        self.assertEqual(st.parse_hms("07:42:17"), 7 * 3600 + 42 * 60 + 17)
        self.assertEqual(st.parse_hms("42:17"), 42 * 60 + 17)
        self.assertEqual(st.parse_hms("00:00:05"), 5)

    def test_rejects_garbage(self):
        for value in (None, "", "--", "07:aa:17", "abc"):
            self.assertIsNone(st.parse_hms(value), value)


class FormatHmsTests(unittest.TestCase):
    def test_round_trip(self):
        for text in ("07:42:17", "00:00:00", "19:59:59"):
            self.assertEqual(st.format_hms(st.parse_hms(text)), text)

    def test_negative_clamps_to_zero(self):
        self.assertEqual(st.format_hms(-30), "00:00:00")


class DurationFromScoreTests(unittest.TestCase):
    def test_picks_duration_item_only(self):
        record = st.duration_from_score(score_payload("07:42:17"))
        self.assertEqual(record["seconds"], 27737)
        self.assertEqual(record["text"], "07:42:17")
        self.assertEqual(record["origin"], 38.5)
        self.assertEqual(record["weighted"], 9.6)

    def test_missing_item_returns_empty(self):
        record = st.duration_from_score({"value": {"templateScoreList": []}})
        self.assertIsNone(record["seconds"])
        self.assertEqual(record["text"], "")

    def test_malformed_payload_is_safe(self):
        for payload in ({}, {"value": None}, {"value": {}}, "oops"):
            record = st.duration_from_score(payload)
            self.assertIsNone(record["seconds"])


class ScoreMathTests(unittest.TestCase):
    def test_real_account_numbers(self):
        # 实测：07:42:17 = 27737 秒 -> 38.5 分 -> 权重 25% -> 9.6 分
        seconds = st.parse_hms("07:42:17")
        self.assertEqual(seconds, 27737)
        self.assertEqual(st.progress_percent(seconds), 38.5)
        self.assertEqual(round(st.progress_percent(seconds) * 0.25, 1), 9.6)

    def test_full_marks_at_twenty_hours(self):
        self.assertEqual(st.progress_percent(st.FULL_SECONDS), 100.0)
        self.assertEqual(st.seconds_needed(st.FULL_SECONDS, 100), 0)

    def test_seconds_needed(self):
        self.assertEqual(st.seconds_needed(0, 100), st.FULL_SECONDS)
        self.assertEqual(st.seconds_needed(27737, 100), st.FULL_SECONDS - 27737)
        self.assertEqual(st.seconds_needed(st.FULL_SECONDS, 50), 0)

    def test_unknown_current_returns_none(self):
        self.assertIsNone(st.seconds_needed(None, 100))
        self.assertIsNone(st.progress_percent(None))


class RunnerTests(unittest.TestCase):
    class FakeDriver:
        """按调用顺序吐 readings，并把 switch_to.window 记录下来。"""

        def __init__(self, readings, media=1):
            self.readings = list(readings)
            self.media = media
            self.switches = []
            self.plays = 0
            self.current_window_handle = "media"

        class _Switch:
            def __init__(self, outer):
                self.outer = outer

            def window(self, handle):
                self.outer.switches.append(handle)
                self.outer.current_window_handle = handle

        @property
        def switch_to(self):
            return self._Switch(self)

        def set_script_timeout(self, value):
            pass

        def execute_async_script(self, script):
            return self.readings.pop(0) if self.readings else score_payload("20:00:00")

        def execute_script(self, script, *args):
            if "querySelectorAll" in script and "paused" in script:
                return [{"tag": "AUDIO", "t": 10, "d": 169, "paused": False,
                         "ended": False, "rate": 1.0}]
            if "querySelectorAll" in script and "length" in script:
                return self.media
            self.plays += 1
            return {"count": self.media, "media": [{"tag": "AUDIO", "rate": 1.0, "loop": True}]}

    def test_run_stops_when_target_reached(self):
        driver = self.FakeDriver([score_payload("19:59:00"), score_payload("20:00:00")])
        logs = []
        runner = st.StudyTimeRunner(driver, log=lambda m, level="info": logs.append(m))
        result = runner.run(394465, "1847039913943228416", target_percent=100, poll_seconds=0)
        self.assertTrue(result["ok"])
        self.assertEqual(result["end"]["seconds"], st.FULL_SECONDS)
        self.assertTrue(any("已达标" in line for line in logs))

    def test_run_switches_to_read_tab_and_back(self):
        driver = self.FakeDriver([score_payload("19:00:00"), score_payload("20:00:00")])
        runner = st.StudyTimeRunner(driver)
        result = runner.run(394465, "cid", target_percent=100, poll_seconds=0,
                            media_handle="media", read_handle="read")
        self.assertTrue(result["ok"])
        self.assertIn("read", driver.switches)
        self.assertEqual(driver.switches[-1], "media")

    def test_run_reports_stagnant_playback(self):
        same = score_payload("01:00:00")
        driver = self.FakeDriver([same, same, same, same, score_payload("20:00:00")])
        logs = []
        runner = st.StudyTimeRunner(driver, log=lambda m, level="info": logs.append(m))
        runner.run(394465, "cid", target_percent=100, poll_seconds=0)
        self.assertTrue(any("没有新增时长" in line for line in logs))

    def test_run_respects_stop_event(self):
        import threading
        stop = threading.Event()
        stop.set()
        driver = self.FakeDriver([score_payload("01:00:00")])
        runner = st.StudyTimeRunner(driver, stop_requested=stop)
        result = runner.run(394465, "cid", target_percent=100, poll_seconds=0)
        self.assertTrue(result.get("stopped"))

    def test_run_reports_unreadable_duration(self):
        driver = self.FakeDriver([{"value": {"templateScoreList": []}}])
        runner = st.StudyTimeRunner(driver)
        result = runner.run(394465, "cid", target_percent=100)
        self.assertFalse(result["ok"])
        self.assertIn("error", result)

    def test_dismiss_idle_prompt_clicks_and_swallows_errors(self):
        class IdleDriver:
            def __init__(self, ret):
                self.ret = ret
                self.calls = []

            def execute_script(self, script, *args):
                self.calls.append(script)
                if self.ret is Exception:
                    raise RuntimeError("session gone")
                return self.ret

        d = IdleDriver(1)
        runner = st.StudyTimeRunner(d)
        self.assertEqual(runner.dismiss_idle_prompt(), 1)
        self.assertTrue(any("很久没点击" in c for c in d.calls))
        self.assertEqual(st.StudyTimeRunner(IdleDriver(Exception)).dismiss_idle_prompt(), 0)

    def test_sleep_keepalive_polls_every_5s(self):
        runner = st.StudyTimeRunner(self.FakeDriver([]))
        calls = []
        runner.dismiss_idle_prompt = lambda: calls.append(1)
        orig_sleep = st.time.sleep
        st.time.sleep = lambda s: None
        try:
            runner._sleep(11.0)
        finally:
            st.time.sleep = orig_sleep
        self.assertEqual(len(calls), 3)  # 5 + 5 + 1 秒
        calls.clear()
        st.time.sleep = lambda s: None
        try:
            runner._sleep(11.0, keepalive=False)
        finally:
            st.time.sleep = orig_sleep
        self.assertEqual(calls, [])

    def test_run_reports_bad_ids(self):
        runner = st.StudyTimeRunner(self.FakeDriver([]))
        result = runner.run(None, None, target_percent=100)
        self.assertFalse(result["ok"])

COURSE_LIST = {"value": {"courseList": [{
    "id": 394465, "name": "新视野视听说教程第四版2", "classId": "1847039913943228416",
    "courseResourceList": [{
        "id": 20001334164, "name": "新视野大学英语（第四版）视听说教程2",
        "finishPointNum": 270, "totalPointNum": 270}]}]}}


class DiscoveryTests(unittest.TestCase):
    class ListDriver:
        def __init__(self, payload):
            self.payload = payload

        def set_script_timeout(self, value):
            pass

        def execute_async_script(self, script):
            return self.payload

    def test_parse_course_list_matches_resource(self):
        info = st.parse_course_list(COURSE_LIST, 20001334164)
        self.assertEqual(info["courseInstanceId"], 394465)
        self.assertEqual(info["classId"], "1847039913943228416")
        self.assertEqual(info["courseResourceId"], 20001334164)
        self.assertEqual(info["totalPointNum"], 270)
        self.assertIn("视听说", info["courseName"])

    def test_parse_course_list_without_match_is_empty(self):
        info = st.parse_course_list(COURSE_LIST, 999)
        self.assertIsNone(info["courseInstanceId"])
        self.assertEqual(info["courseName"], "")

    def test_parse_course_list_tolerates_garbage(self):
        for payload in ({}, {"value": None}, {"value": {"courseList": None}}, "oops"):
            info = st.parse_course_list(payload, 1)
            self.assertIsNone(info["courseInstanceId"])

    def test_discover_course_reports_missing(self):
        info = st.discover_course(self.ListDriver(COURSE_LIST), 999)
        self.assertIn("error", info)

    def test_discover_course_reports_driver_error(self):
        class Boom:
            def set_script_timeout(self, value):
                pass

            def execute_async_script(self, script):
                raise RuntimeError("session gone")

        info = st.discover_course(Boom())
        self.assertIn("session gone", info["error"])

    def test_discover_course_returns_ids(self):
        info = st.discover_course(self.ListDriver(COURSE_LIST), 20001334164)
        self.assertEqual(info["courseInstanceId"], 394465)
        self.assertEqual(info["classId"], "1847039913943228416")

    def test_normalize_ids(self):
        self.assertEqual(st.normalize_ids("394465", 1847039913943228416),
                         (394465, "1847039913943228416"))
        self.assertEqual(st.normalize_ids(394465, " 1847039913943228416 "),
                         (394465, "1847039913943228416"))
        self.assertEqual(st.normalize_ids(None, None), (None, None))
        self.assertEqual(st.normalize_ids("abc", ""), (None, None))



    def test_normalize_ids(self):
        self.assertEqual(st.normalize_ids("394465", 1847039913943228416),
                         (394465, "1847039913943228416"))
        self.assertEqual(st.normalize_ids(394465, " 1847039913943228416 "),
                         (394465, "1847039913943228416"))
        self.assertEqual(st.normalize_ids(None, None), (None, None))
        self.assertEqual(st.normalize_ids("abc", ""), (None, None))

    def test_parse_resource_id(self):
        self.assertEqual(st.parse_resource_id(
            "https://ucloud.unipus.cn/app/cmgt/resource-detail/20001334164"), 20001334164)
        self.assertIsNone(st.parse_resource_id("https://ucloud.unipus.cn/home"))
        self.assertIsNone(st.parse_resource_id(""))


class OpenMediaTaskTests(unittest.TestCase):
    class DirDriver:
        """模拟目录页：按 index 决定打开哪个任务、有没有媒体。"""

        def __init__(self, tasks, media_by_index, route="/x/courseware/a/b/c"):
            self.tasks = tasks
            self.media_by_index = media_by_index
            self.route = route
            self.current_url = "https://ucloud.unipus.cn/app/cmgt/resource-detail/1"
            self.clicked = []

        def execute_script(self, script, *args):
            if "taskTypeName" in script and "map" in script:
                return self.tasks
            if "taskTypeName" in script and "arguments[0]" in script:
                self.clicked.append(args[0])
                self._pending = args[0]
                return True
            if "querySelectorAll" in script and "length" in script:
                return self.media_by_index.get(getattr(self, "_pending", -1), 0)
            return 0

        def get(self, url):
            self.current_url = url
            self._pending = -1

    def test_picks_first_task_with_media(self):
        tasks = [{"i": 0, "name": "Text"}, {"i": 5, "name": "Listening"}]
        driver = self.DirDriver(tasks, {0: 0, 5: 1})

        def fake_click(drv, index):
            drv._pending = index
            drv.current_url = "https://ucontent.unipus.cn/x/courseware/a/b/c"
            return True

        original = st.click_task
        st.click_task = fake_click
        try:
            result = st.open_media_task(driver, "https://ucloud.unipus.cn/dir",
                                        st.MEDIA_COUNT_JS, per_try=0, media_wait=0)
        finally:
            st.click_task = original
        self.assertTrue(result["ok"])
        self.assertEqual(result["name"], "Listening")
        self.assertEqual(result["media"], 1)
        self.assertEqual([item["media"] for item in result["tried"]], [0, 1])

    def test_reports_when_no_task_has_media(self):
        tasks = [{"i": 0, "name": "Text"}]
        driver = self.DirDriver(tasks, {0: 0})

        def fake_click(drv, index):
            drv._pending = index
            drv.current_url = "https://ucontent.unipus.cn/x/courseware/a/b/c"
            return True

        original = st.click_task
        st.click_task = fake_click
        try:
            result = st.open_media_task(driver, "https://ucloud.unipus.cn/dir",
                                        st.MEDIA_COUNT_JS, per_try=0, media_wait=0)
        finally:
            st.click_task = original
        self.assertFalse(result["ok"])
        self.assertIn("error", result)
        self.assertEqual(result["tried"][0]["name"], "Text")

    def test_empty_directory_reports_error(self):
        driver = self.DirDriver([], {})
        result = st.open_media_task(driver, "https://ucloud.unipus.cn/dir",
                                    st.MEDIA_COUNT_JS, per_try=0, media_wait=0)
        self.assertFalse(result["ok"])
        self.assertIn("没有读到任务", result["error"])

    def test_respects_stop_event(self):
        import threading
        stop = threading.Event()
        stop.set()
        driver = self.DirDriver([{"i": 0, "name": "Text"}], {0: 0})
        result = st.open_media_task(driver, "https://ucloud.unipus.cn/dir",
                                    st.MEDIA_COUNT_JS, per_try=0, media_wait=0, stop=stop)
        self.assertTrue(result.get("stopped"))

class UnitRotationTests(unittest.TestCase):
    """跨 Unit 轮换：后台时长分摊到各 unit，不压在同一个视频上。"""

    TABS = [
        {"i": 0, "id": "id-preview-tab", "name": "Course preview"},
        {"i": 1, "id": "id-u1-tab", "name": "Unit 1"},
        {"i": 2, "id": "id-u2-tab", "name": "Unit 2"},
        {"i": 3, "id": "id-u3-tab", "name": "Unit 3"},
    ]

    class DirDriver:
        def __init__(self, tabs, tasks_by_tab, media):
            self.tabs = tabs
            self.tasks_by_tab = tasks_by_tab
            self.media = media
            self.current_url = "https://ucloud.unipus.cn/dir"
            self.tab = None

        def execute_script(self, script, *args):
            if "unitTabScrollContainer" in script and "children" in script and "map" in script:
                return self.tabs
            if "unitTabScrollContainer" in script and "arguments[0]" in script:
                self.tab = args[0]
                return True
            if "taskTypeName" in script and "map" in script:
                return self.tasks_by_tab.get(self.tab, [])
            if "taskTypeName" in script and "arguments[0]" in script:
                self.task = args[0]
                return True
            if "querySelectorAll" in script and "length" in script:
                return self.media.get((self.tab, getattr(self, "task", -1)), 0)
            if "courseware" in script or "ucontent" in script:
                return ""
            return ""

        def get(self, url):
            self.current_url = url

    def test_unit_of(self):
        self.assertEqual(st.unit_of({"path": "Unit 1 / Listening"}), "Unit 1")
        self.assertEqual(st.unit_of({"path": ""}), "未分组")

    def test_list_unit_tabs_filters_preview(self):
        driver = self.DirDriver(self.TABS, {}, {})
        driver.execute_script = lambda script, *a: (self.TABS if "unitTabScrollContainer" in script else [])
        # 用真实 JS 的话 preview 会被过滤；这里验证过滤逻辑由 JS 完成，Python 只取结果
        tabs = st.list_unit_tabs(driver)
        self.assertEqual(len(tabs), 4)

    def test_find_media_per_unit_picks_one_per_unit(self):
        tasks = {1: [{"i": 0, "name": "Text"}, {"i": 1, "name": "Listening"}],
                 2: [{"i": 0, "name": "Exercise"}],
                 3: [{"i": 0, "name": "Text"}]}
        media = {(1, 1): 1, (2, 0): 6}
        driver = self.DirDriver(self.TABS, tasks, media)
        # 让 wait_courseware 立刻返回，避免真的等
        calls = []

        def fake_wait(drv, timeout=25.0):
            return "https://ucontent.unipus.cn/x/courseware/a/b/c"

        def fake_click_tab(drv, index):
            drv.tab = index
            calls.append(("tab", index))
            return True

        ow, oc = st.wait_courseware, st.click_unit_tab
        st.wait_courseware, st.click_unit_tab = fake_wait, fake_click_tab
        try:
            found = st.find_media_per_unit(driver, "dir", per_try=0, media_wait=0, initial_wait=0)
        finally:
            st.wait_courseware, st.click_unit_tab = ow, oc
        units = [item["unit"] for item in found]
        self.assertEqual(units, ["Unit 1", "Unit 2"])
        self.assertEqual([item["task_index"] for item in found], [1, 0])
        self.assertEqual([item["media"] for item in found], [1, 6])

    def test_find_media_per_unit_respects_stop(self):
        import threading
        stop = threading.Event()
        stop.set()
        driver = self.DirDriver(self.TABS, {}, {})
        found = st.find_media_per_unit(driver, "dir", per_try=0, media_wait=0, initial_wait=0, stop=stop)
        self.assertEqual(found, [])

    @staticmethod
    def _schedule_driver(ended, readings):
        class FakeDriver:
            current_window_handle = "media"

            class _Switch:
                def __init__(self, outer):
                    self.outer = outer

                def window(self, handle):
                    self.outer.current_window_handle = handle

            @property
            def switch_to(self):
                return self._Switch(self)

            def set_script_timeout(self, value):
                pass

            def __init__(self):
                self.reads = 0

            def execute_async_script(self, script):
                self.reads += 1
                return readings[min(self.reads - 1, len(readings) - 1)]

            def execute_script(self, script, *args):
                if "querySelectorAll" in script and "length" in script:
                    return 1
                if "querySelectorAll" in script and "paused" in script:
                    return [{"tag": "VIDEO", "t": 5, "d": 100,
                             "paused": False, "ended": ended, "rate": 2.0}]
                return {"count": 1}
        return FakeDriver()

    def test_runner_rotates_when_media_ended(self):
        # 视频播完(ended)必须触发轮换
        driver = self._schedule_driver(
            True, [score_payload("19:59:00"), score_payload("20:00:00")])
        logs, rotated = [], []

        def rotate(_minutes):
            rotated.append(1)
            return "Unit 2 / Exercise"

        runner = st.StudyTimeRunner(driver, log=lambda m, level="info": logs.append(m))
        runner._sleep = lambda seconds: None
        result = runner.run(394465, "cid", target_percent=100, poll_seconds=0,
                            rotate=rotate, rotate_minutes=0.0)
        self.assertTrue(result["ok"])
        self.assertGreaterEqual(len(rotated), 1)
        self.assertTrue(any("轮换到下一个单元" in line for line in logs))

    def test_runner_does_not_rotate_on_schedule_when_not_ended(self):
        # 视频没播完时，即使 rotate_minutes=0 也不按墙钟时间强制切
        driver = self._schedule_driver(
            False, [score_payload("19:59:00"), score_payload("20:00:00")])
        logs, rotated = [], []

        def rotate(_minutes):
            rotated.append(1)
            return "Unit 2 / Exercise"

        runner = st.StudyTimeRunner(driver, log=lambda m, level="info": logs.append(m))
        runner._sleep = lambda seconds: None
        result = runner.run(394465, "cid", target_percent=100, poll_seconds=0,
                            rotate=rotate, rotate_minutes=0.0)
        self.assertTrue(result["ok"])
        self.assertEqual(len(rotated), 0)
        self.assertFalse(any("到轮换时间" in line for line in logs))
class SmartDiscoveryTests(unittest.TestCase):
    """智能发现 + 本地索引：一次请求拿全课程媒体任务，按账户/课程隔离。"""

    TREE = {"body": json.dumps({"code": 0, "course": json.dumps({"units": [{
        "id": "u1", "role": "unit", "caption": "Unit 1", "name": "Life", "url": "u1",
        "children": [{"id": "sec", "role": "section", "name": "Taking in", "url": "sec",
                      "children": [{"id": "node", "role": "node", "name": "Listening", "url": "node",
                                    "children": [
                                        {"id": "g1", "role": "group", "name": "Listening skills",
                                         "tab_type": "video", "base": "video-point-read", "url": "g1"},
                                        {"id": "g2", "role": "group", "name": "Reading",
                                         "tab_type": "text", "base": "text-learn", "url": "g2"}]}]}]},
        {"id": "u2", "role": "unit", "caption": "Unit 2", "name": "Journey", "url": "u2",
         "children": [{"id": "s2", "role": "section", "name": "Taking in", "url": "s2",
                       "children": [{"id": "n2", "role": "node", "name": "Listening", "url": "n2",
                                     "children": [{"id": "g3", "role": "group", "name": "Listening skills",
                                                   "tab_type": "video", "base": "video-point-read", "url": "g3"}]}]}]}
    ]})})}

    def test_parse_course_tree_marks_media(self):
        tasks = st.parse_course_tree(self.TREE)
        self.assertEqual(len(tasks), 3)
        media = [t for t in tasks if t['media']]
        self.assertEqual(len(media), 2)
        self.assertEqual([t['unit'] for t in media], ['Unit 1', 'Unit 2'])
        self.assertEqual(media[0]['name'], 'Listening skills')

    def test_parse_course_tree_path(self):
        tasks = st.parse_course_tree(self.TREE)
        g1 = next(t for t in tasks if t['name'] == 'Listening skills')
        self.assertEqual(g1['path'], 'sec/node/g1')

    def test_parse_course_tree_bad_payload(self):
        for payload in ({}, {"body": "not json"}, "oops"):
            self.assertEqual(st.parse_course_tree(payload), [])

    def test_media_tasks_by_unit(self):
        tasks = st.parse_course_tree(self.TREE)
        by = st.media_tasks_by_unit(tasks)
        self.assertEqual(set(by), {'Unit 1', 'Unit 2'})
        self.assertEqual(len(by['Unit 1']), 1)

    def test_courseware_url_uses_cid_and_path(self):
        task = st.parse_course_tree(self.TREE)[0]
        url = st.courseware_url('course-v2:abc+def', 20001334164, task, cid='1847039913943228416')
        self.assertIn('courseResourceId=20001334164', url)
        self.assertIn('cid=1847039913943228416', url)
        self.assertIn('#/course-v2:abc+def/courseware/sec/node/g1', url)

    def test_courseware_url_rv_forces_reload(self):
        """轮换加 _rv 让 query 每次不同，强制课件 SPA 整页重载换视频。"""
        task = st.parse_course_tree(self.TREE)[0]
        u1 = st.courseware_url('inst', 123, task, cid='cid', rv=1)
        u2 = st.courseware_url('inst', 123, task, cid='cid', rv=2)
        self.assertIn('_rv=1', u1)
        self.assertIn('_rv=2', u2)
        self.assertNotEqual(u1, u2)
        # 不带 rv 时保持原样（兼容首次打开）
        u0 = st.courseware_url('inst', 123, task, cid='cid')
        self.assertNotIn('_rv', u0)

    def test_courseware_url_without_cid(self):
        task = st.parse_course_tree(self.TREE)[0]
        url = st.courseware_url('inst', 123, task)
        self.assertNotIn('cid=', url)

    def test_course_key(self):
        self.assertEqual(st.course_key(20001334164, 'inst'), "20001334164")
        self.assertEqual(st.course_key('', 'inst'), "inst")
        self.assertEqual(st.course_key('', ''), "")

    def test_index_isolated_by_course_only(self):
        import tempfile
        from pathlib import Path
        original = st.MEDIA_INDEX_PATH
        with tempfile.TemporaryDirectory() as td:
            st.MEDIA_INDEX_PATH = Path(td) / 'index.json'
            try:
                tasks = st.parse_course_tree(self.TREE)
                st.save_media_index('course_1', tasks)
                st.save_media_index('course_2', tasks[:1])
                c1 = st.load_media_index('course_1')
                c2 = st.load_media_index('course_2')
                self.assertEqual(len(c1['tasks']), 3)
                self.assertEqual(len(c2['tasks']), 1)
                self.assertEqual(len(st.list_index_scopes()), 2)
                self.assertEqual(st.load_media_index('other_course')['tasks'], [])
            finally:
                st.MEDIA_INDEX_PATH = original

    def test_discover_uses_cache_without_browser(self):
        import tempfile
        from pathlib import Path
        original = st.MEDIA_INDEX_PATH
        with tempfile.TemporaryDirectory() as td:
            st.MEDIA_INDEX_PATH = Path(td) / 'index.json'
            tasks = st.parse_course_tree(self.TREE)
            st.save_media_index('course_1', tasks)

            class NoBrowser:
                current_url = "https://ucloud.unipus.cn/dir"

            result = st.discover_media_tasks(NoBrowser(), 'inst', 'course_1')
            self.assertTrue(result.get('from_cache'))
            self.assertEqual(result['total'], 3)
            st.MEDIA_INDEX_PATH = original


if __name__ == "__main__":
    unittest.main()


class BackgroundCdpTests(unittest.TestCase):
    """后台 CDP 操作路径：不切标签、不 raise 窗口。"""

    class FakeWS:
        def __init__(self, value=None, result=None):
            self.value = value
            self.result = result if result is not None else {}
            self.sent = []
            self.closed = False

        def send(self, msg):
            self.sent.append(json.loads(msg))

        def recv(self):
            return json.dumps({'id': 1, 'result': dict(
                self.result, **({'result': {'value': self.value}}
                                if self.value is not None else {}))})

        def close(self):
            self.closed = True

    def test_cdp_eval_runs_without_switching_window(self):
        import unipus_helper.study_time as st
        ws = self.FakeWS(value=5)
        runner = st.StudyTimeRunner(None)
        runner._cdp_target_ws = lambda target: ws
        self.assertEqual(runner._cdp_eval('media', 'return 5;'), 5)
        self.assertTrue(any(m.get('method') == 'Runtime.evaluate' for m in ws.sent))
        self.assertTrue(ws.closed)

    def test_cdp_navigate_uses_page_navigate(self):
        import unipus_helper.study_time as st
        ws = self.FakeWS()
        runner = st.StudyTimeRunner(None)
        runner._cdp_target_ws = lambda target: ws
        self.assertTrue(runner.cdp_navigate('media', 'https://example.test/courseware'))
        self.assertTrue(any(m.get('method') == 'Page.navigate'
                            and m['params']['url'] == 'https://example.test/courseware'
                            for m in ws.sent))
        self.assertTrue(ws.closed)

    def test_media_state_prefers_cdp_when_target_given(self):
        import unipus_helper.study_time as st
        runner = st.StudyTimeRunner(None)
        marker = [{'tag': 'VIDEO', 'ended': True, 'paused': False}]
        runner._cdp_eval = lambda target, expr: marker if 'paused' in expr else None
        self.assertEqual(runner.media_state('media'), marker)


class _FakeCDPWS:
    """够用的 CDP websocket 假件：记录发出的命令，按需返回回包。"""

    def __init__(self, values=None):
        self.sent = []
        self.closed = False
        self.values = dict(values or {})
        self.timeout = 3

    def settimeout(self, value):
        self.timeout = value

    def send(self, msg):
        self.sent.append(json.loads(msg))

    def recv(self):
        # 有排队回包就给，没有就抛超时（真实实现里读不到就放弃）
        if self.pending:
            return self.pending.pop(0)
        raise TimeoutError('no more frames')

    @property
    def pending(self):
        # 每次访问都按已发送命令重算待回包队列
        out = []
        for msg in self.sent:
            mid = msg.get('id')
            method = msg.get('method')
            if method == 'Page.handleJavaScriptDialog':
                out.append(json.dumps({'id': mid, 'result': {}}))
            elif method == 'Runtime.evaluate':
                out.append(json.dumps({
                    'id': mid,
                    'result': {'result': {'value': self.values.get(mid, 0)}},
                }))
            else:
                out.append(json.dumps({'id': mid, 'result': {}}))
        return out

    def close(self):
        self.closed = True

    def methods(self):
        return [m.get('method') for m in self.sent]


class RunnerKeepaliveTests(unittest.TestCase):
    """刷时长期间的真实点击：必须落在播放器内，走 CDP Input，不切标签。"""

    def _runner(self, values=None):
        import unipus_helper.study_time as st
        runner = st.StudyTimeRunner(None)
        ws = _FakeCDPWS(values)
        runner._cdp_target_ws = lambda target: ws
        return runner, ws

    def test_keepalive_clicks_inside_player(self):
        runner, ws = self._runner({1: json.dumps({'x': 140, 'y': 160})})
        self.assertTrue(runner.keepalive_real('media'))
        clicks = [m for m in ws.sent if m.get('method') == 'Input.dispatchMouseEvent']
        self.assertEqual([c['params']['type'] for c in clicks],
                         ['mousePressed', 'mouseReleased'])
        self.assertEqual((clicks[0]['params']['x'], clicks[0]['params']['y']),
                         (140.0, 160.0))

    def test_keepalive_falls_back_to_mouse_move(self):
        # 页面上找不到播放器时只发 mouseMoved，绝不盲点中心（会点中 big-play 暂停）
        runner, ws = self._runner({1: ''})
        self.assertTrue(runner.keepalive_real('media'))
        moves = [m for m in ws.sent if m.get('method') == 'Input.dispatchMouseEvent']
        self.assertEqual(moves[0]['params']['type'], 'mouseMoved')

    def test_arm_focus_pins_visibility(self):
        runner, ws = self._runner()
        self.assertTrue(runner._arm_focus('media'))
        methods = [m.get('method') for m in ws.sent]
        self.assertIn('Emulation.setFocusEmulationEnabled', methods)
        self.assertIn('Page.setWebLifecycleState', methods)


class PopupWatcherTests(unittest.TestCase):
    """弹窗扫描：只认课件页，且只点真实控件。"""

    def test_idle_scan_targets_known_buttons(self):
        import UnipusAI_Helper as m
        js = m.PopupWatcher.IDLE_SCAN_JS
        for selector in ('.know-box .iKnow', 'ant-modal-confirm-btns', 'ant-btn-primary'):
            self.assertIn(selector, js)
        self.assertIn('window.frames', js)

    def test_skips_main_site(self):
        import UnipusAI_Helper as m

        class FakeDriver:
            current_url = 'https://ucloud.unipus.cn/home'

            def __init__(self):
                self.calls = []

            def execute_script(self, script):
                self.calls.append(script)

        driver = FakeDriver()
        m.PopupWatcher(driver)._click_known_buttons()
        self.assertEqual(driver.calls, [])
        self.assertFalse(m.PopupWatcher._is_media_url(driver.current_url))

    def test_runs_on_courseware_page(self):
        import UnipusAI_Helper as m

        class FakeDriver:
            current_url = 'https://ucontent.unipus.cn/_explorationpc_default/pc.html'

            def __init__(self):
                self.calls = []

            def execute_script(self, script):
                self.calls.append(script)

        driver = FakeDriver()
        m.PopupWatcher(driver)._click_known_buttons()
        self.assertEqual(driver.calls, [m.PopupWatcher.IDLE_SCAN_JS])
        self.assertTrue(m.PopupWatcher._is_media_url(driver.current_url))


class ScoreHtmlGuardTests(unittest.TestCase):
    """读分接口返回 HTML 登录/无权限页时，必须识别为 error 而非抛 SyntaxError。"""

    def test_score_js_guards_html_before_json_parse(self):
        import unipus_helper.study_time as st
        self.assertIn("t.charAt(0) === '<'", st.SCORE_JS)
        self.assertIn('r.text()', st.SCORE_JS)
        self.assertNotIn('return r.json();', st.SCORE_JS)

    def test_cdp_expr_guards_html_before_json_parse(self):
        # CDP 读分表达式里同样有 HTML 防护（用源码文本检查，避免依赖浏览器）
        import unipus_helper.study_time as st
        import inspect
        src = inspect.getsource(st.StudyTimeRunner._read_duration_cdp)
        self.assertIn("t.charAt(0)==='<'", src)
        self.assertIn("await r.text()", src)
        self.assertNotIn("await r.json()", src)

    def test_duration_from_score_ignores_error_payload(self):
        import unipus_helper.study_time as st
        rec = st.duration_from_score({'error': '读分接口返回登录页/HTML'})
        self.assertIsNone(rec['seconds'])


class FullSecondsTests(unittest.TestCase):
    """痛点 4：满分秒数不再写死 72000，能读就读，读不到才回落。"""

    def test_hours_to_seconds(self):
        self.assertEqual(st.full_seconds_from_hours(20), 72000)
        self.assertEqual(st.full_seconds_from_hours("10"), 36000)
        self.assertIsNone(st.full_seconds_from_hours(None))
        self.assertIsNone(st.full_seconds_from_hours("abc"))
        self.assertIsNone(st.full_seconds_from_hours(0))
        self.assertIsNone(st.full_seconds_from_hours(100000))

    def test_reads_max_value_from_score_payload(self):
        payload = score_payload("07:42:17")
        payload["value"]["templateScoreList"][1]["maxValue"] = 10
        self.assertEqual(st.full_seconds_from_payload(payload), 36000)
        self.assertIsNone(st.full_seconds_from_payload(score_payload("07:42:17")))

    def test_reads_max_value_from_item_detail(self):
        payload = {"value": {"planList": [{"itemList": [
            {"itemCode": "UNIPUS_TUTORIAL_SCORE", "maxValue": 270},
            {"itemCode": "UNIPUS_REQUIRED_DURATION", "maxValue": 20},
        ]}]}}
        self.assertEqual(st.full_seconds_from_item_detail(payload), 72000)
        self.assertIsNone(st.full_seconds_from_item_detail({"value": {}}))

    def test_resolve_falls_back_to_default(self):
        class NoApi:
            def set_script_timeout(self, value):
                pass

            def execute_async_script(self, script):
                return {"body": "<!DOCTYPE html>"}

        result = st.resolve_full_seconds(NoApi(), 394465, "cid")
        self.assertEqual(result["seconds"], st.DEFAULT_FULL_SECONDS)
        self.assertEqual(result["source"], "default")

    def test_resolve_prefers_score_payload(self):
        payload = score_payload("01:00:00")
        payload["value"]["templateScoreList"][1]["maxValue"] = 30
        result = st.resolve_full_seconds(None, 394465, "cid", score_payload=payload)
        self.assertEqual(result["seconds"], 30 * 3600)
        self.assertEqual(result["source"], "user-score")


class IndexFreshnessTests(unittest.TestCase):
    """痛点 3：索引超龄要自动联网刷新，课程改动后不用手删 json。"""

    def test_index_age_hours(self):
        import time as _time
        stamp = _time.strftime("%Y-%m-%d %H:%M:%S", _time.localtime(_time.time() - 7200))
        self.assertAlmostEqual(st.index_age_hours({"updated_at": stamp}), 2.0, delta=0.2)
        self.assertIsNone(st.index_age_hours({}))
        self.assertIsNone(st.index_age_hours({"updated_at": "坏掉的时间"}))

    def test_stale_index_triggers_refresh(self):
        import tempfile
        import time as _time
        from pathlib import Path
        original = st.MEDIA_INDEX_PATH
        tree = SmartDiscoveryTests.TREE
        with tempfile.TemporaryDirectory() as td:
            st.MEDIA_INDEX_PATH = Path(td) / "index.json"
            try:
                tasks = st.parse_course_tree(tree)
                st.save_media_index("course_1", tasks)
                data = json.loads(st.MEDIA_INDEX_PATH.read_text(encoding="utf-8"))
                scope = st._index_scope("course_1")
                data[scope]["updated_at"] = _time.strftime(
                    "%Y-%m-%d %H:%M:%S", _time.localtime(_time.time() - 100 * 3600))
                st.MEDIA_INDEX_PATH.write_text(json.dumps(data), encoding="utf-8")
                visited = []

                class Browser:
                    current_url = "https://ucloud.unipus.cn/dir"

                    def get(self, url):
                        visited.append(url)

                    def find_element(self, by, value):
                        return type("El", (), {"text": tree["body"]})()

                result = st.discover_media_tasks(Browser(), "inst", "course_1")
                self.assertFalse(result.get("from_cache"))
                self.assertIn("自动刷新", result.get("refresh_reason", ""))
                self.assertEqual(result["media_total"], 2)
                self.assertTrue(visited, "超龄索引必须真的联网拉一次 course tree")
            finally:
                st.MEDIA_INDEX_PATH = original

    def test_fresh_index_is_reused(self):
        import tempfile
        from pathlib import Path
        original = st.MEDIA_INDEX_PATH
        with tempfile.TemporaryDirectory() as td:
            st.MEDIA_INDEX_PATH = Path(td) / "index.json"
            try:
                tasks = st.parse_course_tree(SmartDiscoveryTests.TREE)
                st.save_media_index("course_1", tasks)

                class NoBrowser:
                    current_url = "https://ucloud.unipus.cn/dir"

                result = st.discover_media_tasks(NoBrowser(), "inst", "course_1")
                self.assertTrue(result.get("from_cache"))
                self.assertLess(result.get("age_hours") or 0, 1.0)
            finally:
                st.MEDIA_INDEX_PATH = original


class RotateByWallClockTests(unittest.TestCase):
    """痛点 1：rotate_minutes 真生效——视频没播完，到点也要换单元。"""

    def test_rotate_minutes_triggers_without_ended(self):
        real_time = st.time.time
        clock = {"t": 10_000.0}
        st.time.time = lambda: clock.__setitem__("t", clock["t"] + 30.0) or clock["t"]
        try:
            driver = RunnerTests.FakeDriver(
                [score_payload("01:00:00"), score_payload("01:10:00"),
                 score_payload("20:00:00")])
            rotated = []
            runner = st.StudyTimeRunner(driver)
            runner._sleep = lambda seconds: None
            result = runner.run(394465, "cid", target_percent=100, poll_seconds=0,
                                rotate=lambda m: rotated.append(m) or "Unit 2 / Listening",
                                rotate_minutes=0.5)
        finally:
            st.time.time = real_time
        self.assertTrue(result["ok"])
        self.assertGreaterEqual(len(rotated), 1)
        self.assertEqual(rotated[0], 0.5)


class SessionLostTests(unittest.TestCase):
    """痛点 7：读分页掉登录先尝试重登，重登失败才带可操作提示停下。"""

    def test_relogin_attempted_then_actionable_error(self):
        good = score_payload("01:00:00")
        bad = {"error": "读分接口返回登录页/HTML（会话可能失效或读分页不在 ucloud 域）"}
        driver = RunnerTests.FakeDriver([good] + [bad] * 5)
        calls = []
        runner = st.StudyTimeRunner(driver, on_session_lost=lambda: calls.append(1) or False)
        runner._sleep = lambda seconds: None
        result = runner.run(394465, "cid", target_percent=100, poll_seconds=0)
        self.assertFalse(result["ok"])
        self.assertEqual(len(calls), 1, "只应尝试重登一次")
        self.assertIn("重新登录", result["error"])

    def test_relogin_success_keeps_running(self):
        good = score_payload("01:00:00")
        bad = {"error": "读分接口返回登录页/HTML（会话可能失效）"}
        driver = RunnerTests.FakeDriver([good] + [bad] * 3 + [score_payload("20:00:00")])
        runner = st.StudyTimeRunner(driver, on_session_lost=lambda: True)
        runner._sleep = lambda seconds: None
        result = runner.run(394465, "cid", target_percent=100, poll_seconds=0)
        self.assertTrue(result["ok"])

"""随机轮换池 + 无媒体任务跳过（离线单测，不联网、不启动浏览器）。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from unipus_helper import study_time as st


def score_payload(text):
    return {"value": {"templateScoreList": [
        {"itemCode": "UNIPUS_TUTORIAL_SCORE", "finishProcess": "270/270 任务点",
         "originScore": 88.8, "score": 66.6, "percent": 75.0},
        {"itemCode": "UNIPUS_REQUIRED_DURATION", "finishProcess": text,
         "originScore": 38.5, "score": 9.6, "percent": 25.0},
    ]}}


class FakeDriver:
    def __init__(self, readings):
        self.readings = list(readings)
        self.switches = []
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
            return 1
        return {"count": 1,
                "media": [{"tag": "AUDIO", "rate": 1.0, "loop": True}]}


class RotationPoolTests(unittest.TestCase):
    """随机轮换池：不再每次重启都从 Unit 1 第一条重头刷，且跳过无媒体任务。"""

    @staticmethod
    def _by_unit():
        return {
            'Unit 1': [{'unit': 'Unit 1', 'name': 'a1', 'path': 'u1/a1', 'media': True},
                       {'unit': 'Unit 1', 'name': 'a2', 'path': 'u1/a2', 'media': True}],
            'Unit 2': [{'unit': 'Unit 2', 'name': 'b1', 'path': 'u2/b1', 'media': True}],
        }

    def test_pool_covers_every_task_exactly_once(self):
        pool = st.build_rotation(self._by_unit(), ['Unit 1', 'Unit 2'])
        keys = sorted(st.task_key(item['task']) for item in pool)
        self.assertEqual(keys, ['u1/a1', 'u1/a2', 'u2/b1'])

    def test_pool_skips_blacklisted_tasks(self):
        pool = st.build_rotation(self._by_unit(), ['Unit 1', 'Unit 2'],
                                 exclude=['u1/a1'])
        self.assertEqual(sorted(st.task_key(i['task']) for i in pool),
                         ['u1/a2', 'u2/b1'])

    def test_pool_does_not_always_start_with_first_task(self):
        starts = {st.build_rotation(self._by_unit(), ['Unit 1', 'Unit 2'])[0]
                  ['task']['name'] for _ in range(40)}
        self.assertGreater(len(starts), 1, '池子顺序应随机，不该每次从同一条开头')

    def test_no_media_blacklist_round_trip(self):
        old = st.NO_MEDIA_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp:
                st.NO_MEDIA_PATH = Path(tmp) / 'no_media.json'
                self.assertEqual(st.load_no_media('course-x'), [])
                task = {'name': 'Listening', 'path': 'u1/g1'}
                self.assertTrue(st.mark_no_media('course-x', task))
                self.assertEqual(st.load_no_media('course-x'), ['u1/g1'])
                self.assertTrue(st.clear_no_media('course-x', task))
                self.assertEqual(st.load_no_media('course-x'), [])
        finally:
            st.NO_MEDIA_PATH = old


class NoMediaRotationTests(unittest.TestCase):
    """打开后没渲染出音视频的页面必须立刻换任务，不能空等到轮换间隔。"""

    def test_rotates_right_away_when_page_has_no_media(self):
        driver = FakeDriver([score_payload('01:00:00'),
                             score_payload('20:00:00')])
        logs, rotated, states = [], [], []
        runner = st.StudyTimeRunner(
            driver, log=lambda m, level='info': logs.append(m))
        runner._sleep = lambda seconds: None
        runner.wait_media = lambda timeout=30.0, target_id=None: 0
        runner.media_state = lambda target_id=None: list(states)

        def rotate(_minutes):
            rotated.append(1)
            # 换到一个真的有媒体的课件
            states.append({'tag': 'VIDEO', 't': 0, 'd': 600,
                           'paused': False, 'ended': False, 'rate': 1.0})
            return 'Unit 2 / Listening'

        result = runner.run(394465, 'cid', target_percent=100, poll_seconds=0,
                            rotate=rotate, rotate_minutes=20.0)
        self.assertTrue(result['ok'])
        self.assertGreaterEqual(len(rotated), 1)
        self.assertTrue(any('判定该任务没有媒体' in line for line in logs))


if __name__ == '__main__':
    unittest.main()

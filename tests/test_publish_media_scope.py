"""离线单测：任务音视频逐个播放/重试、范围 0 组时的重新确定（不启动浏览器）。"""

import contextlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from selenium.webdriver.common.by import By

import UnipusAI_Helper as helper
from UnipusAI_Helper import AISolver


class _FrameContext:
    entered = True

    def __init__(self, _driver):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


class _StopEvent:
    def wait(self, _seconds):
        return False


class FakeMedia:
    def __init__(self, duration=20, vocab=False):
        self.duration = duration
        self.vocab = vocab


class FakeWrapper:
    def __init__(self, anchor, kind, media):
        self.anchor = anchor
        self.kind = kind
        self.media = media
        self.played_attr = ''

    def get_attribute(self, name):
        if name == 'data-lexical-node-anchor':
            return self.anchor
        if name == 'data-lexical-node-type':
            return self.kind
        if name == 'data-uc-media-played':
            return self.played_attr
        return ''

    def find_elements(self, _by, value):
        return [self.media] if value in ('video', 'audio') else []


class FakeDriver:
    def __init__(self, wrappers):
        self.wrappers = wrappers
        self.play_calls = []
        self.marked = []
        self.progress = None

    def find_elements(self, by, selector):
        if by == By.CSS_SELECTOR and 'insert-video' in selector:
            return list(self.wrappers)
        return []

    def execute_async_script(self, _script, media):
        self.play_calls.append(media)
        return 'ok'

    def execute_script(self, script, *args):
        if 'data-uc-media-played' in script:
            self.marked.append(args[0])
            if isinstance(args[0], FakeWrapper):
                args[0].played_attr = '1'
            return None
        if 'arguments[1]' in script and 'hints' in script:
            return bool(getattr(args[0], 'media', None) and args[0].media.vocab)
        if 'closest' in script:
            return False
        if 'duration' in script:
            media = args[0]
            return getattr(media, 'duration', 0)
        if 'v.ended' in script:
            if self.progress is not None:
                return dict(self.progress)
            media = args[0]
            duration = float(getattr(media, 'duration', 0) or 0)
            return {'ended': True, 'error': False, 'code': 0, 't': duration,
                    'paused': False, 'ready': 4}
        if 'setAttribute' in script:
            self.marked.append(args[0])
            return None
        return None


class _Clock:
    """每次读秒推进 0.5 秒，让无进度的播放循环走到停滞/超时分支。"""

    def __init__(self):
        self.now = 0.0

    def __call__(self):
        self.now += 0.5
        return self.now


def make_solver(wrappers):
    solver = object.__new__(AISolver)
    solver.driver = FakeDriver(wrappers)
    solver.publish_executor = SimpleNamespace(dismiss_rules_popup=lambda: True)
    solver.publish_parser = SimpleNamespace(group_submitted=lambda _group: False,
                                            collect_groups=lambda: [])
    solver.stop_requested = _StopEvent()
    solver._publish_scope = SimpleNamespace(start_anchor='start-anchor')
    solver._publish_played_media_keys = set()
    solver._publish_media_failed = False
    solver._publish_scope_recoveries = 0
    solver._publish_empty_scope_revealed = False
    solver._should_stop = lambda: False
    solver._publish_scoped_groups = lambda groups: groups
    solver._publish_expand_task_content = MagicMock(return_value=True)
    return solver


class PublishMediaTraversalTests(unittest.TestCase):
    def test_all_video_nodes_are_played_and_only_vocab_audio_skipped(self):
        wrappers = [
            FakeWrapper('v1', 'insert-video', FakeMedia(20)),
            FakeWrapper('v2', 'insert-video', FakeMedia(30)),
            FakeWrapper('v3', 'insert-video', FakeMedia(40)),
            FakeWrapper('a1', 'insert-audio', FakeMedia(4)),     # 普通短听力，必须播放
            FakeWrapper('a2', 'insert-audio', FakeMedia(25, vocab=True)),
            FakeWrapper('a3', 'insert-audio', FakeMedia(25)),
        ]
        solver = make_solver(wrappers)
        out = io.StringIO()
        with patch.object(helper, 'PublishFrameContext', _FrameContext), \
                contextlib.redirect_stdout(out):
            played = AISolver._publish_play_task_media(solver, reset_failed=True)
        self.assertEqual(played, 5)  # 3 个视频 + 2 个普通音频（含 4 秒短听力）
        self.assertEqual(len(solver.driver.play_calls), 5)
        log = out.getvalue()
        self.assertEqual(log.count('播放完成'), 5)
        self.assertEqual(log.count('跳过（词汇容器内的发音控件）'), 1)
        self.assertFalse(solver._publish_media_failed)

    def test_video_near_end_without_ended_is_not_reported_complete(self):
        media = FakeMedia(10)
        wrapper = FakeWrapper('v1', 'insert-video', media)
        solver = make_solver([wrapper])
        solver.driver.progress = {'ended': False, 'error': False, 'code': 0,
                                  't': 9.5, 'paused': True, 'ready': 4}
        out = io.StringIO()
        with patch.object(helper, 'PublishFrameContext', _FrameContext), \
                patch.object(helper.time, 'monotonic', side_effect=_Clock()), \
                contextlib.redirect_stdout(out):
            played = AISolver._publish_play_task_media(solver, reset_failed=True)
        self.assertEqual(played, 0)
        self.assertTrue(solver._publish_media_failed)
        self.assertNotIn('：播放完成', out.getvalue())

    def test_rejected_play_is_retried_and_still_played(self):
        media = FakeMedia(15)
        wrapper = FakeWrapper('v1', 'insert-video', media)
        solver = make_solver([wrapper])
        states = ['rejected:AbortError', 'ok']
        solver.driver.execute_async_script = (
            lambda _script, _media: states.pop(0) if states else 'ok')
        out = io.StringIO()
        with patch.object(helper, 'PublishFrameContext', _FrameContext), \
                contextlib.redirect_stdout(out):
            played = AISolver._publish_play_task_media(solver, reset_failed=True)
        self.assertEqual(played, 1)
        self.assertIn('自动播放被拒绝', out.getvalue())
        self.assertIn('播放完成', out.getvalue())

    def test_publish_try_play_binds_ended_listener_and_poll_reads_uc_ended(self):
        solver = make_solver([])
        media = FakeMedia(10)
        async_calls = []
        solver.driver.execute_async_script = lambda script, m: async_calls.append(script) or 'ok'
        res = AISolver._publish_try_play(solver, media)
        self.assertEqual(res, 'ok')
        self.assertIn('addEventListener("ended"', async_calls[0])
        self.assertIn('__ucEnded', async_calls[0])

        wrapper = FakeWrapper('v1', 'insert-video', media)
        solver2 = make_solver([wrapper])
        poll_scripts = []
        orig_exec = solver2.driver.execute_script
        def capture_exec(script, *args):
            if 'v.ended' in script:
                poll_scripts.append(script)
            return orig_exec(script, *args)
        solver2.driver.execute_script = capture_exec
        with patch.object(helper, 'PublishFrameContext', _FrameContext), \
                contextlib.redirect_stdout(io.StringIO()):
            played = AISolver._publish_play_task_media(solver2, reset_failed=True)
        self.assertEqual(played, 1)
        self.assertTrue(poll_scripts and '__ucEnded' in poll_scripts[0])

    def test_lazy_cover_fallback_ignores_preexisting_out_of_wrapper_video(self):
        unrelated_video = FakeMedia(30)
        wrapper = FakeWrapper('v-missing', 'insert-video', None)
        wrapper.find_elements = lambda _by, _val: []
        solver = make_solver([wrapper])
        solver.driver.find_elements = (
            lambda by, selector: [wrapper]
            if by == By.CSS_SELECTOR and 'insert-video' in selector
            else ([unrelated_video] if by == By.TAG_NAME and selector == 'video' else [])
        )
        out = io.StringIO()
        wait_calls = 0
        def fake_wait(driver, timeout):
            class _W:
                def until(self_w, pred):
                    nonlocal wait_calls
                    wait_calls += 1
                    res = pred(driver)
                    if not res:
                        raise helper.TimeoutException('not mounted')
                    return res
            return _W()
        with patch.object(helper, 'PublishFrameContext', _FrameContext), \
                patch.object(helper, 'WebDriverWait', side_effect=fake_wait), \
                contextlib.redirect_stdout(out):
            played = AISolver._publish_play_task_media(solver, reset_failed=True)
        self.assertEqual(played, 0)
        self.assertEqual(len(solver.driver.play_calls), 0)
        self.assertIn('页面内未找到 <video>', out.getvalue())


class PublishScopeRecoveryTests(unittest.TestCase):
    def _state(self, kind='skip'):
        return {'element': MagicMock(), 'type': 'static_skip_group', 'kind': kind}

    def test_zero_scoped_groups_rechecks_after_scrolling(self):
        solver = make_solver([])
        page_group = self._state()
        solver.publish_parser.collect_groups = lambda: [page_group]
        solver._publish_scoped_groups = lambda _groups: [page_group]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            recovered = AISolver._publish_recover_scope(solver, [page_group])
        self.assertEqual(recovered, [page_group])
        self.assertEqual(solver._publish_expand_task_content.call_count, 1)
        self.assertIn('重新确定后范围 1/1', out.getvalue())

    def test_process_next_group_does_not_misjudge_empty_scope(self):
        solver = make_solver([])
        solver._publish_diag = {}
        solver._publish_processed_groups = set()
        page_group = self._state()
        solver.publish_parser.collect_groups = lambda: [page_group]
        solver.publish_parser.collect_passages = lambda _groups: []
        solver.publish_parser.group_key = lambda _group: 'group-key'
        solver._publish_scoped_groups = lambda _groups: []
        solver._publish_recover_scope = MagicMock(return_value=[page_group])
        solver._publish_log_group_event = MagicMock()
        with patch.object(helper, 'PublishFrameContext', _FrameContext):
            result = AISolver._publish_process_next_group(solver)
        self.assertEqual(result, 'done')
        solver._publish_recover_scope.assert_called_once()
        self.assertFalse((solver._publish_diag or {}).get('no_groups'))


if __name__ == '__main__':
    unittest.main()

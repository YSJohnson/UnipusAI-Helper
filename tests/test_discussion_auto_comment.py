import contextlib
import io
import json
import os
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from UnipusAI_Helper import AISolver


class DiscussionAutoCommentTests(unittest.TestCase):
    def setUp(self):
        self._capture = io.StringIO()
        capture = contextlib.redirect_stdout(self._capture)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        self.solver = object.__new__(AISolver)
        self.solver.driver = MagicMock()
        self.solver.ai_client = MagicMock()
        self.solver.ai_client.ask.return_value = (
            'Online discussions benefit from a clear position and a concrete example.')
        self.solver.stop_requested = MagicMock()
        self.solver.stop_requested.wait.return_value = False
        self.solver._discussion_cache = {}
        self.solver.config = SimpleNamespace(discussion_auto_comment=True)
        self.iframe = MagicMock()
        self.iframe.get_attribute.return_value = 'https://bbs.unipus.cn/topic?quesId=q-1'
        self.textarea = MagicMock()
        self.textarea.is_displayed.return_value = True
        self.submit = MagicMock()
        self.submit.is_displayed.return_value = True
        self.submit.get_attribute.return_value = None
        self.submit.text = '发布'

    def _wire_driver(self, *, iframe=True, textarea=True, submit=True, posted=True,
                     discussion_group=False):
        def find_elements(by, selector):
            if 'bbs.unipus.cn' in selector:
                return [self.iframe] if iframe else []
            if 'discussion_group' in selector:
                return [MagicMock()] if discussion_group else []
            if 'textarea' in selector:
                return [self.textarea] if textarea else []
            if 'submit-btn' in selector:
                return [self.submit] if submit else []
            return []

        def execute_script(script, *args):
            if 'iframe[src*="bbs.unipus.cn"]' in script:
                return 'Pre-viewing: discussing online learning'
            if 'getClientRects' in script:
                return False
            if 'document.body.innerText' in script:
                return posted
            return None

        self.solver.driver.find_elements.side_effect = find_elements
        self.solver.driver.execute_script.side_effect = execute_script

    def _run(self):
        with patch('UnipusAI_Helper.PublishPlayer.find_frame', return_value=MagicMock()):
            return self.solver._publish_post_discussion()

    def test_disabled_switch_never_enters_iframe_or_calls_ai(self):
        self.solver.config = SimpleNamespace(discussion_auto_comment=False)
        with patch('UnipusAI_Helper.PublishPlayer.find_frame') as find_frame:
            status = self.solver._publish_post_discussion()

        self.assertEqual(status, 'disabled')
        find_frame.assert_not_called()
        self.solver.driver.find_elements.assert_not_called()
        self.solver.ai_client.ask.assert_not_called()

    def test_missing_config_defaults_to_disabled(self):
        del self.solver.config
        with patch('UnipusAI_Helper.PublishPlayer.find_frame') as find_frame:
            self.assertEqual(self.solver._publish_post_discussion(), 'disabled')
        find_frame.assert_not_called()

    def test_already_posted_cache_skips_without_ai_or_textarea(self):
        self.solver._discussion_cache = {'q-1': '2026-12-07 10:00:00'}
        self._wire_driver()

        status = self._run()

        self.assertEqual(status, 'already_posted')
        self.solver.ai_client.ask.assert_not_called()
        selectors = [c.args[1] for c in self.solver.driver.find_elements.call_args_list]
        self.assertEqual(selectors, [AISolver.DISCUSSION_IFRAME_CSS])

    def test_missing_comment_box_logs_failure_and_does_not_generate(self):
        self._wire_driver(textarea=False)
        clock = iter(range(0, 100))
        with patch('UnipusAI_Helper.time.monotonic', side_effect=lambda: next(clock) * 0.5):
            status = self._run()

        self.assertEqual(status, 'failed')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('未找到评论输入框', self._stdout())

    def test_successful_post_writes_dedup_cache(self):
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path):
                status = self._run()

            self.assertEqual(status, 'posted')
            with open(cache_path, encoding='utf-8') as f:
                cache = json.load(f)
            self.assertIn('q-1', cache)
        self.solver.ai_client.ask.assert_called_once()
        self.solver.driver.switch_to.default_content.assert_called()

    def test_iframe_not_loaded_logs_not_present(self):
        self._wire_driver(iframe=False)
        clock = iter(range(0, 100))
        with patch('UnipusAI_Helper.time.monotonic', side_effect=lambda: next(clock) * 0.5):
            status = self._run()

        self.assertEqual(status, 'not_present')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('未检测到 bbs.unipus.cn 讨论区 iframe', self._stdout())

    def test_discussion_group_without_iframe_is_failure(self):
        self._wire_driver(iframe=False, discussion_group=True)
        clock = iter(range(0, 100))
        with patch('UnipusAI_Helper.time.monotonic', side_effect=lambda: next(clock) * 0.5):
            status = self._run()

        self.assertEqual(status, 'failed')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('讨论区 iframe 未加载', self._stdout())

    def _stdout(self):
        return self._capture.getvalue()

    def test_failed_discussion_keeps_task_incomplete(self):
        solver = self._process_solver(discussion='failed', reading=1)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = solver._process_publish_content('Pre-viewing')

        self.assertFalse(ok)
        self.assertIn('讨论区评论未完成，本任务保留未完成', buf.getvalue())

    def test_only_discussion_posted_marks_task_complete(self):
        solver = self._process_solver(discussion='posted', reading=0)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = solver._process_publish_content('Pre-viewing')

        self.assertTrue(ok)
        self.assertIn('本任务仅有讨论区内容，讨论区评论已完成', buf.getvalue())

    def _process_solver(self, *, discussion, reading):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver.publish_executor = MagicMock()
        solver.stop_requested = threading.Event()
        solver._last_tab_outcome = ''
        solver._pending_reading_context = None
        solver._publish_media_failed = False
        solver._publish_diag_reset = MagicMock()
        solver._publish_prepare_scope = MagicMock(return_value=True)
        solver._answer_api_prepare = MagicMock(return_value=False)
        solver._publish_expand_task_content = MagicMock(return_value=False)
        solver._publish_process_quiz = MagicMock(return_value=None)
        solver._publish_play_task_media = MagicMock(return_value=0)
        solver._publish_read_task = MagicMock(return_value=reading)
        solver._publish_post_discussion = MagicMock(return_value=discussion)
        solver._publish_log_task_snapshot = MagicMock()
        solver._publish_process_next_group = MagicMock(return_value='')
        solver._publish_reveal_more_groups = MagicMock(return_value=False)
        solver._answer_api_report = MagicMock()
        solver._publish_print_skip_diagnostics = MagicMock()
        return solver


if __name__ == '__main__':
    unittest.main()
